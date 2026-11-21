import { randomUUID } from "node:crypto"
import { EventType } from "@ag-ui/core"
import type { BaseEvent, Interrupt } from "@ag-ui/core"

/**
 * What the graph layer produces. Kept deliberately small and independent of
 * LangGraph so the AG-UI mapping - the part with real ordering rules - can be
 * tested without a model, a graph, or a network.
 */
export type ModelEvent =
  | { kind: "text"; delta: string }
  /**
   * The model's own working-out, streamed before the answer it leads to.
   *
   * Its own message rather than a prefix on the answer: the answer is what the
   * user asked for, and text that has to be scrolled past to reach it is a
   * different thing from text that can be folded away. The client renders a
   * `reasoning` message as a collapsible block, and keeps it out of the way
   * once the answer arrives.
   */
  | { kind: "reasoning"; delta: string }
  | { kind: "tool-call"; callId: string; name: string; args: string; result: string }
  /**
   * The run paused on a human. It is an event rather than a thrown signal
   * because it has to arrive after the text that preceded it, and it changes
   * how the run closes: an interrupt is a finished run with a payload, not an
   * error.
   */
  | { kind: "interrupt"; interrupt: Interrupt }
  /**
   * Side-channel progress that is not the answer: one MoA branch, say. It is an
   * event rather than part of the text stream because the text stream is the
   * user's answer, and interleaving progress into it is the failure mode this
   * whole feature has had to be taught about twice.
   *
   * `messageId` is stable per branch, so the client folds updates into one row
   * instead of appending a new one per report.
   */
  | { kind: "activity"; messageId: string; activityType: string; content: Record<string, unknown> }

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
  let openReasoning: string | null = null
  const pending: Interrupt[] = []

  const closeText = function* (): Generator<BaseEvent> {
    if (openText === null) return
    yield { type: EventType.TEXT_MESSAGE_END, messageId: openText }
    openText = null
  }

  const closeReasoning = function* (): Generator<BaseEvent> {
    if (openReasoning === null) return
    yield { type: EventType.REASONING_MESSAGE_END, messageId: openReasoning }
    yield { type: EventType.REASONING_END, messageId: openReasoning }
    openReasoning = null
  }

  const openReasoningMessage = function* (): Generator<BaseEvent> {
    if (openReasoning !== null) return
    openReasoning = randomUUID()
    // Both halves of the opening: `REASONING_START` brackets the span, and
    // `REASONING_MESSAGE_START` is what makes a message the client can put in
    // the list. Emitting only the second leaves a reasoning message that never
    // appears, and nothing in the stream says so.
    yield { type: EventType.REASONING_START, messageId: openReasoning }
    yield { type: EventType.REASONING_MESSAGE_START, messageId: openReasoning, role: "reasoning" }
  }

  try {
    for await (const event of source) {
      if (event.kind === "reasoning") {
        if (event.delta.length === 0) continue
        yield* openReasoningMessage()
        yield { type: EventType.REASONING_MESSAGE_CONTENT, messageId: openReasoning!, delta: event.delta }
        continue
      }

      if (event.kind === "text") {
        if (event.delta.length === 0) continue
        // The working-out ends where the answer begins, even if the model kept
        // talking in both channels: two open messages would leave the client
        // holding a reasoning block that never collapses.
        yield* closeReasoning()
        if (openText === null) {
          openText = randomUUID()
          yield { type: EventType.TEXT_MESSAGE_START, messageId: openText, role: "assistant" }
        }
        yield { type: EventType.TEXT_MESSAGE_CONTENT, messageId: openText, delta: event.delta }
        continue
      }

      if (event.kind === "activity") {
        // No closeText() here: an activity message has its own id and does not
        // compete with the streaming answer. Progress that interrupts the text
        // message it shares a run with is the bug, not the requirement.
        yield {
          type: EventType.ACTIVITY_SNAPSHOT,
          messageId: event.messageId,
          activityType: event.activityType,
          content: event.content,
          replace: true,
        }
        continue
      }

      if (event.kind === "interrupt") {
        // Reported when the run closes rather than here: the client learns to
        // wait from RUN_FINISHED's outcome, and an interrupt emitted mid-run
        // would leave it waiting on an event that never arrives.
        pending.push(event.interrupt)
        continue
      }

      yield* closeReasoning()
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

    yield* closeReasoning()
    yield* closeText()
    yield pending.length > 0
      ? {
          type: EventType.RUN_FINISHED,
          threadId: ids.threadId,
          runId: ids.runId,
          outcome: { type: "interrupt", interrupts: pending },
        }
      : { type: EventType.RUN_FINISHED, threadId: ids.threadId, runId: ids.runId }
  } catch (error) {
    // Close what is open before reporting the failure, or the client is left
    // holding a message that never ends.
    yield* closeReasoning()
    yield* closeText()
    yield {
      type: EventType.RUN_ERROR,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}
