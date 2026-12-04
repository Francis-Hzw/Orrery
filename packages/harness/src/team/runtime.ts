import { HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"
import { z } from "zod"
import { tool } from "@langchain/core/tools"
import type { BaseMessage } from "@langchain/core/messages"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { StructuredToolInterface } from "@langchain/core/tools"
import { GraphInterrupt } from "@langchain/langgraph"
import type { BaseCheckpointSaver } from "@langchain/langgraph"
import type { RunnableConfig } from "@langchain/core/runnables"
import { HOP_RECORD_KWARG, REVIEW_RECORD_KWARG, VERDICT_PROMPT_LIMIT, writesToDisk } from "@orrery/shared"
import type { AgentTaskContent, ExpertAgent, TeamConfig } from "@orrery/shared"
import { buildLeadGraph, DELEGATE_TOOL, type LeadState } from "../graph/agentGraph"
import { buildSupervisor, type ExpertRunner, type HopOutcome, type HopRequest, type SupervisorState } from "../graph/supervisor"
import { expertRegistry, expertSystemPrompt, expertUserMessage } from "./experts"
import { findingAddress, findingKey, recheckFindings, renderFindingsForLead, renderRecheckReport } from "./review"
import type { FindingsLedger } from "../tools/findings"
import { applyContextView, type LeadContext } from "../context/view"
import { estimateMessagesTokens, estimateToolTokens } from "../context/tokens"
import { blocksText } from "../models/content"
import { log } from "../logger"
import type { ToolRegistry } from "../tools/registry"

/**
 * team.json → a runnable graph.
 *
 * The one decision worth explaining is **how an expert is entered**. Its graph is
 * invoked with its own `thread_id` suffix instead of being added as a node sharing
 * the parent's channels: `buildLeadGraph` keeps a conversation in a channel named
 * `messages`, the supervisor uses the same name (which is how the *lead* sees the
 * real transcript), and a shared name means an expert's internal tool calls and
 * draft turns would merge into the lead's transcript. The lead should receive
 * exactly one thing from a hop - the expert's answer, as the result of the call it
 * made.
 *
 * The cost is measured and accepted (§8.2): resuming from an approval raised inside
 * an expert re-runs the enclosing hop node, and the expert itself resumes from its
 * own checkpoint. The hop node does nothing before the invoke except read state, so
 * that re-run has no side effects to duplicate - including the brief it hands in, whose
 * id is derived from the hop so the reducer replaces it instead of stacking a copy.
 *
 * Expert runs are tagged `team:<id>` on the way in. Their chunks *do* arrive on the
 * parent's `messages` stream - which is what makes a live board possible - and the
 * consumer routes them there by tag instead of into the answer bubble. That is the
 * opposite of the distiller, which needed `callbacks: []` precisely to stay out.
 */

export const TEAM_TAG_PREFIX = "team:"

/** Board updates are throttled: one per this many characters, as the panel does. */
const PROGRESS_CHARS = 200

export interface TeamRuntimeDeps {
  team: TeamConfig
  leadModel: BaseChatModel
  /** The lead's own tools. The delegation tool is added here, not by the caller. */
  leadTools: StructuredToolInterface[]
  /**
   * The lead's prompt builder - injected, never duplicated. Offload rendering,
   * coverage publishing and the distiller queue all live behind it, and a second
   * copy is a second place where the model can be shown something the write guard
   * disagrees about.
   */
  buildLeadMessages: (state: { messages: BaseMessage[] }, config: RunnableConfig, extraToolTokens?: number) => BaseMessage[] | Promise<BaseMessage[]>
  /** The registry experts are subsetted from: same definitions, narrower list. */
  toolRegistry: ToolRegistry
  /** Adapts a registry into LangChain tools, scoped to one agent's identity. */
  toolsFor: (registry: ToolRegistry, agentId: string) => StructuredToolInterface[]
  /** The expert's model, resolved by the caller from its provider + model id. */
  modelFor: (agentId: string) => BaseChatModel
  /**
   * The lead's own context manager, forwarded by `createLeadRuntime` and never supplied
   * separately: the store and the coverage ledger have to be the objects the lead's view
   * writes through, or an expert publishes where no guard looks.
   *
   * Absent means the expert is shown its transcript with no view at all - which leaves
   * the write guard open for it rather than wrong, the same trade a harness without a
   * ledger already makes.
   */
  context?: LeadContext
  /**
   * What an expert's view publishes into, and what the delivery gate reads back. The same
   * object `defaultToolRegistry` was built with, forwarded by `createLeadRuntime` for the
   * same reason the ledger is: two of them would mean the gate reads a list no reviewer
   * ever wrote.
   */
  findings?: FindingsLedger
  /**
   * Where the gate looks when it re-reads a line: the same roots the tools resolve a path
   * against, so a re-check cannot be pointed at a file the writer could not have touched.
   * Supplied by the bootstrap, which is the only place that knows both.
   */
  reviewRoots?: { cwd: string; workspaceRoots: string[] }
  checkpointer: BaseCheckpointSaver
  maxHops?: number
}

/**
 * The delegation tool.
 *
 * Its `agent` description carries the roster, and an off-roster call comes back as
 * a tool error the model can act on - `routeAfterModel` deliberately does not hop
 * for an unknown name, so the run continues instead of ending under it.
 */
export function delegateToolDef(experts: ReadonlyArray<{ id: string }>) {
  const roster = experts.map((expert) => expert.id)

  return tool(
    async ({ agent }) => `没有名为 "${agent}" 的专家。可委派：${roster.length > 0 ? roster.join("、") : "（当前没有启用中的专家）"}`,
    {
      name: DELEGATE_TOOL,
      description:
        `Hand the task to one expert and wait for its result. Valid agents: ${roster.join(", ") || "none"}. ` +
        "Write a brief that stands on its own - the expert does not see this conversation. " +
        "Pass conclusion ids in `handles` so it can reopen the original text rather than trusting your summary.",
      schema: z.object({ agent: z.string(), brief: z.string(), handles: z.array(z.string()).optional() }),
    },
  )
}

/** What one expert sees across one hop: its own transcript plus the delegation. */
interface ExpertGraphState {
  messages: BaseMessage[]
  pending: HopRequest | null
}

/**
 * The delegation, as the expert's first message.
 *
 * The id is derived from the hop rather than generated, because resuming an approval
 * re-runs the enclosing hop node and hands this message in again. `messagesStateReducer`
 * matches by id (`messages_reducer.js:82`) and replaces in place, so a stable id makes the
 * re-run idempotent - a fresh id every time would leave the expert holding the same brief
 * twice, and the second copy reads like the lead asked twice.
 */
function expertBriefMessage(expert: ExpertAgent, hop: HopRequest | null): HumanMessage {
  return new HumanMessage({
    id: hop === null ? `${expert.id}-brief` : `hop-${hop.callId}`,
    content: hop === null ? "（没有收到委派内容）" : expertUserMessage({ brief: hop.brief, handles: hop.handles }),
  })
}

/**
 * What an expert is shown on one model call: its role, then its own working transcript.
 *
 * Two things happen here that did not before, and both are load-bearing for the write
 * guard:
 *
 * - **Its earlier turns come back.** Rebuilding only `system + brief` - which is what this
 *   file used to do - means the expert never sees the result of its own tool call, so it
 *   cannot read a file and then change it, and a coverage map published from that prompt
 *   would describe a view with no reads in it. The brief is not re-prepended from here: it
 *   enters the state as a hop-id message, so the transcript already carries it.
 * - **The view runs, and publishes.** Same function the lead's prompt uses (§9.4 makes the
 *   view the single authority on "what was this agent shown"), attributed to this expert by
 *   agent id so its reading cannot license the lead's overwrite or borrow it. Eviction is
 *   switched off for a hop by default: everything it read is then verbatim in front of it, so
 *   its coverage answer is exact. `ORRERY_AGENT_OFFLOAD=1` gives the expert a real context
 *   budget for a long recon hop, and its own producer-scoped index - the two have to move
 *   together, because the write guard's question is answered by what the view left visible.
 */
function expertMessages(
  expert: ExpertAgent,
  state: ExpertGraphState,
  config: RunnableConfig,
  context: LeadContext | undefined,
  toolTokens = 0,
): BaseMessage[] {
  const system = new SystemMessage(expertSystemPrompt(expert))
  const transcript = state.messages.length === 0 ? [expertBriefMessage(expert, state.pending)] : state.messages

  if (context === undefined) return [system, ...transcript]

  const configurable = (config.configurable ?? {}) as Record<string, unknown>

  return [
    system,
    ...applyContextView(context, transcript, {
      // The conversation, not the expert's own `#<agent>` thread: the file and the
      // conclusions about it live there.
      conversationId: String(configurable.orrery_conversation ?? configurable.thread_id ?? ""),
      agentId: expert.id,
      runId: config.runId ?? "no-run-id",
      // The knob is `ORRERY_AGENT_OFFLOAD`, off by default and read here rather than at
      // the store so that the one decision covers both halves of what eviction changes:
      // what the expert is shown, and therefore what `write_file` will believe it holds.
      verbatim: context.agentOffload !== true,
      promptOverheadTokens: estimateMessagesTokens([system]) + toolTokens,
    }),
  ]
}


/** The reviewer's exit. Named here so the graph and the tool agree on the string. */
const REPORT_FINDINGS = "report_findings"

/**
 * Which conversation a running node belongs to.
 *
 * Read from the config the same way the tools read it - an expert's checkpoint thread is
 * `<conversation>#<agent>`, and the artifacts and findings belong to the conversation,
 * not to that suffix.
 */
function conversationOf(config: RunnableConfig): string {
  const configurable = (config.configurable ?? {}) as Record<string, unknown>

  return String(configurable.orrery_conversation ?? configurable.thread_id ?? "")
}

/**
 * The brief the delivery gate hands its reviewer.
 *
 * Written from the files the run touched, not from the lead's summary of them: §8.3's
 * evidence (Reflexion loses to no-review when there is no test evidence, Self-Refine's
 * gains are all in the first round, CriticGPT invents defects) says a reviewer that is
 * handed the author's account reviews the account. The instruction to quote is the same
 * rule the harness enforces mechanically in `report_findings`, stated so the model fails
 * less often rather than so it behaves better.
 */
function reviewBrief(files: readonly string[], round: number): string {
  return [
    `第 ${round} 轮交付前审查。这一轮被改过的文件：`,
    ...files.map((file) => `- ${file}`),
    "",
    "自己用 read_file 读它们，不要相信任何人对你说明细。",
    "看完调用一次 report_findings：每条发现给出 file、line（从 1 起）、该行原文 evidence、claim、severity。",
    "引用不了原文的就不要报——harness 会逐行回读，对不上的直接丢弃，lead 看不到它。",
    "只审这些文件的产出物，不要评价 lead 的回答文字。",
  ].join("\n")
}

export function buildTeamRuntime(deps: TeamRuntimeDeps) {
  const active = deps.team.experts.filter((expert) => expert.enabled)
  const expertIds = active.map((expert) => expert.id)
  const reviewer = active.find((expert) => expert.triggers.beforeDelivery)
  // Captured once so the gate below cannot be built with a ledger that is absent by the time a round runs.
  const findings = deps.findings
  const roots = deps.reviewRoots

  // The reviewer's exit is derived, not configured: a `beforeDelivery` row that cannot
  // report would make the gate a model call whose result nobody can read out of. It is
  // added only when a ledger exists to receive it, because without one there is no gate to
  // wire, and a tool whose findings vanish is worse than no tool.
  const grantReport = reviewer !== undefined && findings !== undefined && deps.toolRegistry.get(REPORT_FINDINGS) !== undefined

  if (reviewer !== undefined && findings !== undefined && writesToDisk(reviewer)) {
    // A warning rather than a refusal, matching the rule already set for a reviewer weaker
    // than the author: the capability list is the operator's, and silently narrowing it
    // would leave the panel saying one thing and the graph doing another.
    log.warn("the delivery reviewer holds writing tools; it can edit the artifacts it is meant to judge", {
      reviewer: reviewer.id,
      capabilities: reviewer.capabilities.join(", "),
    })
  }

  const graphs = new Map<string, ReturnType<typeof buildLeadGraph>>()

  for (const expert of active) {
    const capabilities = expert.id === reviewer?.id && grantReport ? [...new Set([...expert.capabilities, REPORT_FINDINGS])] : expert.capabilities
    const registry = expertRegistry(deps.toolRegistry, capabilities)

    const tools = deps.toolsFor(registry, expert.id)
    const toolTokens = estimateToolTokens(tools)
    graphs.set(
      expert.id,
      buildLeadGraph({
        model: deps.modelFor(expert.id),
        tools,
        buildMessages: (state: LeadState, config: RunnableConfig) =>
          expertMessages(expert, { messages: state.messages, pending: state.pending }, config, deps.context, toolTokens),
        // Experts cannot delegate: a chain of hand-offs has no termination condition
        // and no one left to answer the user.
        delegateTo: [],
        checkpointer: deps.checkpointer,
      }),
    )
  }

  const delegate = delegateToolDef(active)
  const extraToolTokens = estimateToolTokens([delegate])
  const leadGraph = buildLeadGraph({
    model: deps.leadModel,
    tools: [...deps.leadTools, delegate],
    buildMessages: (state, config) => deps.buildLeadMessages(state, config, extraToolTokens),
    delegateTo: expertIds,
    checkpointer: deps.checkpointer,
  })

  const experts: Record<string, ExpertRunner> = {}

  for (const expert of active) {
    const graph = graphs.get(expert.id)
    if (graph === undefined) continue

    experts[expert.id] = async (state, config) => {
      const pending = state.pending
      const threadId = String(config.configurable?.thread_id ?? "thread")
      const hopId = pending?.callId ?? `${expert.id}-hop`
      /*
       * The row's own latest state, so the durable record is the very object the stream
       * showed rather than a second answer to "how did this hop end". The stream is not
       * conversation state, so this copy is the only thing a reopened conversation can
       * read - see `HOP_RECORD_KWARG`.
       */
      let record: AgentTaskContent = { hopId, agentId: expert.id, label: expert.label, status: "running", chars: 0 }
      const emit = (status: "running" | "done" | "failed", chars: number, error?: string): void => {
        // The board is written from here because this is the only place that knows
        // both the character count and the failure reason. Inferring them from what
        // reaches the answer stream cannot see the error at all, and would mislabel
        // rows the moment an error string is reworded.
        record = {
          hopId,
          agentId: expert.id,
          label: expert.label,
          status,
          chars,
          ...(error === undefined ? {} : { error: error.slice(0, 400) }),
        }
        ;(config as { writer?: (chunk: unknown) => void }).writer?.({ type: "agent-task", ...record })
      }

      const answered: HopOutcome = { agentId: expert.id, text: "", ok: true }
      let chars = 0
      let reported = 0
      let finalText = ""

      emit("running", 0)

      try {
        const stream = await graph.stream(
          // The brief enters as state, with a hop-stable id, so the expert's own turns
          // accumulate above it and the view has a real transcript to describe. A resumed
          // hop re-sends the same id and the reducer replaces it in place.
          { messages: [expertBriefMessage(expert, state.pending)], pending: state.pending },
          {
            ...config,
            // A per-expert thread, so each agent's checkpoint history is its own row
            // and a later delete can sweep it by prefix. Not for isolation: forwarding
            // the parent config unchanged was measured not to merge the expert's turns
            // into the lead's transcript, and an inherited unknown `checkpoint_id` is
            // silently ignored rather than loaded.
            configurable: {
              ...config.configurable,
              thread_id: `${threadId}#${expert.id}`,
              // Two scopes, deliberately: checkpoints stay per-agent, conclusions
              // stay conversation-wide. Before this split an expert could not open any
              // handle it was given, because the store is keyed by thread and its thread
              // had the agent suffix on it.
              orrery_conversation: threadId,
              orrery_agent: expert.id,
            },
            // Detached from the parent's callback tree - an expert's draft tokens must
            // not arrive as the user's answer, which is the same reason the distiller
            // got this treatment and why it was only ever caught by a real model run.
            callbacks: [],
            tags: [...(config.tags ?? []), `${TEAM_TAG_PREFIX}${expert.id}`],
            // Measured, not assumed: `callbacks: []` and `streamMode: "messages"`
            // cancel each other out - the messages channel is fed by the callback
            // tree, so detaching it yields nothing and the expert looked silent.
            // State snapshots do not depend on callbacks, which is why the board
            // counts characters from them instead.
            streamMode: ["values"],
          },
        )

        let seen = 0

        for await (const yielded of stream as AsyncIterable<unknown>) {
          // Array stream mode wraps each item as [mode, payload].
          const value = (Array.isArray(yielded) ? yielded[1] : yielded) as
            | { messages?: Array<{ content?: unknown; getType?: () => string }> }
            | undefined
          const last = value?.messages?.at(-1)
          if (last === undefined || last.getType?.() !== "ai") continue

          const text = typeof last.content === "string" ? last.content : blocksText(last.content, "text")
          if (text.length <= seen) continue

          seen = text.length
          chars = text.length
          finalText = text
          if (chars - reported >= PROGRESS_CHARS) {
            reported = chars
            emit("running", chars)
          }
        }

        answered.text = finalText.trim().length > 0 ? finalText : `${expert.label} 没有给出内容`
        emit("done", chars)
      } catch (error) {
        /*
         * An approval raised inside the expert is not a failure of the hop: re-throw it
         * and let the parent stop. Swallowing it was the defect - the lead was handed
         * `Terra 执行失败：[{…"reason":"tool-approval"…}]`, kept talking, and nobody was
         * ever asked, while the durable pause sat under this expert's own namespace.
         *
         * §7's rule that the *call* of `interrupt()` must sit outside any try exists for
         * the same reason this line exists: a pause travels by throwing, so anywhere it
         * is caught it stops being a pause. This catch is the last place that could
         * still mistake one for a failure.
         */
        if (error instanceof GraphInterrupt) throw error

        // Reported, not swallowed: the lead must see that the second opinion is
        // missing, or silence reads as agreement.
        const reason = error instanceof Error ? error.message : String(error)

        answered.text = `${expert.label} 执行失败：${reason}`
        answered.ok = false
        emit("failed", chars, reason)
      }

      return {
        messages: [
          new ToolMessage({
            tool_call_id: pending?.callId ?? "",
            name: expert.id,
            content: answered.text,
            // The lead reads `content`; the renderer reads this. Keeping them apart is
            // what lets a replayed row carry the same numbers without turning the
            // expert's answer into a data format for the model to interpret.
            additional_kwargs: { [HOP_RECORD_KWARG]: record },
          }),
        ],
        lastOutcome: answered,
      }
    }
  }

  return {
    expertIds,
    leadGraph,
    experts,
    supervisor: buildSupervisor({
      lead: async (state, config) => (await leadGraph.invoke(state, config)) as SupervisorState,
      experts,
      // The delivery gate. Absent unless a reviewer row is enabled *and* the ledger the
      // reviewer's tool writes into exists - a gate whose findings go nowhere would review
      // nothing while spending a call to say so.
      ...(reviewer === undefined || findings === undefined || roots === undefined
        ? {}
        : {
            review: {
              reviewerId: reviewer.id,
              // A turn that touched no file has no artifact to judge, and asking for one
              // would put a model call in front of every plain answer. Read from the
              // ledger rather than the transcript, so an expert's writes count too.
              ready: (_state, config) => findings.pendingArtifacts(conversationOf(config)).length > 0,
              run: async (state, config, round) => {
                const runner = experts[reviewer.id]
                if (runner === undefined) return { newFindings: 0, dropped: 0, overflow: 0, deliveredKeys: [] }

                const conversationId = conversationOf(config)
                const files = findings.takeArtifacts(conversationId)
                const hop: HopRequest = {
                  agentId: reviewer.id,
                  brief: reviewBrief(files, round),
                  handles: [],
                  callId: `review-${round}`,
                }

                /*
                 * The reviewer's answer is deliberately dropped. It closes a tool call
                 * the lead never made - which is how a hop's result normally travels - and
                 * a dangling ToolMessage is the malformed-request shape §S2b refuses. What
                 * reaches the lead is the checked list, rendered from the ledger below.
                 */
                /*
                 * The reviewer's own board record is taken off the hop's result before that
                 * result is dropped, and travels on the review receipt instead. Without
                 * this the live run paints a Saturn row that no reopened conversation can
                 * show - a replay contradicting what the user watched, which is the exact
                 * class of gap this whole change exists to close. Read off the runner's own
                 * message rather than re-derived here, so there is still only one answer to
                 * "how did that hop end".
                 */
                const update = await runner({ ...state, pending: hop }, config)
                const reviewerRecord = (update.messages?.[0] as ToolMessage | undefined)?.additional_kwargs?.[HOP_RECORD_KWARG]

                const reported = findings.take(conversationId)
                const already = new Set(state.deliveredKeys)
                const fresh = reported.verified.filter((entry) => !already.has(findingKey(entry.finding)))

                // Handed to the re-check, not kept as a receipt: the author's turn is what
                // this list is waiting for, and if the run ends without one (rounds spent)
                // the open list is dropped rather than delivered with a stale claim.
                findings.publishOpen(conversationId, fresh)
                // The same list, as addresses the author owes an answer to. Registering it
                // here rather than in the tool means a verdict can only ever refer to
                // something the gate actually put in front of the author.
                findings.markDelivered(
                  conversationId,
                  fresh.map((entry) => findingAddress(entry.finding.file, entry.finding.line, roots)),
                )

                return {
                  newFindings: fresh.length,
                  dropped: reported.dropped,
                  overflow: reported.overflow,
                  // Even a round with no new findings ran a reviewer. Keep its receipt
                  // without inventing a tool call or buying the lead another turn:
                  // the supervisor still routes on newFindings, not message presence.
                  message: new SystemMessage({
                    content: renderFindingsForLead(fresh, reported.dropped, reported.overflow),
                    additional_kwargs: reviewerRecord === undefined ? {} : { [HOP_RECORD_KWARG]: reviewerRecord },
                  }),
                  deliveredKeys: fresh.map((entry) => findingKey(entry.finding)),
                }
              },
              hasOpen: (_state, config) => findings.peekOpen(conversationOf(config)).length > 0,
              recheck: async (_state, config) => {
                const conversationId = conversationOf(config)
                const open = findings.takeOpen(conversationId)
                if (open.length === 0) return { owedBlockers: 0, nagging: false, worthAnotherLook: false }

                const scope = { cwd: roots.cwd, workspaceRoots: roots.workspaceRoots }
                // The author's answers, read from the same ledger the verdict tool wrote
                // into - which is why an answer about a line nobody flagged cannot count.
                const report = recheckFindings(open, scope, findings.verdictMap(conversationId))
                const owed = report.findings.filter((row) => !row.answered && row.severity === "blocker")
                /*
                 * The budget is tested here, where asking is decided, and the router only
                 * reads the flag back. Having both places decide is what let the first nag
                 * cancel itself out in an earlier draft of this file.
                 */
                const nagging = owed.length > 0 && _state.verdictPrompts < VERDICT_PROMPT_LIMIT

                /*
                 * A nag means nothing unless the answers get read back, so the owed items
                 * are re-queued for exactly one more look - and only when we actually
                 * asked. Re-queueing unconditionally is how one stubborn line would drive
                 * round after round of re-reads; not re-queueing at all is how the gate
                 * would ask a question it had already stopped listening for.
                 */
                if (nagging) {
                  findings.publishOpen(
                    conversationId,
                    open.filter((entry) =>
                      owed.some((row) => row.line === entry.finding.line && row.file === entry.finding.file),
                    ),
                  )
                }

                // The row is the visible half (see `AgentTaskRow` for the sibling that
                // already works) and the message is the durable half: activity events are
                // not part of state, so a run reopened after a restart would lose the
                // re-check's finding otherwise.
                ;(config as { writer?: (chunk: unknown) => void }).writer?.({ type: "agent-review", ...report })

                return {
                  owedBlockers: owed.length,
                  nagging,
                  // Still visible, or files changed after the last review: either one is
                  // a reason the next round has work to do.
                  worthAnotherLook: report.still > 0 || findings.pendingArtifacts(conversationId).length > 0,
                  // The owed lines appear in the transcript either way: an unadjudicated
                  // blocker being invisible would be the gate hiding its own weakest point.
                  // What the nag adds is the instruction to answer.
                  message: new SystemMessage({
                    content: renderRecheckReport(report, owed, nagging),
                    additional_kwargs: { [REVIEW_RECORD_KWARG]: report },
                  }),
                }
              },
            },
          }),
      // Not optional, and a silent omission: without a checkpointer on the *outer*
      // graph nothing is persisted at all (measured: 4 messages in memory, 0 rows in
      // `checkpoints`, `hasThread` false). The symptom is not an error - approvals
      // still work because each inner graph has one - it is history, time travel and
      // conversation deletion quietly doing nothing.
      checkpointer: deps.checkpointer,
      ...(deps.maxHops === undefined ? {} : { maxHops: deps.maxHops }),
    }),
  }
}
