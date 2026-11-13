import { AIMessageChunk, ToolMessage } from "@langchain/core/messages"
import { createReactAgent } from "@langchain/langgraph/prebuilt"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { StructuredToolInterface } from "@langchain/core/tools"
import type { ModelEvent } from "../agui/translate"

export interface LeadRequest {
  /** The new user turn. History is the checkpointer's job, not the caller's. */
  prompt: string
  threadId: string
  signal?: AbortSignal
}

export type LeadRuntime = (request: LeadRequest) => AsyncIterable<ModelEvent>

const SYSTEM_PROMPT = `You are Orrery, a coding agent running on the user's machine.

You work through tools, and you read before you write. When you need to know
what a file contains, read it; do not guess. Prefer small, targeted edits over
rewriting whole files.

Tool results are text. A result beginning with NEEDS_APPROVAL means the action
was NOT performed and is waiting on the user - say so plainly and do not retry
the same call. A result beginning with REFUSED means policy blocked it; a result
beginning with ERROR means the tool itself failed, which you may retry once with
different arguments.

State what you are about to do before you do it, and report what actually
happened afterwards rather than what you intended.`

/**
 * Accumulating `tool_call_chunks` is where streamed tool calls usually break:
 * the id and name arrive on the first chunk and the arguments stream in after,
 * spread across indices. Without this map there is no way to know which
 * argument fragment belongs to which call.
 */
export function createLeadRuntime(deps: {
  model: BaseChatModel
  tools: StructuredToolInterface[]
  recursionLimit?: number
}): LeadRuntime {
  const agent = createReactAgent({
    llm: deps.model,
    tools: deps.tools,
    // createReactAgent accepts a string prompt as the system message.
    prompt: SYSTEM_PROMPT,
  })

  return async function* runLead(request) {
    const stream = await agent.stream(
      { messages: [{ role: "user", content: request.prompt }] },
      {
        streamMode: "messages",
        recursionLimit: deps.recursionLimit ?? 30,
        signal: request.signal,
      },
    )

    const idByIndex = new Map<number, string>()
    const argsByCallId = new Map<string, string>()
    const nameByCallId = new Map<string, string>()

    for await (const [chunk] of stream as AsyncIterable<[unknown, unknown]>) {
      if (chunk instanceof AIMessageChunk) {
        if (typeof chunk.content === "string" && chunk.content.length > 0) {
          yield { kind: "text", delta: chunk.content }
        }

        for (const call of chunk.tool_call_chunks ?? []) {
          const index = call.index ?? 0
          if (call.id) {
            idByIndex.set(index, call.id)
            if (call.name) nameByCallId.set(call.id, call.name)
            if (!argsByCallId.has(call.id)) argsByCallId.set(call.id, "")
          }
          const callId = idByIndex.get(index)
          if (callId && call.args) {
            argsByCallId.set(callId, (argsByCallId.get(callId) ?? "") + call.args)
          }
        }
        continue
      }

      if (chunk instanceof ToolMessage) {
        const callId = chunk.tool_call_id ?? crypto.randomUUID()
        yield {
          kind: "tool-call",
          callId,
          name: typeof chunk.name === "string" ? chunk.name : (nameByCallId.get(callId) ?? "tool"),
          args: argsByCallId.get(callId) ?? "{}",
          result: textOf(chunk.content),
        }
      }
    }
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "string" ? part : ((part as { text?: string }).text ?? JSON.stringify(part)),
      )
      .join("")
  }
  return JSON.stringify(content ?? "")
}
