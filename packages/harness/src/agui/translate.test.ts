import { describe, expect, it } from "vitest"
import { EventType } from "@ag-ui/core"
import type { BaseEvent } from "@ag-ui/core"
import { toAguiEvents, type ModelEvent } from "./translate"

const ids = { threadId: "t1", runId: "r1" }

async function* fromList(events: ModelEvent[]): AsyncGenerator<ModelEvent> {
  for (const event of events) yield event
}

async function drain(source: AsyncIterable<ModelEvent>): Promise<BaseEvent[]> {
  const out: BaseEvent[] = []
  for await (const event of toAguiEvents(source, ids)) out.push(event)
  return out
}

function types(events: BaseEvent[]): string[] {
  return events.map((event) => event.type)
}

function toolCallId(event: BaseEvent): string {
  return (event as unknown as { toolCallId: string }).toolCallId
}

function messageId(event: BaseEvent): string {
  return (event as unknown as { messageId: string }).messageId
}

const call: ModelEvent = {
  kind: "tool-call",
  callId: "call-1",
  name: "read_file",
  args: '{"path":"a.ts"}',
  result: "contents",
}

describe("toAguiEvents", () => {
  it("opens and closes a text-only run correctly", async () => {
    const events = await drain(fromList([{ kind: "text", delta: "he" }, { kind: "text", delta: "llo" }]))

    expect(types(events)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ])
    expect(events[0]).toMatchObject({ threadId: "t1", runId: "r1" })
    expect(events.at(-1)).toMatchObject({ threadId: "t1", runId: "r1" })
  })

  it("keeps every text delta in one message", async () => {
    const events = await drain(fromList([{ kind: "text", delta: "a" }, { kind: "text", delta: "b" }]))
    const starts = events.filter((event) => event.type === EventType.TEXT_MESSAGE_START)

    expect(starts).toHaveLength(1)
    expect(new Set(events.filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT).map(messageId)).size).toBe(1)
  })

  it("closes the open text message before a tool call starts", async () => {
    const events = await drain(fromList([{ kind: "text", delta: "let me look" }, call]))

    expect(types(events)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.RUN_FINISHED,
    ])
  })

  it("starts a fresh message for text that resumes after a tool call", async () => {
    const events = await drain(fromList([{ kind: "text", delta: "before" }, call, { kind: "text", delta: "after" }]))
    const starts = events.filter((event) => event.type === EventType.TEXT_MESSAGE_START)

    expect(starts).toHaveLength(2)
    expect(new Set(starts.map(messageId)).size).toBe(2)
  })

  it("carries the real tool call id and arguments through", async () => {
    const events = await drain(fromList([call]))
    const byType = new Map(events.map((event) => [event.type, event]))

    expect(byType.get(EventType.TOOL_CALL_START)).toMatchObject({
      toolCallId: "call-1",
      toolCallName: "read_file",
    })
    expect(byType.get(EventType.TOOL_CALL_ARGS)).toMatchObject({
      toolCallId: "call-1",
      delta: '{"path":"a.ts"}',
    })
    expect(byType.get(EventType.TOOL_CALL_RESULT)).toMatchObject({ toolCallId: "call-1", content: "contents" })
  })

  it("ignores empty deltas instead of emitting a zero-length message", async () => {
    const events = await drain(fromList([{ kind: "text", delta: "" }, { kind: "text", delta: "x" }]))

    expect(types(events).filter((type) => type === EventType.TEXT_MESSAGE_CONTENT)).toHaveLength(1)
  })

  it("finishes cleanly when the model produced nothing", async () => {
    const events = await drain(fromList([]))
    expect(types(events)).toEqual([EventType.RUN_STARTED, EventType.RUN_FINISHED])
  })

  it("closes the run as an interrupt rather than a success", async () => {
    const interruptEvent: ModelEvent = {
      kind: "interrupt",
      interrupt: { id: "int-1", reason: "tool-approval", message: "write_file: outside" },
    }

    const events = await drain(fromList([{ kind: "text", delta: "may I?" }, interruptEvent]))
    const finished = events.at(-1) as unknown as {
      type: string
      outcome?: { type: string; interrupts: Array<{ id: string }> }
    }

    expect(finished.type).toBe(EventType.RUN_FINISHED)
    expect(finished.outcome?.type).toBe("interrupt")
    expect(finished.outcome?.interrupts.map((entry) => entry.id)).toEqual(["int-1"])
    // The question is carried by the outcome, not by a separate event type, so
    // nothing else should have been emitted for it.
    expect(types(events).filter((type) => type === EventType.RUN_FINISHED)).toHaveLength(1)
  })

  it("collects several interrupts into one paused run", async () => {
    const events = await drain(
      fromList([
        { kind: "interrupt", interrupt: { id: "a", reason: "tool-approval" } },
        { kind: "interrupt", interrupt: { id: "b", reason: "tool-approval" } },
      ]),
    )
    const outcome = (events.at(-1) as unknown as { outcome: { interrupts: unknown[] } }).outcome

    expect(outcome.interrupts).toHaveLength(2)
  })

  it("reports a source failure as a closed run error", async () => {
    async function* boom(): AsyncGenerator<ModelEvent> {
      yield { kind: "text", delta: "partial" }
      throw new Error("model exploded")
    }

    const events = await drain(boom())

    expect(types(events)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_ERROR,
    ])
    expect(events.at(-1)).toMatchObject({ message: "model exploded" })
  })

  it("never leaves a text message open, whatever the failure order", async () => {
    async function* toolThenBoom(): AsyncGenerator<ModelEvent> {
      yield call
      throw new Error("late failure")
    }

    const events = await drain(toolThenBoom())
    const started = types(events).filter((type) => type === EventType.TEXT_MESSAGE_START).length
    const ended = types(events).filter((type) => type === EventType.TEXT_MESSAGE_END).length

    expect(started).toBe(ended)
    expect(events.at(-1)?.type).toBe(EventType.RUN_ERROR)
  })
})

describe("the reasoning stream", () => {
  const think: ModelEvent = { kind: "reasoning", delta: "先看" }

  it("brackets a reasoning message with both halves of its opening", async () => {
    const events = await drain(fromList([think, { kind: "reasoning", delta: "要改哪" }]))

    expect(types(events)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.RUN_FINISHED,
    ])

    // One message, not two: the client folds the deltas by id, and a new id per
    // delta would paint the thinking as a list of fragments.
    const ids = new Set(
      events
        .filter((event) => String(event.type).startsWith("REASONING"))
        .map((event) => messageId(event)),
    )
    expect(ids.size).toBe(1)
  })

  it("ends the thinking where the answer begins", async () => {
    const events = await drain(fromList([think, { kind: "text", delta: "结论" }, { kind: "reasoning", delta: "等等" }]))

    expect(types(events)).toEqual([
      EventType.RUN_STARTED,
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      // Reasoning that resumes after the answer is a second block, not text
      // appended to one that has already been closed.
      EventType.REASONING_START,
      EventType.REASONING_MESSAGE_START,
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_END,
      EventType.REASONING_END,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ])

    const opened = events.filter((event) => event.type === EventType.REASONING_START).map(messageId)
    expect(new Set(opened).size).toBe(2)
  })

  it("closes the thinking before a tool call starts", async () => {
    const events = await drain(fromList([think, call]))

    const order = types(events)
    expect(order.indexOf(EventType.REASONING_END)).toBeLessThan(order.indexOf(EventType.TOOL_CALL_START))
    expect(order.filter((type) => type === EventType.REASONING_MESSAGE_END)).toHaveLength(1)
  })

  it("opens nothing for an empty delta", async () => {
    const events = await drain(fromList([{ kind: "reasoning", delta: "" }]))

    expect(types(events)).toEqual([EventType.RUN_STARTED, EventType.RUN_FINISHED])
  })

  it("closes an open block when the run fails", async () => {
    async function* thinkThenBoom(): AsyncGenerator<ModelEvent> {
      yield think
      throw new Error("stream died")
    }

    const events = await drain(thinkThenBoom())
    const started = types(events).filter((type) => type === EventType.REASONING_START).length
    const ended = types(events).filter((type) => type === EventType.REASONING_END).length

    expect(started).toBe(ended)
    expect(events.at(-1)?.type).toBe(EventType.RUN_ERROR)
  })
})
