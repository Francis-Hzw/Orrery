/**
 * What the external context manager did for one conversation.
 *
 * Shared because both ends speak it: the harness counts these in its own
 * database and the panel renders them. Declaring the shape twice is how a
 * packaged build ends up showing `undefined` for a renamed field.
 *
 * Every number here is a claim about tokens spent or not spent, so the fields
 * name which side of the trade they are on rather than grouping them into one
 * "saved" figure - a manager that only reports savings cannot be told apart
 * from one that fetches the same content back twice.
 */
export interface ContextStats {
  threadId: string
  /** Bodies moved out of the model's window. */
  offloaded: number
  /**
   * What those bodies were holding, from a character heuristic. Estimated on
   * purpose and labelled as such: nothing in this stack hands back a real token
   * count per message, and a number presented as exact would be read as one.
   */
  tokensSaved: number
  /** Repeat reads of bytes the agent had already been shown. */
  duplicateObservations: number
  /** Handles reopened - the cost side of offloading, not a saving. */
  dereferences: number
  /** Writes attempted with no live view of the file. Should stay at zero. */
  blindWrites: number
  /** Entries currently in the index. */
  stored: number
  /**
   * Entries whose summary is a model's judgement rather than a byte count.
   * Also the cost side of the distiller - one model call each - and counted from
   * the row's own column, because the row is what asserts its provenance.
   */
  distilled: number
}

export interface ContextStatsResponse {
  stats: ContextStats
}
