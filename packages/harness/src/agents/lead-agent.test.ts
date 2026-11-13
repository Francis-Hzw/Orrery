import { describe, expect, it } from "vitest"
import { EventType } from "@ag-ui/core"
import type { BaseEvent, RunAgentInput } from "@ag-ui/core"
import { LeadAgent } from "./lead-agent"
import type { LeadRuntime } from "../graph/lead"
import type { ModelEvent } from "../agui/translate"

function input(text: string | null): RunAgentInput {
  return {
    threadId: "thread-9",
    runId: "run-9",
    state: {},
    messages: text === null ? [] : [{ id: "m1", role: "user", content: text }],
    tools: [],
    context: [],
    forwardedProps: {},
  }
}

async function collect(agent: LeadAgent, runInput: RunAgentInput): Promise<BaseEvent[]> {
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

function fakeRuntime(events: ModelEvent[], seen: { prompt?: string } = {}): LeadRuntime {
  return async function* run(request) {
    seen.prompt = request.prompt
    for (const event of events) yield event
  }
}

describe("LeadAgent", () => {
  it("emits a legal AG-UI sequence for a plain answer", async () => {
    const events = await collect(
      new LeadAgent(fakeRuntime([{ kind: "text", delta: "done " }, { kind: "text", delta: "already" }])),
      input("hi"),
    )

    expect(events.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ])
  })

  it("forwards only the newest user turn to the runtime", async () => {
    const seen: { prompt?: string } = {}
    await collect(new LeadAgent(fakeRuntime([{ kind: "text", delta: "x" }], seen)), input("read main.ts"))

    expect(seen.prompt).toBe("read main.ts")
  })

  it("never calls the runtime when there is nothing to act on", async () => {
    let called = false
    const agent = new LeadAgent(async function* () {
      called = true
    })

    const events = await collect(agent, input(null))

    expect(called).toBe(false)
    expect(events.map((event) => event.type)).toContain(EventType.TEXT_MESSAGE_CONTENT)
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED)
  })

  it("opens the lifecycle before reporting a failure raised before any event", async () => {
    const agent = new LeadAgent(function* () {
      throw new Error("no provider key")
    } as unknown as LeadRuntime)

    const events = await collect(agent, input("hi"))

    expect(events.map((event) => event.type)).toEqual([EventType.RUN_STARTED, EventType.RUN_ERROR])
    expect(events[1]).toMatchObject({ message: "no provider key" })
  })

  it("streams a tool call through as AG-UI tool events", async () => {
    const events = await collect(
      new LeadAgent(
        fakeRuntime([
          { kind: "text", delta: "reading" },
          { kind: "tool-call", callId: "c1", name: "read_file", args: "{}", result: "hello" },
          { kind: "text", delta: "it says hello" },
        ]),
      ),
      input("what does it say"),
    )

    const types = events.map((event) => event.type)
    expect(types).toContain(EventType.TOOL_CALL_START)
    expect(types).toContain(EventType.TOOL_CALL_RESULT)
    expect(types.filter((type) => type === EventType.TEXT_MESSAGE_START)).toHaveLength(2)
    expect(types.indexOf(EventType.TEXT_MESSAGE_END)).toBeLessThan(types.indexOf(EventType.TOOL_CALL_START))
  })

  it("survives clone(), which the CopilotKit runtime performs per request", async () => {
    // AbstractAgent.clone() drops constructor parameter properties. Without an
    // explicit override the cloned agent reaches run() with no runtime and
    // fails at the first yield - a bug invisible to every test that calls the
    // original object, which is how it survived the first pass.
    const agent = new LeadAgent(fakeRuntime([{ kind: "text", delta: "cloned fine" }]))
    const events = await collect(agent.clone() as LeadAgent, input("hi"))

    expect(events.map((event) => event.type)).not.toContain(EventType.RUN_ERROR)
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED)
    const text = events
      .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
      .map((event) => (event as unknown as { delta: string }).delta)
      .join("")
    expect(text).toBe("cloned fine")
  })

  it("resumes a paused run instead of starting a new turn", async () => {
    const seen: Array<{ resume?: unknown; prompt?: string }> = []
    const agent = new LeadAgent(async function* (request) {
      seen.push(request)
      yield { kind: "text", delta: "thanks, continuing" }
    })

    const input: RunAgentInput = {
      threadId: "thread-9",
      runId: "run-10",
      state: {},
      messages: [{ id: "m1", role: "user", content: "write it outside" }],
      tools: [],
      context: [],
      forwardedProps: {},
      resume: [{ interruptId: "int-1", status: "resolved", payload: { outcome: "allow" } }],
    }

    const events = await collect(agent, input)

    expect(seen[0]?.resume).toEqual({ outcome: "allow" })
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED)
  })

  it("turns a dismissed prompt into a denial, not a silent allow", async () => {
    const seen: Array<{ resume?: unknown }> = []
    const agent = new LeadAgent(async function* (request) {
      seen.push(request)
      yield { kind: "text", delta: "ok" }
    })

    await collect(agent, {
      threadId: "thread-9",
      runId: "run-11",
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
      resume: [{ interruptId: "int-1", status: "cancelled" }],
    })

    expect(seen[0]?.resume).toMatchObject({ outcome: "deny" })
  })

  it("runs the graph on a resume even with no user message in the input", async () => {
    let called = false
    const agent = new LeadAgent(async function* () {
      called = true
      yield { kind: "text", delta: "resumed" }
    })

    await collect(agent, {
      threadId: "thread-9",
      runId: "run-12",
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
      resume: [{ interruptId: "int-1", status: "resolved", payload: { outcome: "allow" } }],
    })

    expect(called).toBe(true)
  })

  it("emits a paused outcome when the graph stops on an approval", async () => {
    const agent = new LeadAgent(async function* () {
      yield { kind: "text", delta: "that writes outside the project" }
      yield { kind: "interrupt", interrupt: { id: "int-7", reason: "tool-approval" } }
    })

    const events = await collect(agent, input("write it outside"))
    const finished = events.at(-1) as unknown as {
      type: string
      outcome?: { type: string; interrupts: Array<{ id: string }> }
    }

    expect(finished.type).toBe(EventType.RUN_FINISHED)
    expect(finished.outcome?.interrupts.map((entry) => entry.id)).toEqual(["int-7"])
  })

  it("stops consuming when the run is aborted", async () => {
    const agent = new LeadAgent(async function* () {
      yield { kind: "text", delta: "first" }
      await new Promise((resolve) => setTimeout(resolve, 50))
      yield { kind: "text", delta: "never seen" }
    })

    const received: BaseEvent[] = []
    await new Promise<void>((resolve, reject) => {
      agent.run(input("go")).subscribe({
        next: (event) => {
          received.push(event)
          if (event.type === EventType.TEXT_MESSAGE_CONTENT) agent.abortRun()
        },
        error: reject,
        complete: resolve,
      })
    })

    const text = received
      .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
      .map((event) => (event as unknown as { delta: string }).delta)
      .join("")

    expect(text).toBe("first")
    expect(received.map((event) => event.type)).not.toContain(EventType.RUN_FINISHED)
  })
})
