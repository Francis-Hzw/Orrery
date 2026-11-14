import { z } from "zod"

/**
 * The MoA per-branch progress contract.
 *
 * Both sides depend on this exact string and shape, so it lives here: a rename
 * on one side would otherwise fail silently, because an activity type with no
 * registered renderer simply renders nothing and looks like a feature that was
 * never triggered.
 *
 * Activity rather than a custom event or a subagent event, and that choice was
 * made by measuring the installed stack: `@copilotkit/react-core@1.87` contains
 * no reference to `CUSTOM` or to `SUBAGENT_STARTED`/`subagentRunId` at all, so
 * neither reaches the webview. Activity messages do - and they are the only
 * side channel the rendered chat can subscribe to.
 */
export const MOA_BRANCH_ACTIVITY = "orrery.moa.branch"

export const moaBranchContentSchema = z.object({
  /** Unique within the run, and used directly as the activity message id. */
  branchId: z.string(),
  /** Which model answers under this role, shown as the operator configured it. */
  profileId: z.string(),
  role: z.enum(["reference", "aggregator"]),
  /** Parallel branch position, stable for the whole consultation. */
  index: z.number().int().nonnegative(),
  status: z.enum(["running", "done", "failed"]),
  /**
   * Characters produced so far. Measured from the stream rather than estimated,
   * because a progress indicator that invents its own numbers is how a harness
   * teaches the user to distrust it.
   */
  chars: z.number().int().nonnegative(),
  /** Elapsed time, once the branch is finished. */
  ms: z.number().int().nonnegative().optional(),
  /** Present when status is failed: one branch can fail without the panel. */
  error: z.string().optional(),
})

export type MoaBranchContent = z.infer<typeof moaBranchContentSchema>
