import { z } from "zod"

/**
 * A review round's currency: what a reviewer is allowed to hand back, and what the
 * harness is willing to call *verified*.
 *
 * S5's whole premise - from §8.3 - is that a reviewer that merely reads the draft answer
 * makes things worse: Reflexion's gains vanish without test evidence (60%→52%), and
 * CriticGPT fabricates defects in code it was not shown. So a finding is not an opinion
 * here, it is a claim about a specific line, and the harness checks that claim against
 * the filesystem before the lead ever sees it. Two consequences worth stating plainly:
 *
 * 1. **`evidence` is required.** Without the verbatim text, "verified" would only mean
 *    "this line number is inside the file", which a fabricated finding passes. Quoting
 *    the line is the cheapest thing that distinguishes a reviewer that read the artifact
 *    from one that is pattern-matching on a summary.
 * 2. **An unverified finding is dropped, not delivered with a warning.** A finding the
 *    harness could not check is exactly the fabricated kind the literature describes, and
 *    handing it over with a caveat is how it ends up motivating an edit anyway. The count
 *    of dropped findings is reported, so the drop is visible rather than silent.
 *
 * What this deliberately does *not* decide: whether the finding is *correct* as a
 * judgement. `claim` is the reviewer's argument, and the lead is the one who has to agree
 * with it before touching anything - which is the part S5 cannot make mechanical.
 */

export const FINDING_SEVERITIES = ["blocker", "warn", "nit"] as const

export const findingSchema = z.object({
  /** Path as the reviewer read it; the harness canonicalises it the way the gates do. */
  file: z.string().min(1).max(500),
  line: z.number().int().min(1),
  /** The claim about that line, in the reviewer's words. */
  claim: z.string().min(1).max(400),
  /** The text the reviewer says is on that line. Checked before anyone acts on the claim. */
  evidence: z.string().min(1).max(200),
  severity: z.enum(FINDING_SEVERITIES),
})

export type Finding = z.infer<typeof findingSchema>

/** One finding, and the harness's own answer about whether it could be checked. */
export interface CheckedFinding {
  finding: Finding
  verified: boolean
  /** Why not, or what was matched. Shown to the lead and on the card. */
  reason: string
}

export const checkedFindingSchema = z.object({
  finding: findingSchema,
  verified: z.boolean(),
  reason: z.string(),
})

/**
 * A round's ceiling on findings. A reviewer that returns sixty items is not reviewing, it
 * is generating a bill - and the stall counter S5 needs only works if a round is bounded.
 */
export const MAX_FINDINGS_PER_ROUND = 20
