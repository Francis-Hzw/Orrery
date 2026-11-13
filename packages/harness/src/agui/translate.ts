import { randomUUID } from "node:crypto"
import { EventType } from "@ag-ui/core"
import type { BaseEvent } from "@ag-ui/core"

/**
 * What the graph layer produces. Kept deliberately small and independent of
 * LangGraph so the AG-UI mapping - the part with real ordering rules - can be
 * tested without a model, a graph, or a network.
 */
export type ModelEvent =
  | { kind: "text"; delta: string }
  | { kind: "tool-call"; callId: string; name: string; args: string; result: string }

export interface RunIds {
  threadId: string
  runId: string
}

/**
 * Turns a model stream into a legal AG-UI event sequence.
 *
 * Two rules drive the whole design. A text message must be closed before a
 * tool call starts, and only one may be open at a time - so a tool call flushes
 * whatever text was streaming. And because the tool call is emitted only once
 * its result exists, the ids and arguments are the real ones rather than a
 * guess assembled from partial `tool_call_chunks`, which is where streaming
 * tool calls usually go wrong.
 *
 * The cost is that the UI sees a tool call when it finishes rather than when
 * it starts. Approval needs the opposite ordering, and that path goes through
 * the interrupt rather than through here.
 */
export async function* toAguiEvents(
  source: AsyncIterable<ModelEvent>,
  ids: RunIds,
): AsyncGenerator<BaseEvent> {
  yield { type: EventType.RUN_STARTED, threadId: ids.threadId, runId: ids.runId }

  let openText: string | null = null

  const closeText = function* (): Generator<BaseEvent> {
    if (openText === null) return
    yield { type: EventType.TEXT_MESSAGE_END, messageId: openText }
    openText = null
  }

  try {
    for await (const event of source) {
      if (event.kind === "text") {
        if (event.delta.length === 0) continue
        if (openText === null) {
          openText = randomUUID()
          yield { type: EventType.TEXT_MESSAGE_START, messageId: openText, role: "assistant" }
        }
        yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: openText, delta: event.delta }
        continue
      }

      yield* closeText()
      yield { type: EventType.TOOL_CALL_START, toolCallId: event.callId, toolCallName: event.name }
      yield { type: EventType.TOOL_CALL_ARGS, toolCallId: event.callId, delta: event.args }
      yield { type: EventType.TOOL_CALL_END, toolCallId: event.callId }
      yield {
        type: EventType.TOOL_CALL_RESULT,
        toolCallId: event.callId,
        messageId: randomUUID(),
        content: event.result,
      }
    }

    yield* closeText()
    yield { type: EventType.RUN_FINISHED, threadId: ids.threadId, runId: ids.runId }
  } catch (error) {
    // Close what is open before reporting the failure, or the client is left
    // holding a message that never ends.
    yield* closeText()
    yield {
      type: EventType.RUN_ERROR,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}
