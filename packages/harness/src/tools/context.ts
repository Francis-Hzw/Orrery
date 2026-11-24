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

    async execute(args, ctx) {
      const id = String(args.id)
      if (!ctx.threadId) return { error: "no thread id on this call, so stored bodies cannot be scoped to it" }
      const scope = ctx.conversationId ?? ctx.threadId

      const record = store.get(scope, id)

      if (!record) {
        return {
          error: `no stored conclusion with id "${id}" in this thread`,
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

/**
 * Asking the index what it already holds.
 *
 * The offloaded marker names one tool call, which answers "did I read this file"
 * but not "what do I have about auth". Without the second question there is no
 * reason to keep a store at all - the agent just re-reads everything.
 *
 * Returns summaries only. An agent that searches and gets bodies back has paid
 * twice for the same tokens, which is the entire cost side of this feature.
 */
export function createSearchConclusionsTool(store: ContextStore): ToolDefinition {
  return {
    name: "search_conclusions",
    description:
      "Search this conversation's offloaded index by text, producing tool, or file path. Returns ids and summaries, never bodies - each hit says which agent's reading produced it, and `producer` narrows to one agent. Follow an id with read_conclusion.",
    parameters: z.object({
      query: z.string().min(1).max(200).optional().describe("substring matched against titles and summaries"),
      tool: z.string().min(1).max(64).optional().describe("only results produced by this tool"),
      producer: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('only entries cached by this agent: "lead", or an expert id like "terra"'),
      path: z.string().min(1).max(300).optional().describe("only results about files under this path fragment"),
      limit: z.number().int().min(1).max(50).optional().describe("how many hits, newest first, default 10"),
    }),
    risk: { name: "search_conclusions", floor: "read" },

    async execute(args, ctx) {
      if (!ctx.threadId) return { error: "no thread id on this call, so the index cannot be scoped to it" }
      const scope = ctx.conversationId ?? ctx.threadId

      const hits = store.search({
        threadId: scope,
        /*
         * Browsing stays conversation-wide, which is a decision and not an oversight: the
         * expert that is handed a handle has to be able to find the lead's cached reads too,
         * or it re-opens files the conversation already holds (§8.3's S4-2 case). So the
         * answer to "an expert's thirty reads flooding the lead's index" is attribution plus
         * an optional filter, not a hidden partition - and the partition would have been the
         * thing that broke handles.
         */
        producer: optional(args.producer),
        query: optional(args.query),
        tool: optional(args.tool),
        path: optional(args.path),
        limit: args.limit === undefined ? undefined : Number(args.limit),
      })

      return {
        hits,
        totalStored: store.count(scope),
        hint: hits.length > 0 ? "call read_conclusion(id) for the body of any hit" : undefined,
      }
    },
  }
}

function optional(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}
