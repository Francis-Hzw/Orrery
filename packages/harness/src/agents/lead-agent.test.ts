import { describe, expect, it } from "vitest"
import { EventType } from "@ag-ui/core"
import type { BaseEvent, RunAgentInput } from "@ag-ui/core"
import { LeadAgent, resumeValue } from "./lead-agent"
import type { LeadRuntime } from "../graph/lead"
import { ResumePoints } from "../server/resume-points"
import { LiveRuns } from "../server/live-runs"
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

describe("LeadAgent fork points", () => {
  function recordingRuntime(): { runtime: LeadRuntime; requests: Array<{ checkpointId?: string; resume?: unknown }> } {
    const requests: Array<{ checkpointId?: string; resume?: unknown }> = []
    return {
      requests,
      runtime: async function* run(request) {
        requests.push({ checkpointId: request.checkpointId, resume: request.resume })
        yield { kind: "text", delta: "ok" } satisfies ModelEvent
      },
    }
  }

  const resumed = (payload: unknown): RunAgentInput => ({
    ...input(null),
    resume: [{ interruptId: "i-1", status: "resolved", payload }],
  })

  it("passes an armed fork point into the run and consumes it", async () => {
    const { runtime, requests } = recordingRuntime()
    const points = new ResumePoints()
    const agent = new LeadAgent(runtime, points)
    points.set("thread-9", "cp-7")

    await collect(agent, input("continue"))
    await collect(agent, input("and again"))

    expect(requests[0]?.checkpointId).toBe("cp-7")
    // One-shot: a thread silently anchored to the past is worse than one that
    // has to be pointed there again.
    expect(requests[1]?.checkpointId).toBeUndefined()
  })

  it("does not spend the fork point on a resumed approval", async () => {
    // The run being resumed already chose where it started. Re-anchoring it
    // mid-interrupt would resume a different checkpoint than the one that
    // paused, so the point waits for the next real message.
    const { runtime, requests } = recordingRuntime()
    const points = new ResumePoints()
    const agent = new LeadAgent(runtime, points)
    points.set("thread-9", "cp-7")

    await collect(agent, resumed({ outcome: "allow" }))
    expect(requests[0]?.checkpointId).toBeUndefined()
    expect(points.peek("thread-9")).toBe("cp-7")

    await collect(agent, input("next message"))
    expect(requests[1]?.checkpointId).toBe("cp-7")
  })

  it("still knows the fork point after the runtime clones it", async () => {
    // The trap this class has hit before: clone() drops constructor properties,
    // so a second dependency is silently undefined on every real request while
    // every test that uses the original object stays green.
    const { runtime, requests } = recordingRuntime()
    const points = new ResumePoints()
    points.set("thread-9", "cp-7")

    await collect(new LeadAgent(runtime, points).clone(), input("hi"))

    expect(requests[0]?.checkpointId).toBe("cp-7")
  })

  it("runs unchanged when there is no fork store at all", async () => {
    const { runtime, requests } = recordingRuntime()

    await collect(new LeadAgent(runtime), input("hi"))

    expect(requests[0]?.checkpointId).toBeUndefined()
  })
})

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

    // Keyed by interrupt id, not bare: a bare value is delivered to every pending
    // interrupt in the step, so one "allow" would also answer an approval the
    // operator never saw. The map is the whole point of the resume contract.
    expect(seen[0]?.resume).toEqual({ "int-1": { outcome: "allow" } })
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

    // A dismissal is a denial for that interrupt only, and it still carries the id
    // so it cannot land on a different question that happens to be pending.
    expect(seen[0]?.resume).toMatchObject({ "int-1": { outcome: "deny" } })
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

describe("LeadAgent live runs", () => {
  it("is findable by thread while it streams, and gone once the stream ends", async () => {
    const runs = new LiveRuns()
    let midRun = -1
    const runtime: LeadRuntime = async function* () {
      midRun = runs.count("thread-9")
      yield { kind: "text", delta: "ok" } satisfies ModelEvent
    }

    await collect(new LeadAgent(runtime, undefined, runs), input("hi"))

    // A delete arriving mid-stream had something to find...
    expect(midRun).toBe(1)
    // ...and a turn that already finished is not left registered, or the next
    // delete would wait out its grace on a run that has stopped.
    expect(runs.count("thread-9")).toBe(0)
  })

  it("reaches the graph's own signal when a delete aborts the thread", async () => {
    // The registry has to stop the run, not only the subscriber: the graph is
    // what writes the checkpoints the sweep is trying to remove.
    const runs = new LiveRuns()
    let sawAbort = false
    const runtime: LeadRuntime = async function* (request) {
      yield { kind: "text", delta: "streaming" } satisfies ModelEvent
      sawAbort = await new Promise<boolean>((resolve) => {
        request.signal?.addEventListener("abort", () => resolve(true))
      })
    }

    const subscription = new LeadAgent(runtime, undefined, runs).run(input("hi")).subscribe(() => {})
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(await runs.abortThread("thread-9", 2_000)).toEqual({ aborted: 1, unsettled: 0 })
    expect(sawAbort).toBe(true)

    subscription.unsubscribe()
  })

  it("still tracks live runs after the runtime clones it", async () => {
    // The third constructor property, and the same trap as the second: clone()
    // drops them, and only the HTTP path notices.
    const runs = new LiveRuns()
    let midRun = -1
    const runtime: LeadRuntime = async function* () {
      midRun = runs.count("thread-9")
      yield { kind: "text", delta: "ok" } satisfies ModelEvent
    }

    await collect(new LeadAgent(runtime, undefined, runs).clone(), input("hi"))

    expect(midRun).toBe(1)
  })
})

/**
 * The resume seam on its own, because the failure it prevents is invisible: a bare
 * value reaches every pending interrupt, so with a team two writes paused at the same
 * step become one click.
 */
describe("resumeValue", () => {
  const withResume = (resume: Array<Record<string, unknown>>): RunAgentInput => ({
    ...(input(null) as RunAgentInput),
    resume: resume as never,
  })

  it("keys every answer by its interrupt id", () => {
    expect(
      resumeValue(
        withResume([
          { interruptId: "a", status: "resolved", payload: { outcome: "allow" } },
          { interruptId: "b", status: "cancelled" },
        ]),
      ),
    ).toEqual({ a: { outcome: "allow" }, b: { outcome: "deny", note: "user dismissed the approval prompt" } })
  })

  it("passes a single unkeyed answer through, which cannot broadcast to two", () => {
    // One pending question and one answer: strict resume permits the bare form here,
    // so refusing it would only hang an otherwise correct approval.
    expect(resumeValue(withResume([{ status: "resolved", payload: { outcome: "allow" } }]))).toEqual({ outcome: "allow" })
  })

  it("refuses to guess when several answers carry no ids", () => {
    // Dropping them leaves the run paused with its questions still on screen.
    // Applying either one to both interrupts is the failure this whole function
    // exists to prevent, so "no answer" beats "a guessed answer".
    expect(
      resumeValue(
        withResume([
          { status: "resolved", payload: { outcome: "allow" } },
          { status: "resolved", payload: { outcome: "allow" } },
        ]),
      ),
    ).toBeUndefined()
  })

  it("ignores an empty resume list rather than resuming with nothing", () => {
    expect(resumeValue(withResume([]))).toBeUndefined()
  })
})
