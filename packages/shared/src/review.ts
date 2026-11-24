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

/** What the author can say about a finding: it acted, or it refused, with a reason. */
export const FINDING_VERDICTS = ["adopt", "reject"] as const

/**
 * One author verdict.
 *
 * `file` and `line` are the finding's address, and they have to match something the gate
 * actually delivered - a verdict against a line nobody flagged is the author answering a
 * question that was not asked, so it is recorded as unmatched rather than counting.
 */
export const findingVerdictSchema = z.object({
  file: z.string().min(1).max(500),
  line: z.number().int().min(1),
  verdict: z.enum(FINDING_VERDICTS),
  /** Why. Required even for `adopt`, because "I agree" without a cause is not review. */
  reason: z.string().min(1).max(300),
})

export type FindingVerdict = z.infer<typeof findingVerdictSchema>

/** How many times the gate may ask for the owed verdicts before it ships anyway. */
export const VERDICT_PROMPT_LIMIT = 1

/**
 * A round's ceiling on findings. A reviewer that returns sixty items is not reviewing, it
 * is generating a bill - and the stall counter S5 needs only works if a round is bounded.
 */
export const MAX_FINDINGS_PER_ROUND = 20

/**
 * The activity channel for the post-author re-check: what the machine can still see after
 * the author had its turn.
 *
 * One row per conversation, folded by `round`, because the interesting number is the
 * change between rounds and two rows drifting apart would read as two different reviews.
 *
 * It exists as data rather than as a sentence in the answer because the claim is about
 * files, not about anybody's opinion: "the author says it addressed it" is worth nothing on
 * its own, and the ledger can simply look again.
 */
export const REVIEW_ACTIVITY = "orrery.agent.review"

/**
 * The key a re-check leaves its report under, on the `SystemMessage` it also writes.
 *
 * That message is already the durable half - the transcript the probe reads - and the row
 * is the same numbers in the same object. Carrying the record on the message means
 * reopening a conversation restores the row a user watched rather than rebuilding it from
 * prose, and prose is precisely what no renderer can turn back into counts.
 */
export const REVIEW_RECORD_KWARG = "orreryReview"

/** The three honest outcomes of re-reading a line a reviewer pointed at. */
export const REVIEW_BUCKETS = ["still", "changed", "unreadable"] as const

export const reviewFindingSchema = z.object({
  /** Path as the reviewer named it, resolved the way the gates resolve it. */
  file: z.string().min(1).max(500),
  line: z.number().int().min(1),
  severity: z.enum(FINDING_SEVERITIES),
  /** Short for a row, not a report: the claim itself stays in the delivered findings. */
  detail: z.string().min(1).max(160),
  /**
   * Whether the author adjudicated this one. Shown per row rather than only as a count:
   * a still-visible line that was explicitly rejected is a decision, and a still-visible
   * line nobody answered is the thing the reader should push on.
   */
  answered: z.boolean(),
  /**
   * `still` - the quoted text is still exactly there, so the machine still sees the
   * problem. `changed` - the line no longer matches the quote, which is *not* the same as
   * fixed: it means this check can no longer tell. `unreadable` - the file is gone, is not
   * text, or moved outside the workspace.
   */
  bucket: z.enum(REVIEW_BUCKETS),
})

export const reviewActivityContentSchema = z
  .object({
    round: z.number().int().min(1),
    /** Findings delivered to the lead before the author's turn. */
    checked: z.number().int().nonnegative(),
    still: z.number().int().nonnegative(),
    changed: z.number().int().nonnegative(),
    unreadable: z.number().int().nonnegative(),
    /**
     * What the author said about *the findings on this list*.
     *
     * Row-scoped on purpose: the renderer prints these four numbers above the rows, so an
     * author's answer to a finding from an earlier round would make "采纳 2" sit above a
     * one-item list - a count the reader cannot attest to from what is shown. Those
     * off-list answers are not thrown away, they go in `offList`.
     *
     * `unanswered` is the number that makes `severity` mean something: a `blocker` nobody
     * adjudicated is reported as such, and it is the only kind of finding allowed to buy
     * one more author turn. It is never a reason to withhold the answer - the run ships
     * with the count visible, because "no delivery until you explain yourself" trades a
     * soft review for no answer at all, which is the worse of the two.
     */
    adopted: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
    unanswered: z.number().int().nonnegative(),
    /**
     * Verdicts the author recorded that address no finding on this list - usually because
     * the line moved or the item was resolved in an earlier round. Kept because "the
     * author answered 4 things, 1 of which I can no longer show you" is honest, while
     * counting the 4 under a list of 1 is not.
     */
    offList: z.number().int().nonnegative(),
    /** `blocker` findings still without a verdict, after the prompt budget. */
    unansweredBlockers: z.number().int().nonnegative(),
    /** Capped at `MAX_FINDINGS_PER_ROUND`, newest first, for the row to show. */
    findings: z.array(reviewFindingSchema).max(MAX_FINDINGS_PER_ROUND),
  })
  // The counts and the rows have to agree, or the renderer is being handed a row about
  // findings it cannot show. `recheckFindings` builds both from the same list, so this
  // only ever fires on a payload that drifted - which is the case worth refusing.
  //
  // This clause is where that drift once lived: `adopted`/`rejected` used to be tallied
  // over the *whole* verdict map while `unanswered` counted this round's rows, so a second
  // round after the author had answered an earlier item added up to 2 + 0 over a list of 1
  // and the re-check row vanished from the window with no error anywhere (the durable
  // message was still there, which is how it was traced). Fixture-shaped data passed this
  // check; the producer's own output did not.
  .refine(
    (value) =>
      value.findings.length === Math.min(value.checked, MAX_FINDINGS_PER_ROUND) &&
      value.still + value.changed + value.unreadable === value.findings.length &&
      value.adopted + value.rejected + value.unanswered === value.findings.length &&
      value.unansweredBlockers <= value.unanswered,
    { message: "counts do not match the findings list" },
  )

export type ReviewFinding = z.infer<typeof reviewFindingSchema>
export type ReviewActivityContent = z.infer<typeof reviewActivityContentSchema>
