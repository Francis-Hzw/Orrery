import { AIMessageChunk, ToolMessage } from "@langchain/core/messages"
import { Command, MemorySaver, type BaseCheckpointSaver, type Interrupt } from "@langchain/langgraph"
import { createReactAgent } from "@langchain/langgraph/prebuilt"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { StructuredToolInterface } from "@langchain/core/tools"
import type { Interrupt as AguiInterrupt } from "@ag-ui/core"
import type { ModelEvent } from "../agui/translate"

export interface LeadRequest {
  /** The new user turn. History comes from the thread's checkpoint. */
  prompt: string
  threadId: string
  signal?: AbortSignal
  /**
   * Set when answering a paused approval. It resumes the existing run rather
   * than starting a new turn, so a paused task is not mistaken for a fresh
   * request and the graph does not replay the user message.
   */
  resume?: unknown
}

export type LeadRuntime = (request: LeadRequest) => AsyncIterable<ModelEvent>

const SYSTEM_PROMPT = `You are Orrery, a coding agent running on the user's machine.

You work through tools, and you read before you write. When you need to know
what a file contains, read it; do not guess. Prefer small, targeted edits over
rewriting whole files.

Tool results are text. Read the marker, because they mean different things:
- NEEDS_APPROVAL: the action was NOT performed and a person has to be asked.
  Say so and ask them; do not retry the same call.
- DENIED: a person was asked and said no to this call. Do not retry it, but it
  was their choice for this one action, not a permanent rule.
- REFUSED: policy forbids this kind of action here. Retrying cannot change that;
  explain what blocked it and offer an alternative.
- ERROR: the tool itself failed. You may retry once with different arguments.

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
  checkpointer?: BaseCheckpointSaver
}): LeadRuntime {
  const agent = createReactAgent({
    llm: deps.model,
    tools: deps.tools,
    // createReactAgent accepts a string prompt as the system message.
    prompt: SYSTEM_PROMPT,
    // interrupt() cannot pause anything without a checkpointer - the paused
    // task has to live somewhere for the resume to find it. MemorySaver holds
    // it for the life of the process; A4 swaps in SqliteSaver so a restart
    // does not orphan a run a human was asked about.
    checkpointer: deps.checkpointer ?? new MemorySaver(),
  })

  return async function* runLead(request) {
    const config = {
      streamMode: "messages" as const,
      recursionLimit: deps.recursionLimit ?? 30,
      configurable: { thread_id: request.threadId },
      ...(request.signal ? { signal: request.signal } : {}),
    }

    const input =
      request.resume === undefined
        ? { messages: [{ role: "user", content: request.prompt }] }
        : new Command({ resume: request.resume })

    const stream = await agent.stream(input, config)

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

    // A paused graph ends its stream normally. The question is in the
    // checkpoint, so it has to be read back before anyone can answer it.
    const state = await agent.getState({ configurable: { thread_id: request.threadId } })
    for (const entry of (state.tasks ?? []).flatMap((task) => task.interrupts ?? [])) {
      yield { kind: "interrupt", interrupt: toAguiInterrupt(entry) }
    }
  }
}

/**
 * LangGraph's interrupt carries the harness `ApprovalRequest` in `value`. The
 * id comes from the checkpoint rather than being generated here, because the
 * resume has to name the same interrupt the client was shown.
 */
function toAguiInterrupt(entry: Interrupt): AguiInterrupt {
  const value = (entry.value ?? {}) as {
    reason?: string
    message?: string
    metadata?: Record<string, unknown>
  }

  return {
    id: entry.id ?? crypto.randomUUID(),
    reason: value.reason ?? "tool-approval",
    ...(value.message ? { message: value.message } : {}),
    ...(value.metadata ? { metadata: value.metadata } : {}),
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
