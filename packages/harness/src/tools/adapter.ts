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
        "This action was not performed. Ask the user; approval UI is not wired yet.",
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
export function adaptTools(
  registry: ToolRegistry,
  contextFor: (signal?: AbortSignal, callId?: string, threadId?: string) => ToolContext,
) {
  return registry.list().map((definition) =>
    tool(
      async (
        input: Record<string, unknown>,
        runtime?: { toolCallId?: string; signal?: AbortSignal; configurable?: Record<string, unknown> },
      ) => {
        const threadId = runtime?.configurable?.thread_id
        const ctx = contextFor(
          runtime?.signal,
          runtime?.toolCallId,
          typeof threadId === "string" && threadId.length > 0 ? threadId : undefined,
        )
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
