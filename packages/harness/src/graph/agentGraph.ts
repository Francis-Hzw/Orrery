import { Annotation, END, START, StateGraph, messagesStateReducer, type BaseCheckpointSaver } from "@langchain/langgraph"
import { ToolNode } from "@langchain/langgraph/prebuilt"
import type { AIMessage, BaseMessage } from "@langchain/core/messages"
import { ToolMessage } from "@langchain/core/messages"
import type { RunnableConfig } from "@langchain/core/runnables"
import type { StructuredToolInterface } from "@langchain/core/tools"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { HopRequest } from "./supervisor"

/**
 * The lead's agent loop, built by hand instead of via `createReactAgent`.
 *
 * This exists because of four measurements (§8.2 of 项目详细说明): in langgraphjs
 * 1.7.3 there is **no way for a tool or a hook inside `createReactAgent` to end the
 * turn and hand control to a sibling node of the parent graph** - `tools` has a
 * static edge back to the model, the `returnDirect` router looks for a ToolMessage
 * rather than a Command, and `Command.PARENT` either is ignored or jumps while
 * replacing the parent's channels and eating the transcript. So the decision to
 * delegate has to live in a router this file owns.
 *
 * What is deliberately *not* reimplemented:
 *
 * - **The tool loop.** `ToolNode` is the same node the executor installs, so
 *   parallel calls, ToolMessage construction and error wrapping are unchanged.
 *   Approvals still come from `adaptTools` calling `interrupt()` inside a tool;
 *   `agentGraph.test.ts` proves a pause-and-resume round trip through this graph,
 *   because that is the one behaviour whose loss would be silent.
 * - **Token streaming.** The node calls `.invoke`, exactly as
 *   `react_agent_executor.js:246` does. Streaming comes from the model factories
 *   building every adapter with `streaming: true`, not from the node's choice of
 *   method - a stub model yields one chunk for `.invoke` *and* for `.stream`, so no
 *   fake could have settled this, and nothing about streaming is claimed here.
 * - **The offload view.** `buildMessages` is passed in rather than duplicated, so
 *   there remains exactly one place that decides what the model is shown and one
 *   place that publishes coverage.
 */

/** The tool name that means "hand this to an expert". */
export const DELEGATE_TOOL = "delegate"

const LeadState = Annotation.Root({
  messages: Annotation<BaseMessage[]>({ reducer: messagesStateReducer, default: () => [] }),

  /**
   * Named identically to `SupervisorState.pending` on purpose: only same-named
   * channels cross a subgraph boundary, which is how the hop survives the trip up.
   */
  pending: Annotation<HopRequest | null>({ reducer: (_before, next) => next, default: () => null }),
})

export type LeadState = typeof LeadState.State

export interface LeadGraphDeps {
  model: BaseChatModel
  tools: StructuredToolInterface[]
  /** Builds what the model sees. Same contract as `createReactAgent`'s `prompt`. */
  buildMessages: (state: LeadState, config: RunnableConfig) => BaseMessage[] | Promise<BaseMessage[]>
  /**
   * Expert ids this lead may hand work to. An unknown name is answered as a tool
   * error and the loop continues: the model is the one that has to fix it, and a
   * refusal that ended the run would teach it that delegation never works.
   */
  delegateTo: readonly string[]
  checkpointer: BaseCheckpointSaver
}

/**
 * A model turn's tool calls, read through one narrow shape.
 *
 * `BaseMessage` does not declare `tool_calls` - only `AIMessage` does - while the
 * state channel is deliberately the broad type. Rather than cast at every use,
 * there is one place that makes that claim, so the day the message shape changes
 * the graph breaks here and not in three route functions.
 */
interface ToolCallLike {
  id?: string
  name?: string
  args?: Record<string, unknown>
}

function lastToolCalls(state: LeadState): ToolCallLike[] {
  const last = state.messages.at(-1) as { tool_calls?: ToolCallLike[] } | undefined

  return last?.tool_calls ?? []
}

/** The delegation hidden in this turn's tool calls, if any. */
function delegateCall(state: LeadState): ToolCallLike | undefined {
  return lastToolCalls(state).find((call) => call.name === DELEGATE_TOOL)
}

/**
 * Where a finished model turn goes.
 *
 * A `delegate` call wins over anything else in the same turn: the expert may be the
 * reason the other calls' results are no longer wanted, and running them first
 * spends those tokens twice.
 */
export function routeAfterModel(state: LeadState, delegateTo: readonly string[]): "tools" | "hop" | "end" {
  const calls = lastToolCalls(state)
  if (calls.length === 0) return "end"

  const hop = delegateCall(state)
  if (hop === undefined) return "tools"

  return delegateTo.includes(String(hop.args?.agent ?? "")) ? "hop" : "tools"
}

export function buildLeadGraph(deps: LeadGraphDeps) {
  const bound = bindTools(deps.model, deps.tools)

  return new StateGraph(LeadState)
    .addNode("agent", async (state: LeadState, config: RunnableConfig) => {
      const messages = await deps.buildMessages(state, config)
      const response = (await bound.invoke(messages, config)) as AIMessage

      return { messages: [response] }
    })
    .addNode("tools", new ToolNode(deps.tools) as never)
    .addNode("delegate-exit", async (state: LeadState) => {
      const hop = delegateCall(state)
      const others = lastToolCalls(state).filter((call) => call.name !== DELEGATE_TOOL)

      return {
        // Every other call the model made this turn is answered here. Leaving one
        // open means the next request carries a tool call with no result, and the
        // provider rejects the run for a reason that points nowhere near this file.
        messages: others.map(
          (call) =>
            new ToolMessage({
              tool_call_id: call.id ?? "",
              name: call.name ?? "tool",
              content: "本轮先处理委派，这个调用没有执行。需要它的结果就在委派之后重新调用。",
            }),
        ),
        pending: hop === undefined ? null : toHop(hop.args ?? {}, hop.id ?? ""),
      }
    })
    .addEdge(START, "agent")
    .addConditionalEdges("agent", (state: LeadState) => routeAfterModel(state, deps.delegateTo), {
      tools: "tools",
      hop: "delegate-exit",
      end: END,
    })
    .addEdge("tools", "agent")
    .addEdge("delegate-exit", END)
    .compile({ checkpointer: deps.checkpointer })
}

function toHop(args: Record<string, unknown>, callId: string): HopRequest {
  const rawHandles = Array.isArray(args.handles) ? args.handles : []

  return {
    agentId: String(args.agent ?? ""),
    brief: String(args.brief ?? ""),
    handles: rawHandles.map((handle) => String(handle)).filter((handle) => handle.trim().length > 0),
    callId,
  }
}

/** What the agent node needs of a model: one invoke that answers with an AIMessage. */
interface ModelLike {
  invoke(input: BaseMessage[], config?: RunnableConfig): Promise<AIMessage>
}

/** Same shape the executor uses, including the fallback for a model without tools. */
function bindTools(model: BaseChatModel, tools: StructuredToolInterface[]): ModelLike {
  const candidate = model as BaseChatModel & { bindTools?: (t: StructuredToolInterface[]) => ModelLike }

  return typeof candidate.bindTools === "function" ? candidate.bindTools(tools) : (model as unknown as ModelLike)
}
