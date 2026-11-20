import { Observable, of, throwError } from "rxjs"
import { describe, expect, it } from "vitest"
import { EventType } from "@ag-ui/core"
import type { BaseEvent, Message } from "@ag-ui/core"
import { InMemoryAgentRunner, type AgentRunner } from "@copilotkit/runtime/v2"
import { CheckpointBackedRunner } from "./runner"

const text = (delta: string): BaseEvent => ({
  type: EventType.TEXT_MESSAGE_CONTENT,
  messageId: "m1",
  delta,
})

const restored: Message[] = [{ id: "u1", role: "user", content: "之前问过的问题" }]

/** The inner runner, reduced to what `connect` does. */
function inner(connect: () => Observable<BaseEvent>): AgentRunner {
  return {
    connect,
    run: () => of(text("ran")),
    isRunning: async () => false,
    stop: async () => undefined,
  } as unknown as AgentRunner
}

const collect = (source: Observable<BaseEvent>): Promise<BaseEvent[]> =>
  new Promise((resolve, reject) => {
    const events: BaseEvent[] = []
    source.subscribe({ next: (event) => events.push(event), complete: () => resolve(events), error: reject })
  })

const request = { threadId: "t-1" } as const

describe("CheckpointBackedRunner.connect", () => {
  it("replays from the checkpoint when memory has nothing", async () => {
    const asked: string[] = []
    const runner = new CheckpointBackedRunner(
      async (threadId) => {
        asked.push(threadId)
        return restored
      },
      inner(() => new Observable((subscriber) => subscriber.complete())),
    )

    const events = await collect(runner.connect(request))

    expect(asked).toEqual(["t-1"])
    expect(events).toEqual([{ type: EventType.MESSAGES_SNAPSHOT, messages: restored }])
  })

  it("forwards what memory has, and never consults the checkpoint", async () => {
    let asked = 0
    const runner = new CheckpointBackedRunner(
      async () => {
        asked += 1
        return restored
      },
      inner(() => of(text("a"), text("b"))),
    )

    const events = await collect(runner.connect(request))

    expect(events.map((event) => event.type)).toEqual([
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CONTENT,
    ])
    expect(asked).toBe(0)
  })

  it("asks the real in-memory runner for a thread it never saw", async () => {
    // Not a courtesy to the stub above: this is the assumption the whole design
    // rests on - that `InMemoryAgentRunner.connect` completes without emitting
    // for an unknown thread, rather than erroring or hanging. If it ever emits
    // a keep-alive, the fallback below stops firing and the pane is empty again.
    const runner = new CheckpointBackedRunner(async () => restored)

    const events = await collect(runner.connect({ threadId: "never-run-here" } as never))

    expect(events).toEqual([{ type: EventType.MESSAGES_SNAPSHOT, messages: restored }])
  })

  it("surfaces a store that will not answer instead of claiming an empty conversation", async () => {
    const runner = new CheckpointBackedRunner(
      async () => {
        throw new Error("database is locked")
      },
      inner(() => new Observable((subscriber) => subscriber.complete())),
    )

    await expect(collect(runner.connect(request))).rejects.toThrow("database is locked")
  })

  it("passes a failing inner stream straight through", async () => {
    const runner = new CheckpointBackedRunner(
      async () => restored,
      inner(() => throwError(() => new Error("connection reset"))),
    )

    await expect(collect(runner.connect(request))).rejects.toThrow("connection reset")
  })

  it("abandons the replay when the client disconnects first", async () => {
    let unsubscribed = false
    const runner = new CheckpointBackedRunner(
      async () => restored,
      inner(
        () =>
          new Observable((subscriber) => {
            subscriber.add(() => {
              unsubscribed = true
            })
            // Never completes: this is the join-a-live-run case.
          }),
      ),
    )

    const subscription = runner.connect(request).subscribe()
    subscription.unsubscribe()

    expect(unsubscribed).toBe(true)
  })
})

describe("CheckpointBackedRunner delegation", () => {
  it("leaves run, isRunning and stop to the shipped runner", async () => {
    const calls: string[] = []
    const runner = new CheckpointBackedRunner(
      async () => restored,
      {
        connect: () => {
          calls.push("connect")
          return of()
        },
        run: () => {
          calls.push("run")
          return of()
        },
        isRunning: () => {
          calls.push("isRunning")
          return Promise.resolve(true)
        },
        stop: () => {
          calls.push("stop")
          return Promise.resolve(false)
        },
      } as unknown as AgentRunner,
    )

    await collect(runner.run(request as never))
    expect(await runner.isRunning(request as never)).toBe(true)
    expect(await runner.stop(request as never)).toBe(false)
    await collect(runner.connect(request))

    expect(calls).toEqual(["run", "isRunning", "stop", "connect"])
  })
})
