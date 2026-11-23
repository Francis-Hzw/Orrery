import { tool } from "@langchain/core/tools"
import { invokeTool, type ToolContext, type ToolOutcome, type ToolRegistry } from "./registry"

/**
 * A coding agent needs a stable marker more than it needs prose: the loop has
 * to recognise "this is waiting for a human" and stop retrying the same call.
 */
export const NEEDS_APPROVAL = "NEEDS_APPROVAL"

export function renderOutcome(outcome: ToolOutcome): string {
  switch (outcome.status) {
    case "ok":
      return typeof outcome.data === "string" ? outcome.data : JSON.stringify(outcome.data)
    case "needs-approval":
      return [
        `${NEEDS_APPROVAL} ${outcome.request.toolName}`,
        `level=${outcome.request.level}`,
        `reason=${outcome.request.reason}`,
        `effect=${outcome.request.summary}`,
        // Reached only when this run has nobody to ask - the harness interrupts
        // with a card otherwise - so the agent must not retry the same call.
        "This action was not performed: no approver is attached to this run. Ask the user in your reply instead.",
      ].join(" | ")
    case "refused":
      // A person said no to this call, which is not the same statement as the
      // policy forbidding it forever. Collapsing them teaches the agent to
      // refuse the user's next, different request.
      return outcome.by === "human"
        ? `DENIED ${outcome.tool}: ${outcome.reason}`
        : `REFUSED ${outcome.tool}: ${outcome.reason}`
    case "error":
      return `ERROR ${outcome.tool}: ${outcome.message}`
  }
}

/**
 * Wraps the harness registry as LangChain tools. The wrapper deliberately knows
 * nothing about permissions: every call still goes through `invokeTool`, so
 * giving the model a tool does not give it a capability.
 */
/**
 * What the harness needs to know about the call in order to build a
 * `ToolContext`. Passed as one object: four positional parameters would let a
 * caller swap two of them and still typecheck.
 */
export interface CallScope {
  signal?: AbortSignal
  callId?: string
  threadId?: string
  conversationId?: string
  agentId?: string
  writer?: (chunk: unknown) => void
}

export function adaptTools(
  registry: ToolRegistry,
  contextFor: (scope: CallScope) => ToolContext,
) {
  return registry.list().map((definition) =>
    tool(
      async (
        input: Record<string, unknown>,
        runtime?: {
          toolCallId?: string
          signal?: AbortSignal
          configurable?: Record<string, unknown>
          writer?: ((chunk: unknown) => void) | null
        },
      ) => {
        const threadId = runtime?.configurable?.thread_id
        const conversation = runtime?.configurable?.orrery_conversation
        const agent = runtime?.configurable?.orrery_agent
        const scope: CallScope = {
          ...(runtime?.signal ? { signal: runtime.signal } : {}),
          ...(runtime?.toolCallId ? { callId: runtime.toolCallId } : {}),
          ...(typeof threadId === "string" && threadId.length > 0 ? { threadId } : {}),
          ...(typeof conversation === "string" && conversation.length > 0 ? { conversationId: conversation } : {}),
          ...(typeof agent === "string" && agent.length > 0 ? { agentId: agent } : {}),
          // LangGraph hands the custom stream to the tool as `runtime.writer`;
          // it is null when the run did not ask for the custom mode.
          ...(typeof runtime?.writer === "function" ? { writer: runtime.writer } : {}),
        }
        const ctx = contextFor(scope)
        const call = {
          callId: runtime?.toolCallId ?? crypto.randomUUID(),
          name: definition.name,
          args: input,
        }

        let outcome = await invokeTool(registry, call, ctx)

        // The answer is fed back through the same gate rather than trusted:
        // `allow` on a call the policy blocks stays blocked, and the second
        // pass is what actually performs the work.
        if (outcome.status === "needs-approval" && ctx.requestApproval) {
          outcome = await invokeTool(registry, call, ctx, await ctx.requestApproval(outcome.request))
        }

        return renderOutcome(outcome)
      },
      {
        name: definition.name,
        description: definition.description,
        schema: definition.parameters,
      },
    ),
  )
}
