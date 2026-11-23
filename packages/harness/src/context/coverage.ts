/**
 * What the model was actually shown about one file, as of the last prompt built
 * for it.
 *
 * There is one authority on this question and it is the view function: it knows
 * which observations stayed verbatim and which were replaced by a handle. A
 * guard that re-derived the answer from the message list would disagree with the
 * prompt about what the agent can see, and a disagreement there cuts both ways -
 * it either refuses a write the agent could legitimately make, or it allows a
 * whole-file overwrite built from a quarter of a file. So the view publishes and
 * the write tool reads, from the same computation.
 */
export interface FileCoverage {
  /**
   * Some observation of this file, still in front of the model, handed it every
   * line. Decided by the read result itself rather than by what was asked for:
   * `limit: 4000` on a 9000 line file is not a whole file.
   */
  whole: boolean
  /** The live windows, like `1-200`, newest first - what a refusal can name. */
  windows: string[]
  /**
   * What the model was shown, hashed - only when `whole` is true.
   *
   * This is `contentHash` of the *file text in the window*, not the observation's
   * own hash: an observation hashes the tool's JSON body (`{path, content, fromLine,
   * …}`), so comparing that to a fresh read of the file never matches, and a write
   * guard built on it would refuse every write forever. Partial windows get no hash,
   * because a slice is not a claim about the file.
   */
  seenHash?: string
}

/**
 * The subject a file observation is keyed by. Shared because the view and the
 * guard have to mean the same string by the same construction; two places
 * formatting `file:` + a path is how they start to disagree.
 */
export function fileSubject(resolved: string): string {
  return `file:${resolved}`
}

export class CoverageLedger {
  private readonly latest = new Map<string, Map<string, FileCoverage>>()

  publish(threadId: string, coverage: Map<string, FileCoverage>): void {
    // A render with no thread cannot be attributed to a conversation, and
    // guessing would let one thread's views justify another's overwrite.
    if (threadId.length === 0) return
    this.latest.set(threadId, coverage)
  }

  /**
   * Undefined means this process has not built a prompt for that thread yet.
   *
   * That is a different answer from "it saw part of the file", and the guard
   * treats it as one: after a restart the ledger starts empty, and refusing every
   * write until the agent re-reads everything would be a worse failure than the
   * overwrite it is trying to prevent.
   */
  peek(threadId: string | undefined, subject: string): FileCoverage | undefined {
    if (threadId === undefined) return undefined
    return this.latest.get(threadId)?.get(subject)
  }
}
