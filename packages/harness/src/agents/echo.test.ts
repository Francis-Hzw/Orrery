import { describe, expect, it } from "vitest"
import { EventType } from "@ag-ui/core"
import type {
  BaseEvent,
  RunAgentInput,
  RunFinishedEvent,
  RunStartedEvent,
  TextMessageContentEvent,
} from "@ag-ui/core"
import { EchoAgent } from "./echo"

function input(messages: RunAgentInput["messages"]): RunAgentInput {
  return {
    threadId: "thread-1",
    runId: "run-1",
    state: {},
    messages,
    tools: [],
    context: [],
    forwardedProps: {},
  }
}

function userMessage(id: string, content: string) {
  return { id, role: "user" as const, content }
}

async function collect(agent: EchoAgent, runInput: RunAgentInput): Promise<BaseEvent[]> {
  const events: BaseEvent[] = []
  await new Promise<void>((resolve, reject) => {
    agent.run(runInput).subscribe({
      next: (event) => events.push(event),
      error: reject,
      complete: resolve,
    })
  })
  return events
}

function deltas(events: BaseEvent[]): string[] {
  return events
    .filter((event): event is TextMessageContentEvent => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => event.delta)
}

function started(events: BaseEvent[]): RunStartedEvent | undefined {
  return events.find((event): event is RunStartedEvent => event.type === EventType.RUN_STARTED)
}

function finished(events: BaseEvent[]): RunFinishedEvent | undefined {
  return events.find((event): event is RunFinishedEvent => event.type === EventType.RUN_FINISHED)
}

describe("EchoAgent", () => {
  it("emits the full AG-UI lifecycle in order", async () => {
    const events = await collect(new EchoAgent(), input([userMessage("m1", "hello orrery")]))
    const types = events.map((event) => event.type)

    expect(types[0]).toBe(EventType.RUN_STARTED)
    expect(types[1]).toBe(EventType.TEXT_MESSAGE_START)
    expect(types.slice(2, -2)).toEqual(Array(4).fill(EventType.TEXT_MESSAGE_CONTENT))
    expect(types.at(-2)).toBe(EventType.TEXT_MESSAGE_END)
    expect(types.at(-1)).toBe(EventType.RUN_FINISHED)
  })

  it("streams the reply as several deltas rather than one block", async () => {
    const events = await collect(new EchoAgent(), input([userMessage("m1", "hello orrery")]))
    const pieces = deltas(events)

    expect(pieces.length).toBeGreaterThan(1)
    expect(pieces.join("")).toBe("hello orrery")
  })

  it("carries the inbound thread and run ids through", async () => {
    const events = await collect(new EchoAgent(), input([userMessage("m1", "hi")]))

    expect(started(events)).toMatchObject({ threadId: "thread-1", runId: "run-1" })
    expect(finished(events)).toMatchObject({ threadId: "thread-1", runId: "run-1" })
  })

  it("echoes the most recent user message only", async () => {
    const events = await collect(
      new EchoAgent(),
      input([userMessage("m1", "first question"), userMessage("m2", "second question")]),
    )

    expect(deltas(events).join("")).toBe("second question")
  })

  it("still completes a run when there is no user text to echo", async () => {
    const events = await collect(new EchoAgent(), input([]))

    expect(started(events)).toBeDefined()
    expect(finished(events)).toBeDefined()
    expect(events.map((event) => event.type)).not.toContain(EventType.RUN_ERROR)
    expect(deltas(events).join("")).not.toBe("")
  })
})
