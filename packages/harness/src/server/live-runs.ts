/**
 * Which threads have a run in flight, and how to stop one.
 *
 * The checkpointer does not know that a run was deleted out from under it, so
 * without this a delete could sweep both databases and then have the still
 * running turn write the thread's next checkpoint back - the conversation
 * reappearing in the sidebar after the UI said it was gone.
 *
 * A run paused on an approval is deliberately *not* in here. Its response has
 * already ended; the graph is waiting in the checkpoint, not executing, and
 * there is nothing to abort.
 */
export class LiveRuns {
  private readonly byThread = new Map<string, Set<LiveRun>>()

  /**
   * Registers a run the moment it starts. The caller ends it when the graph
   * stream is over - not when the client unsubscribes, which only asks for the
   * stop and leaves the writes still in flight.
   */
  begin(threadId: string, controller: AbortController): LiveRun {
    const run = new LiveRun(threadId, controller, (finished) => {
      const runs = this.byThread.get(threadId)
      runs?.delete(finished)
      if (runs && runs.size === 0) this.byThread.delete(threadId)
    })

    const runs = this.byThread.get(threadId)
    if (runs) runs.add(run)
    else this.byThread.set(threadId, new Set([run]))

    return run
  }

  total(): number { return [...this.byThread.values()].reduce((sum, runs) => sum + runs.size, 0) }
  snapshot(): { threadId: string; startedAt: string; runs: number; stopping: boolean }[] {
    return [...this.byThread].map(([threadId, entries]) => {
      const runs = [...entries]
      return { threadId, startedAt: runs[0]!.startedAt, runs: runs.length, stopping: runs.some(run => run.controller.signal.aborted) }
    })
  }
  async abortAll(): Promise<number> {
    const stopped = await Promise.all([...this.byThread.keys()].map(thread => this.abortThread(thread)))
    return stopped.reduce((n, row) => n + row.unsettled, 0)
  }

  count(threadId: string): number {
    return this.byThread.get(threadId)?.size ?? 0
  }

  /**
   * Aborts every run on one thread and waits for them to actually end.
   *
   * The wait is the whole point: sweeping the databases while a turn is still
   * writing is the race this class exists to close. `graceMs` bounds it, because
   * a run stuck on a provider socket with no timeout can hold it for minutes and
   * a delete that hangs forever is worse than one that admits a run did not stop.
   * Unsettled runs are reported rather than hidden - the caller can then say the
   * conversation may come back, instead of letting the ghost row look like a new
   * bug.
   */
  async abortThread(threadId: string, graceMs = 10_000): Promise<{ aborted: number; unsettled: number }> {
    const runs = [...(this.byThread.get(threadId) ?? [])]
    if (runs.length === 0) return { aborted: 0, unsettled: 0 }

    for (const run of runs) run.controller.abort()

    const settled = await Promise.all(runs.map((run) => withinGrace(run.settled, graceMs)))

    return { aborted: runs.length, unsettled: settled.filter((done) => !done).length }
  }
}

/** One registered run. Created by `LiveRuns.begin`, ended by its owner. */
export class LiveRun {
  readonly startedAt = new Date().toISOString()
  readonly settled: Promise<void>
  private settle!: () => void
  private ended = false

  constructor(
    readonly threadId: string,
    readonly controller: AbortController,
    private readonly onEnd: (run: LiveRun) => void,
  ) {
    this.settled = new Promise<void>((resolve) => {
      this.settle = resolve
    })
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    this.onEnd(this)
    this.settle()
  }
}

/** True if the run ended first, false if the grace ran out. */
async function withinGrace(settled: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })

  try {
    return await Promise.race([settled.then(() => true), timeout])
  } finally {
    clearTimeout(timer)
  }
}
