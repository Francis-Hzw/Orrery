import { HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"
import { z } from "zod"
import { tool } from "@langchain/core/tools"
import type { BaseMessage } from "@langchain/core/messages"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { StructuredToolInterface } from "@langchain/core/tools"
import { GraphInterrupt } from "@langchain/langgraph"
import type { BaseCheckpointSaver } from "@langchain/langgraph"
import type { RunnableConfig } from "@langchain/core/runnables"
import type { ExpertAgent, TeamConfig } from "@orrery/shared"
import { buildLeadGraph, DELEGATE_TOOL, type LeadState } from "../graph/agentGraph"
import { buildSupervisor, type ExpertRunner, type HopOutcome, type HopRequest, type SupervisorState } from "../graph/supervisor"
import { expertRegistry, expertSystemPrompt, expertUserMessage } from "./experts"
import { applyContextView, type LeadContext } from "../context/view"
import { blocksText } from "../models/content"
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
  buildLeadMessages: (state: { messages: BaseMessage[] }, config: RunnableConfig) => BaseMessage[] | Promise<BaseMessage[]>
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
 *   switched off for a hop: everything it read is verbatim in front of it, so its coverage
 *   answer is exact; giving experts offload is a separate decision with its own cost.
 */
function expertMessages(
  expert: ExpertAgent,
  state: ExpertGraphState,
  config: RunnableConfig,
  context: LeadContext | undefined,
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
      verbatim: true,
    }),
  ]
}


export function buildTeamRuntime(deps: TeamRuntimeDeps) {
  const active = deps.team.experts.filter((expert) => expert.enabled)
  const expertIds = active.map((expert) => expert.id)

  const graphs = new Map<string, ReturnType<typeof buildLeadGraph>>()

  for (const expert of active) {
    const registry = expertRegistry(deps.toolRegistry, expert.capabilities)

    graphs.set(
      expert.id,
      buildLeadGraph({
        model: deps.modelFor(expert.id),
        tools: deps.toolsFor(registry, expert.id),
        buildMessages: (state: LeadState, config: RunnableConfig) =>
          expertMessages(expert, { messages: state.messages, pending: state.pending }, config, deps.context),
        // Experts cannot delegate: a chain of hand-offs has no termination condition
        // and no one left to answer the user.
        delegateTo: [],
        checkpointer: deps.checkpointer,
      }),
    )
  }

  const leadGraph = buildLeadGraph({
    model: deps.leadModel,
    tools: [...deps.leadTools, delegateToolDef(active)],
    buildMessages: deps.buildLeadMessages,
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
      const emit = (status: "running" | "done" | "failed", chars: number, error?: string): void => {
        // The board is written from here because this is the only place that knows
        // both the character count and the failure reason. Inferring them from what
        // reaches the answer stream cannot see the error at all, and would mislabel
        // rows the moment an error string is reworded.
        ;(config as { writer?: (chunk: unknown) => void }).writer?.({
          type: "agent-task",
          hopId,
          agentId: expert.id,
          label: expert.label,
          status,
          chars,
          ...(error === undefined ? {} : { error: error.slice(0, 400) }),
        })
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
        messages: [new ToolMessage({ tool_call_id: pending?.callId ?? "", name: expert.id, content: answered.text })],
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
