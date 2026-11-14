/**
 * "The next message on this thread continues from that checkpoint."
 *
 * Deliberately in memory and deliberately consumed on use. A resume point that
 * survived a restart, or that stayed armed after one run, would mean the thread
 * quietly kept replaying from an old step while the sidebar looked like it was
 * at the present - the kind of state that is very hard to notice and very easy
 * to mistake for the agent forgetting.
 *
 * It is also not a database write: forking is done by starting a new run with a
 * past `checkpoint_id`, and LangGraph records the result as a child of that
 * checkpoint. The abandoned steps stay in the file, which is what makes the
 * operation reversible by the same UI that performed it.
 */
export class ResumePoints {
  private readonly pending = new Map<string, string>()

  /** Armed for the next run. `null` disarms, so the UI can undo a mis-click. */
  set(threadId: string, checkpointId: string | null): void {
    if (checkpointId === null) {
      this.pending.delete(threadId)
      return
    }

    this.pending.set(threadId, checkpointId)
  }

  peek(threadId: string): string | undefined {
    return this.pending.get(threadId)
  }

  /** Reads and clears in one step, so two concurrent runs cannot both claim it. */
  take(threadId: string): string | undefined {
    const checkpointId = this.pending.get(threadId)
    if (checkpointId === undefined) return undefined
    this.pending.delete(threadId)
    return checkpointId
  }
}
