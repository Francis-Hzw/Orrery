import { z } from "zod"
import { MAX_FINDINGS_PER_ROUND, findingSchema, type CheckedFinding, type Finding } from "@orrery/shared"
import { checkFindings } from "../team/review"
import type { ToolContext, ToolDefinition } from "./registry"

/**
 * How a reviewer hands its findings back: one tool call whose arguments *are* the
 * contract, so a finding without a file, a line, and the text it quotes cannot be
 * submitted at all.
 *
 * The alternative - asking the model to print a block and parsing it - was considered and
 * rejected: a malformed review would then be indistinguishable from a review that found
 * nothing, which is the silent-no-op class this project keeps getting bitten by. Here the
 * failure is a tool error the reviewer sees and can fix inside its own hop.
 */

/** One round's report: what may reach the lead, and how much the filter ate. */
export interface FindingsRound {
  verified: CheckedFinding[]
  dropped: number
  overflow: number
}

const EMPTY_ROUND: FindingsRound = { verified: [], dropped: 0, overflow: 0 }

/**
 * What the reviewer reported for one conversation, after the harness checked it.
 *
 * A ledger rather than a tool return value because the two consumers are different
 * processes in time: the reviewer reads the *verdict* now (so it can correct a misquote),
 * while the delivery gate reads the *verified list* once, when the lead's turn ends. Same
 * reasoning as `CoverageLedger`: one object, written by the party that knows the answer,
 * read by the party that has to act on it - and never re-derived from the transcript.
 *
 * `dropped` and `overflow` travel with the list because the gate has to report how much it
 * filtered without keeping the filtered content anywhere it could be quoted from: a count
 * is reportable, an unverified claim is not.
 */
export class FindingsLedger {
  private readonly rounds = new Map<string, FindingsRound>()

  /**
   * Which files this conversation has changed, per conversation.
   *
   * Tracked by the write tools rather than read out of the lead's transcript, because an
   * expert's writes are not in that transcript at all - they live in the expert's own
   * thread - and a delivery gate that only sees the lead's edits would let the team's
   * edits through unreviewed, which is precisely the code a reviewer exists to look at.
   */
  private readonly artifacts = new Map<string, string[]>()

  noteWrite(conversationId: string, resolvedPath: string): void {
    if (conversationId.length === 0) return
    const known = this.artifacts.get(conversationId) ?? []
    if (!known.includes(resolvedPath)) this.artifacts.set(conversationId, [...known, resolvedPath])
  }

  /** Read-only view of what is waiting to be reviewed, for the routing decision. */
  pendingArtifacts(conversationId: string): string[] {
    return this.artifacts.get(conversationId) ?? []
  }

  /** The round's artifacts, consumed: the next round reviews what changed after this. */
  takeArtifacts(conversationId: string): string[] {
    const found = this.artifacts.get(conversationId) ?? []
    this.artifacts.delete(conversationId)

    return found
  }

  /**
   * Findings delivered to the lead that nobody has re-checked yet.
   *
   * Kept in the ledger rather than in graph state so the gate's "is there anything open"
   * question and the re-check's "what do I look at again" question read the same object -
   * and so the supervisor does not have to know what a finding is. It survives the review
   * round and is consumed by the re-check, which is what makes "the author had its turn"
   * mean something: an open list that never emptied would keep the gate from delivering.
   */
  private readonly open = new Map<string, CheckedFinding[]>()

  publishOpen(conversationId: string, findings: readonly CheckedFinding[]): void {
    if (conversationId.length === 0) return
    this.open.set(conversationId, [...findings])
  }

  peekOpen(conversationId: string): CheckedFinding[] {
    return this.open.get(conversationId) ?? []
  }

  takeOpen(conversationId: string): CheckedFinding[] {
    const found = this.open.get(conversationId) ?? []
    this.open.delete(conversationId)

    return found
  }

  /**
   * Addresses the gate delivered and the author has not adjudicated yet.
   *
   * Addressed as `resolved-path:line`, and only ever populated by the gate with findings
   * it actually checked. That is what makes an author's verdict mean something: a verdict
   * about a line nobody flagged is not a review, it is the author picking an easier
   * question, so `claim` refuses it instead of counting it.
   */
  private readonly owed = new Map<string, Set<string>>()
  private readonly verdicts = new Map<string, Map<string, "adopt" | "reject">>()

  markDelivered(conversationId: string, addresses: readonly string[]): void {
    if (conversationId.length === 0) return
    this.owed.set(conversationId, new Set(addresses))
  }

  owedAddresses(conversationId: string): string[] {
    return [...(this.owed.get(conversationId) ?? [])]
  }

  /**
   * Record the author's verdicts against the open list.
   *
   * Returns what did not match instead of failing: the author is a model, and a model that
   * mistypes a path should get told which one it missed rather than have its whole answer
   * dropped. Matched addresses leave the open list and cannot be answered twice.
   */
  claim(
    conversationId: string,
    verdicts: ReadonlyArray<{ address: string; verdict: "adopt" | "reject" }>,
  ): { matched: number; unmatched: string[] } {
    const open = this.owed.get(conversationId)
    const recorded = this.verdicts.get(conversationId) ?? new Map<string, "adopt" | "reject">()
    let matched = 0
    const unmatched: string[] = []

    for (const entry of verdicts) {
      if (open === undefined || !open.has(entry.address)) {
        unmatched.push(entry.address)
        continue
      }
      open.delete(entry.address)
      recorded.set(entry.address, entry.verdict)
      matched += 1
    }

    this.verdicts.set(conversationId, recorded)

    return { matched, unmatched }
  }

  verdictTally(conversationId: string): { adopted: number; rejected: number } {
    const recorded = [...(this.verdicts.get(conversationId)?.values() ?? [])]

    return {
      adopted: recorded.filter((verdict) => verdict === "adopt").length,
      rejected: recorded.filter((verdict) => verdict === "reject").length,
    }
  }

  /** The author's answers, by finding address - what the re-check reads to tally. */
  verdictMap(conversationId: string): ReadonlyMap<string, "adopt" | "reject"> {
    return this.verdicts.get(conversationId) ?? new Map<string, "adopt" | "reject">()
  }

  publish(conversationId: string, round: FindingsRound): void {
    if (conversationId.length === 0) return
    this.rounds.set(conversationId, { ...round, verified: [...round.verified] })
  }

  peek(conversationId: string): FindingsRound {
    return this.rounds.get(conversationId) ?? EMPTY_ROUND
  }

  /**
   * Read the round's findings and close it.
   *
   * Delivery must consume them: a gate that re-reads the same list every turn would
   * restart the review loop forever, and S5's termination test is about *new* verified
   * findings, which needs a ledger that empties when consulted.
   */
  take(conversationId: string): FindingsRound {
    const found = this.rounds.get(conversationId) ?? EMPTY_ROUND
    this.rounds.delete(conversationId)

    return found
  }
}

const scopeOf = (ctx: ToolContext): { conversationId: string; cwd: string; roots: string[] } => ({
  conversationId: ctx.conversationId ?? ctx.threadId ?? "",
  cwd: ctx.cwd,
  roots: ctx.policy.workspaceRoots,
})

export function createReportFindingsTool(ledger: FindingsLedger): ToolDefinition {
  return {
    name: "report_findings",
    description:
      "Report review findings about the files that were just changed. Every finding names one file, one line, and the exact text on that line - the harness re-reads the line and drops anything it cannot confirm, so quote what you actually saw instead of what you remember. Call it once with all of them.",
    parameters: z.object({
      findings: z.array(findingSchema).max(MAX_FINDINGS_PER_ROUND),
    }),
    // `read`: reporting an opinion must never be an action that needs a person's
    // permission, or the delivery gate would pause on the reviewer's own sentence.
    risk: { name: "report_findings", floor: "read" },

    async execute(args, ctx) {
      const findings = (args.findings ?? []) as Finding[]
      const scope = scopeOf(ctx)
      const { verified, dropped, overflow } = checkFindings(findings, { cwd: scope.cwd, workspaceRoots: scope.roots })

      // The counts travel to the gate, the content does not: `dropped` is an array here so
      // the reviewer can be told which of *its own* items failed and why, while the lead
      // must only ever see the number.
      ledger.publish(scope.conversationId, { verified, dropped: dropped.length, overflow })

      // The verdict comes back to the reviewer, item by item: a model that is told *why* a
      // quote failed can re-read and correct within this hop, and one that is silently
      // filtered teaches nobody anything. This is the only place a dropped finding is
      // visible to a model - the lead never sees it.
      const verdicts = [...verified, ...dropped].map((entry) => ({
        line: entry.finding.line,
        file: entry.finding.file,
        verified: entry.verified,
        reason: entry.reason,
      }))

      return {
        reported: findings.length,
        verified: verified.length,
        dropped: dropped.length,
        // Not a silent half-state: an unattributed call would otherwise tell the reviewer
        // its findings were filed for the gate, and the gate would never see them. Not
        // reachable through the harness today (the adapter always carries a thread id), so
        // this is the defensive case stated rather than assumed away.
        ...(scope.conversationId.length === 0 ? { filed: false, warning: "这次调用没有带上会话编号，findings 没有被记入任何交付闸门" } : {}),
        ...(overflow > 0 ? { overflow } : {}),
        verdicts,
        hint:
          dropped.length > 0
            ? "未通过核验的发现不会交给 lead。用 read_file 重看那些行，引用原文重新提交一次。"
            : "已核验的发现会随交付闸门交给 lead。",
      }
    },
  }
}
