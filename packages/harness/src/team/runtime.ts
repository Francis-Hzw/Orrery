import { HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"
import { z } from "zod"
import { tool } from "@langchain/core/tools"
import type { BaseMessage } from "@langchain/core/messages"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { StructuredToolInterface } from "@langchain/core/tools"
import type { BaseCheckpointSaver } from "@langchain/langgraph"
import type { RunnableConfig } from "@langchain/core/runnables"
import type { ExpertAgent, TeamConfig } from "@orrery/shared"
import { buildLeadGraph, DELEGATE_TOOL } from "../graph/agentGraph"
import { buildSupervisor, type ExpertRunner, type HopOutcome, type SupervisorState } from "../graph/supervisor"
import { expertRegistry, expertSystemPrompt, expertUserMessage } from "./experts"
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
 * that re-run has no side effects to duplicate.
 *
 * Expert runs are tagged `team:<id>` on the way in. Their chunks *do* arrive on the
 * parent's `messages` stream - which is what makes a live board possible - and the
 * consumer routes them there by tag instead of into the answer bubble. That is the
 * opposite of the distiller, which needed `callbacks: []` precisely to stay out.
 */

export const TEAM_TAG_PREFIX = "team:"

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

function expertInput(expert: ExpertAgent, state: SupervisorState): BaseMessage[] {
  const hop = state.pending

  return [
    new SystemMessage(expertSystemPrompt(expert)),
    new HumanMessage({
      content: hop === null ? "（没有收到委派内容）" : expertUserMessage({ brief: hop.brief, handles: hop.handles }),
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
        buildMessages: (state) => expertInput(expert, { pending: state.pending } as SupervisorState),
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
      const answered: HopOutcome = { agentId: expert.id, text: "", ok: true }

      try {
        const result = await graph.invoke(
          { messages: [], pending: state.pending },
          {
            ...config,
            // A per-expert thread, so each agent's checkpoint history is its own
            // row rather than interleaved with the conversation that called it -
            // and so deleting a conversation can sweep them by prefix.
            //
            // Note what this is *not* for: message isolation was measured not to
            // need it. Forwarding the parent's config unchanged (including its
            // inherited `checkpoint_ns`) does not merge the expert's assistant
            // turns into the lead's transcript, and an unknown inherited
            // `checkpoint_id` is silently ignored rather than loaded. Both were
            // A/B'd on this test; neither folklore gets a comment claiming otherwise.
            configurable: { ...config.configurable, thread_id: `${threadId}#${expert.id}` },
            tags: [...(config.tags ?? []), `${TEAM_TAG_PREFIX}${expert.id}`],
          },
        )

        const last = result.messages.at(-1)
        const text = typeof last?.content === "string" ? last.content : ""

        answered.text = text.trim().length > 0 ? text : `${expert.label} 没有给出内容`
      } catch (error) {
        // Reported, not swallowed: the lead must see that the second opinion is
        // missing, or silence reads as agreement.
        answered.text = `${expert.label} 执行失败：${error instanceof Error ? error.message : String(error)}`
        answered.ok = false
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
      ...(deps.maxHops === undefined ? {} : { maxHops: deps.maxHops }),
    }),
  }
}
