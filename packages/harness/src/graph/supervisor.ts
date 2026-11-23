import { Annotation, END, MemorySaver, START, StateGraph, messagesStateReducer, type BaseCheckpointSaver } from "@langchain/langgraph"
import { ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import type { RunnableConfig } from "@langchain/core/runnables"

/**
 * The supervisor graph: the lead agent, one hop node, one refusal node.
 *
 * Why this shape, and why so few nodes. `Command({goto, graph: Command.PARENT})`
 * - handing control from inside the lead's own graph to a sibling node - does not
 * *validate*: the compiler answers `UNREACHABLE_NODE`, because a dynamic exit is
 * not a declared edge and nothing downstream looks reachable. What works is the
 * boring version:
 *
 * ```
 *   lead graph ends a turn with pending -> "expert" | "refuse" | END
 *   "expert"                            -> runs that expert, closes the unanswered
 *                                          tool call with a ToolMessage, back to lead
 * ```
 *
 * **How the lead ends a turn with `pending` set is still unresolved, and three
 * plausible mechanisms are measured dead in langgraphjs 1.7.3** (each was tested,
 * not reasoned about - see §8.2 of 项目详细说明):
 *
 * 1. `tool -> Command({goto: END})`: ignored. `react_agent_executor.js:327` wires
 *    `tools` back to the model with a **static** edge; adding `returnDirect: true`
 *    installs a conditional edge at `:314`, but that router looks for a *ToolMessage*
 *    named after the tool, which a bare Command carries none of. Observed: the lead
 *    produced its final answer before the expert ever ran.
 * 2. `tool -> Command({graph: PARENT, goto: [Send("expert", …)]})`: this is the one
 *    branch ToolNode forwards (`tool_node.js:252`), and the hop did fire - but the
 *    Send payload **replaces** the parent's channels. The resulting transcript was
 *    `tool:EXPERT-OUT | ai:FINAL-ANSWER`: the user turn and the assistant message
 *    holding the tool call were gone, leaving a ToolMessage answering a call that no
 *    longer exists.
 * 3. `postModelHook -> Command({goto: END, update: {pending}})`: also ignored. The
 *    hook's conditional edge (`:268`) recomputes its destination from `messages`,
 *    finds the unanswered tool call, and routes to `tools` anyway. Observed order:
 *    `hook -> delegate-tool-ran -> expert`.
 *
 * What is left is for the **lead graph itself** to make that decision - a
 * three-node hand-built agent (model / tools / delegate-exit) whose router checks
 * the last message for a `delegate` call, instead of `createReactAgent` doing it.
 * That costs the three things the executor was quietly providing (reasoning
 * ordering, the approval position between tool calls, streamed tool-argument
 * accumulation), all of which `lead.ts` already implements on the consumer side and
 * which would then need re-verification rather than re-implementation.
 *
 * **One hop node rather than one per expert, deliberately.** `addNode(name)` with a
 * runtime `string` widens the builder's node-name union to `string`, and every edge
 * added after that stops being checked - a typo in an expert id, or a route to a
 * node that does not exist, would compile happily and fail at run time as a
 * silently inert graph. Node names here are literals; the expert's *identity* is
 * data read from state inside the hop node.
 *
 * The cost, measured rather than guessed: when an expert interrupts for approval,
 * resuming re-runs the enclosing node - only this one, the lead is not re-entered -
 * and the nested expert resumes from its own checkpoint. So whatever the hop node
 * does before delegating has to be side-effect-free. It is: it reads state.
 */

/** One delegation, as the lead asked for it. */
export interface HopRequest {
  agentId: string
  brief: string
  handles: string[]
  /**
   * The tool call this hop answers. `delegate` leaves no ToolMessage behind on
   * purpose, and whoever resolves the hop - the expert or the refusal node - closes
   * it. An unanswered tool call handed to a provider is a malformed request, and it
   * surfaces as an opaque API error rather than as a bug in this file.
   */
  callId: string
}

export interface HopOutcome {
  agentId: string
  text: string
  ok: boolean
}

const SupervisorState = Annotation.Root({
  messages: Annotation<BaseMessage[]>({ reducer: messagesStateReducer, default: () => [] }),

  /**
   * Single-value by design. An earlier draft used an append reducer for the hop
   * outcome and the same entry arrived twice: `messagesStateReducer` de-duplicates
   * by message **id** (`messages_reducer.js:79`), which is what makes sharing
   * `messages` across a graph boundary safe - a list of anonymous objects has no
   * such protection.
   */
  pending: Annotation<HopRequest | null>({ reducer: (_before, next) => next, default: () => null }),
  lastOutcome: Annotation<HopOutcome | null>({ reducer: (_before, next) => next, default: () => null }),

  /** Delegations used so far; the count lives in state so a card can show it. */
  hops: Annotation<number>({ reducer: (before, next) => (next ?? 0) + (before ?? 0), default: () => 0 }),

  /**
   * Refusals issued. Without a ceiling of its own the refusal path is a loop: the
   * refuse node hands back to the lead, a lead that ignores the answer-with-what-you-have
   * instruction delegates again, and the only thing that stops it is the graph-wide
   * recursion limit - which aborts *after* leaving an unanswered tool call in the
   * checkpoint. So refusals end the run, and the node that ends it closes the call.
   */
  refusals: Annotation<number>({ reducer: (before, next) => (next ?? 0) + (before ?? 0), default: () => 0 }),
})

export type SupervisorState = typeof SupervisorState.State
export type SupervisorUpdate = Partial<SupervisorState>

/** A compiled expert agent, or anything with the same node contract. */
export type ExpertRunner = (state: SupervisorState, config: RunnableConfig) => Promise<SupervisorUpdate>

export interface SupervisorDeps {
  lead: (state: SupervisorState, config: RunnableConfig) => Promise<SupervisorUpdate>
  experts: Record<string, ExpertRunner>
  /** Ceiling on delegations per run. An unbounded review loop is a bill. */
  maxHops?: number
  /** Ceiling on "that expert does not exist / budget spent" round trips. */
  maxRefusals?: number
  checkpointer?: BaseCheckpointSaver
}

/**
 * Where the run goes once the lead's graph returns.
 *
 * Exported as a pure function because this is the entire routing decision, and a
 * supervisor that never enters a node is a real failure mode here: a graph with no
 * reachable path from START **invokes successfully while running zero nodes**
 * (measured - it returned the input state and no error). Every test below asserts
 * on a routing value or on node execution order, never on "it completed".
 */
export function routeAfterLead(
  state: Pick<SupervisorState, "pending" | "hops">,
  known: readonly string[],
  maxHops: number,
): "answer" | "refuse" | "expert" {
  const pending = state.pending
  if (pending === null || pending.agentId.length === 0) return "answer"
  if (!known.includes(pending.agentId)) return "refuse"
  if (state.hops >= maxHops) return "refuse"
  return "expert"
}

/**
 * Whether the run continues after a refusal.
 *
 * The refusal always closes the tool call first, so ending here cannot leave the
 * conversation in a state the next provider request would reject.
 */
export function routeAfterRefusal(state: Pick<SupervisorState, "refusals">, maxRefusals: number): "lead" | "end" {
  return state.refusals >= maxRefusals ? "end" : "lead"
}

/** Why a delegation was refused, worded for the model that has to act on it. */
export function refusalText(
  pending: HopRequest | null,
  known: readonly string[],
  maxHops: number,
  hops: number,
): string {
  if (pending === null) return "没有待处理的委派。"

  if (!known.includes(pending.agentId)) {
    return `没有名为 "${pending.agentId}" 的专家。可用：${known.length > 0 ? known.join("、") : "（团队里没有启用中的专家）"}。自己完成它，或换一个存在的名字。`
  }

  return `本轮委派次数已达上限（${maxHops}，已用 ${hops}）。基于你手上已有的信息给出答案，并说清哪些部分还没确认。`
}

export function buildSupervisor(deps: SupervisorDeps) {
  const expertIds = Object.keys(deps.experts)
  const maxHops = deps.maxHops ?? 6
  const maxRefusals = deps.maxRefusals ?? 2

  return new StateGraph(SupervisorState)
    .addNode("lead", async (state: SupervisorState, config: RunnableConfig) => deps.lead(state, config))
    .addNode("expert", async (state: SupervisorState, config: RunnableConfig) => {
      const pending = state.pending
      if (pending === null) return { pending: null }

      const run = deps.experts[pending.agentId]
      if (run === undefined) {
        // `routeAfterLead` screened for this already. Landing here means the edge
        // and the node disagree, so it closes the hop as a refusal rather than
        // throwing mid-run and leaving the tool call unanswered.
        return {
          messages: [
            new ToolMessage({ tool_call_id: pending.callId, content: refusalText(pending, expertIds, maxHops, state.hops) }),
          ],
          pending: null,
          hops: 1,
          refusals: 1,
        }
      }

      return {
        ...(await run(state, config)),
        pending: null,
        hops: 1,
      }
    })
    .addNode("refuse", async (state: SupervisorState) => {
      const pending = state.pending

      return {
        messages: [
          new ToolMessage({
            tool_call_id: pending?.callId ?? "unknown",
            content: refusalText(pending, expertIds, maxHops, state.hops),
          }),
        ],
        pending: null,
        hops: 1,
        refusals: 1,
      }
    })
    .addEdge(START, "lead")
    .addConditionalEdges("lead", (state: SupervisorState) => routeAfterLead(state, expertIds, maxHops), {
      answer: END,
      refuse: "refuse",
      expert: "expert",
    })
    .addEdge("expert", "lead")
    .addConditionalEdges("refuse", (state: SupervisorState) => routeAfterRefusal(state, maxRefusals), {
      lead: "lead",
      end: END,
    })
    .compile({
      // Without a checkpointer nothing can pause, the same trade
      // `createLeadRuntime` already documents for approvals.
      checkpointer: deps.checkpointer ?? new MemorySaver(),
    })
}
