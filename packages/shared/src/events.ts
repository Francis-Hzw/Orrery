import { z } from "zod"

/**
 * AG-UI gives every agent one interleaved text stream. MoA runs several models
 * in parallel, so per-branch progress has to travel as CUSTOM events instead —
 * otherwise the UI cannot tell which model produced which tokens.
 *
 * Both sides depend on these exact strings; renaming one without the other
 * fails silently (unknown CUSTOM names are skipped by design), so they live here.
 */
export const CUSTOM_EVENTS = {
  moaBranchStarted: "orrery.moa.branch.started",
  moaBranchDelta: "orrery.moa.branch.delta",
  moaBranchFinished: "orrery.moa.branch.finished",
  moaAggregateStarted: "orrery.moa.aggregate.started",
  contextOffloaded: "orrery.context.offloaded",
} as const

export const moaRoleSchema = z.enum(["reference", "aggregator", "distiller"])
export type MoaRole = z.infer<typeof moaRoleSchema>

export const moaBranchStartedSchema = z.object({
  runId: z.string(),
  branchId: z.string(),
  role: moaRoleSchema,
  /** Provider profile id, not a raw model string, so the UI can show the user's own label. */
  profileId: z.string(),
  /** Parallel branch index, stable for the whole run. */
  index: z.number().int().nonnegative(),
})
export type MoaBranchStarted = z.infer<typeof moaBranchStartedSchema>

export const moaBranchDeltaSchema = z.object({
  runId: z.string(),
  branchId: z.string(),
  delta: z.string(),
})
export type MoaBranchDelta = z.infer<typeof moaBranchDeltaSchema>

export const moaBranchFinishedSchema = z.object({
  runId: z.string(),
  branchId: z.string(),
  /** A branch can fail without failing the run; the aggregator sees fewer inputs. */
  ok: z.boolean(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
})
export type MoaBranchFinished = z.infer<typeof moaBranchFinishedSchema>

export const contextOffloadedSchema = z.object({
  threadId: z.string(),
  /** How much history the distiller folded away before the next model call. */
  messagesCompacted: z.number().int().nonnegative(),
  tokensSaved: z.number().int().nonnegative(),
  namespace: z.array(z.string()),
})
export type ContextOffloaded = z.infer<typeof contextOffloadedSchema>
