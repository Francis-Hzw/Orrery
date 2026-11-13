import { z } from "zod"
import type { ContextStore } from "../context/store"
import type { ToolDefinition } from "./registry"

/**
 * The other half of offload. A handle the agent cannot open is a way of making
 * it forget, not a way of making it remember less loudly - so this tool has to
 * exist before the threshold means anything.
 *
 * Reading a stored body is `read` and auto: the content was already let through
 * the gates when it was first produced, and asking the user again to look at
 * something they already approved would train them to click through prompts.
 */
export function createReadConclusionTool(store: ContextStore): ToolDefinition {
  return {
    name: "read_conclusion",
    description:
      "Fetch the full stored body of an offloaded observation by the id shown in its [offloaded #id] handle.",
    parameters: z.object({ id: z.string().min(1).max(64) }),
    risk: { name: "read_conclusion", floor: "read" },

    async execute(args) {
      const id = String(args.id)
      const record = store.get(id)

      if (!record) {
        return {
          error: `no stored conclusion with id "${id}"`,
          hint: "ids come from [offloaded #...] markers in earlier tool results",
        }
      }

      return {
        id: record.id,
        producedBy: record.tool ?? record.kind,
        args: record.argsJson ? JSON.parse(record.argsJson) : undefined,
        body: record.body,
        tokensBody: record.tokensBody,
      }
    },
  }
}
