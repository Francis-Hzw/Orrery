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
   * purpose and labelled as such: the per-message view is not something any provider
   * hands a count for, and a number presented as exact would be read as one.
   *
   * The distiller's own calls below are the exception - those figures come from the
   * provider's reply - so `tokensSaved` must never be added to or subtracted from them
   * as if the two were in the same currency.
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
  /**
   * What the distiller's model calls cost, as the provider reported them.
   *
   * These are the only token figures in this shape that are **measured rather than
   * estimated**, because they come from `usage_metadata` on the reply the harness
   * itself received. Distillation is what turns `tokensSaved` from a net figure into a
   * trade: one entry moved out is one entry summarised, and until this was counted the
   * saving was quotable while its cost was not (§9.5's live three-arm run found B
   * spending calls that appeared in no number at all).
   */
  distillCalls: number
  distillInputTokens: number
  distillOutputTokens: number
  /**
   * Calls whose provider reported no usage. Kept apart from zero rather than added in:
   * a stack that reports `distillInputTokens: 0` for a run of calls it cannot price
   * would be handing an estimate the shape of a measurement, which is the exact
   * confusion the rest of this file exists to avoid.
   */
  distillUnreported: number
  /**
   * Entries left mechanical because the conversation had spent its distillation budget
   * when their turn came. This is the honest half of a cap: without it, "the index
   * stopped improving" and "the budget ran out" look identical, and an operator tuning
   * `ORRERY_DISTILL_MAX_ENTRIES` could not tell a working limit from a broken run.
   */
  distillSkipped: number
  /**
   * The same bill, split by the view that ordered it - lead first, then each expert by
   * id. Empty array for a conversation that never distilled, not `undefined`: the panel
   * renders the length, and an absent field is a shape the wire contract cannot promise.
   */
  distillBy: ContextSpendByProducer[]
  /** Latest attempted prompt per agent. Character estimates, including system/tool overhead. */
  latestViews?: ContextViewUsage[]
  distillPending?: number
  distillFailed?: number
  /** Unreported/pending/failed input estimates, excluded from provider token totals. */
  distillEstimatedInputTokens?: number
  distillQueue?: { queued: number; active: number }
  recentViews?: ContextViewUsage[]
}

export interface ContextViewUsage {
  producer: string
  beforeTokens: number
  afterTokens: number
  reductionTokens: number
  contextWindowTokens: number
  responseReserveTokens: number
  inputBudgetTokens: number
  overBudget: boolean
  updatedAt: string
  modelKey?: string
  estimateScale?: number
  rawAfterTokens?: number
  messageCount?: number
  tailHash?: string
  durationMs?: number
  reasons?: string[]
  items?: { tool: string; action: string; count: number }[]
}

export interface ContextStatsResponse {
  stats: ContextStats
  /** Provider-reported model usage from this conversation's durable checkpoints. */
  modelUsage: ContextModelUsage | null
}

/** Usage found on assistant messages in the newest checkpoint for each agent thread. */
export interface ContextModelUsage {
  /** Assistant model replies found in the saved conversation state. */
  calls: number
  /** Sum of provider-reported input tokens; unreported calls are excluded. */
  inputTokens: number
  /** Sum of provider-reported output tokens; unreported calls are excluded. */
  outputTokens: number
  /** Replies whose provider did not include usable token counts. */
  unreported: number
  byProducer: ContextModelUsageByProducer[]
}

export interface ContextModelUsageByProducer {
  /** lead, or an expert id. */
  producer: string
  calls: number
  inputTokens: number
  outputTokens: number
  unreported: number
}

/**
 * Whose view spent the distiller's money.
 *
 * The totals above cannot answer the only question the bill is for. Both views write into
 * one conversation-keyed store, so `distillInputTokens` is a mixture - and the knob that
 * would be turned is per agent (`ORRERY_AGENT_OFFLOAD` moves the expert's view alone). A
 * cost that cannot be attributed to the thing that caused it is a cost nobody can stop.
 */
export interface ContextSpendByProducer {
  /** `lead`, or an expert id. */
  producer: string
  calls: number
  /** Summed over the calls the provider priced. */
  inputTokens: number
  outputTokens: number
  /** Calls it did not price. Kept out of the sum rather than counted as free. */
  unreported: number
}
