import { describe, expect, it } from "vitest"
import { LiveRuns } from "./live-runs"

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

describe("LiveRuns", () => {
  it("lists every active thread and retains stopping runs until actual completion", async () => {
    const runs = new LiveRuns()
    const first = runs.begin("A", new AbortController())
    const second = runs.begin("B", new AbortController())
    runs.begin("A", new AbortController()).end()
    expect(runs.snapshot()).toEqual([
      { threadId: "A", startedAt: first.startedAt, runs: 1, stopping: false },
      { threadId: "B", startedAt: second.startedAt, runs: 1, stopping: false },
    ])
    expect(await runs.abortThread("A", 1)).toEqual({ aborted: 1, unsettled: 1 })
    expect(runs.snapshot()[0]?.stopping).toBe(true)
    expect(second.controller.signal.aborted).toBe(false)
    first.end()
    expect(runs.snapshot().map(task => task.threadId)).toEqual(["B"])
    second.end()
  })
  it("tracks a run until it ends, and drops the thread entirely", () => {
    const runs = new LiveRuns()
    const first = runs.begin("t", new AbortController())
    const second = runs.begin("t", new AbortController())

    expect(runs.count("t")).toBe(2)

    first.end()
    // Releasing one of two must not clear the entry the other is still in.
    expect(runs.count("t")).toBe(1)

    second.end()
    expect(runs.count("t")).toBe(0)
    expect(runs.count("never-started")).toBe(0)
  })

  it("tolerates ending twice, since the stream and the teardown both report it", () => {
    const runs = new LiveRuns()
    const run = runs.begin("t", new AbortController())

    run.end()
    run.end()

    expect(runs.count("t")).toBe(0)
  })

  it("aborts nothing and reports nothing for a thread with no run", async () => {
    expect(await new LiveRuns().abortThread("t", 20)).toEqual({ aborted: 0, unsettled: 0 })
  })

  it("waits for the run to end rather than only asking it to stop", async () => {
    // This is the property the delete depends on. Aborting is a request; the
    // graph can still be mid-write when it lands, and sweeping the databases at
    // that moment is how a deleted conversation checkpoints itself back in.
    const runs = new LiveRuns()
    const run = runs.begin("t", new AbortController())

    let ended = false
    const report = runs.abortThread("t", 2_000).then(() => ended)

    await tick()
    expect(run.controller.signal.aborted).toBe(true)

    // Still unsatisfied: nothing has called end() yet, so the sweep has not
    // been handed back the thread.
    let handedBack = false
    void report.then(() => {
      handedBack = true
    })
    await tick()
    expect(handedBack).toBe(false)

    ended = true
    run.end()

    // False here would mean the delete was cleared to sweep while the turn was
    // still running, which is the race this class exists to close.
    expect(await report).toBe(true)
  })

  it("gives up on a stuck run and says so instead of hanging the delete", async () => {
    // A turn wedged on a provider socket with no timeout would never call end().
    // The grace period exists so one of those cannot make delete wait forever,
    // and `unsettled` exists so the UI can warn about the ghost row rather than
    // let it arrive as a surprise.
    const runs = new LiveRuns()
    const stuck = runs.begin("t", new AbortController())
    runs.begin("t", new AbortController()).end()

    expect(await runs.abortThread("t", 20)).toEqual({ aborted: 1, unsettled: 1 })

    // The abort still reached it, and it is still registered for the next delete.
    expect(stuck.controller.signal.aborted).toBe(true)
    expect(runs.count("t")).toBe(1)
  })
})
