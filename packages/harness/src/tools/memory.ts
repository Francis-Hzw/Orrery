import { z } from "zod"
import type { ContextStore } from "../context/store"
import type { ToolDefinition } from "./registry"
import type { MemoryCategory, TaskMemory } from "../context/memory"

export function createTaskMemoryTool(store: ContextStore): ToolDefinition {
  return {
    name: "task_memory",
    description: "Manage source-backed task notes (goal, constraint, decision, todo). List returns recent source ids and excerpts. Source returns up to 2000 characters; follow nextOffset. Remember requires an exact quote from a visible source. Notes are historical data; newer user requests win. Use replaceId to update a note with new evidence.",
    parameters: z.object({ action: z.enum(["list", "source", "remember"]),
      category: z.enum(["goal", "constraint", "decision", "todo"]).optional(),
      sourceId: z.string().min(1).max(64).optional(), quote: z.string().min(1).max(300).optional(),
      status: z.enum(["active", "done", "superseded"]).optional(), replaceId: z.string().max(64).optional(),
      offset: z.number().int().min(0).optional(),
    }).refine((args) => args.action === "list" || (args.action === "source" ? !!args.sourceId : !!(args.category && args.sourceId && args.quote)),
      "remember requires category, sourceId and quote"),
    risk: { name: "task_memory", floor: "read" },
    async execute(args, ctx) {
      if (!ctx.threadId) return { error: "没有会话作用域" }
      const threadId = ctx.conversationId ?? ctx.threadId, producer = ctx.agentId ?? "lead"
      if (args.action === "list") return { notes: store.visibleTaskMemory(threadId, producer), sources: store.memorySources(threadId, producer) }
      if (args.action === "source") return { source: store.memorySource(threadId, producer, String(args.sourceId), Number(args.offset ?? 0)) ?? null }
      try { return { note: store.updateTaskMemory(threadId, producer, {
        category: args.category as MemoryCategory, sourceId: String(args.sourceId), quote: String(args.quote),
        status: (args.status ?? "active") as TaskMemory["status"],
        ...(args.replaceId === undefined ? {} : { replaceId: String(args.replaceId) }),
      }) } }
      catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
    },
  }
}
