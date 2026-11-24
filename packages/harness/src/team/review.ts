import fs from "node:fs"
import { checkContainment } from "../permissions/paths"
import type { CheckedFinding, Finding, ReviewActivityContent, ReviewFinding } from "@orrery/shared"
import { MAX_FINDINGS_PER_ROUND } from "@orrery/shared"

/**
 * The mechanical half of the delivery gate: which of a reviewer's findings the harness can
 * confirm were read, and which it therefore refuses to put in front of the lead.
 *
 * This is deliberately *not* a judgement about whether the finding is right. It answers
 * one question - "is the file, at that line, the text this reviewer quotes?" - because
 * that is the only part of a review that can be checked without a model, and because the
 * failure mode S5 exists to avoid (CriticGPT-style invented defects, Reflexion-without-
 * evidence) shows up precisely as plausible claims about lines that do not say that.
 *
 * Everything that is not a confirmation is dropped rather than delivered with a caveat: a
 * finding nobody could check is indistinguishable from an invented one, and "unverified"
 * written next to it does not stop it motivating an edit. The drop is still visible, as a
 * count and a reason per item, because a silent filter is the thing this project keeps
 * getting bitten by.
 */

export interface FindingCheckOptions {
  cwd: string
  workspaceRoots: string[]
}

/** The text of one line as it sits on disk, or null when there is no such line to read. */
function readLine(resolved: string, line: number): { text: string; totalLines: number } | { error: string } {
  let text: string
  try {
    text = fs.readFileSync(resolved, "utf8")
  } catch (error) {
    return { error: (error as NodeJS.ErrnoException).code === "ENOENT" ? "文件不存在" : `读不出来：${String(error).slice(0, 60)}` }
  }

  // A binary file has no lines to quote, and a reviewer that "read" one was shown
  // something else - the same rule `read_file` applies before it hands bytes to a model.
  if (text.includes("\0")) return { error: "这不是文本文件，没有可核对的行" }

  const lines = text.split("\n")

  return { text: lines[line - 1] ?? "", totalLines: lines.length }
}

/**
 * Comparison normalises line endings and surrounding whitespace, nothing else.
 *
 * Files here are checked out with CRLF (see `fs.ts`'s `matchFileEndings`), and a model
 * quoting a line trims it, so requiring byte equality would drop honest findings.
 * Internal spacing is *not* touched: "collapse all whitespace" is how a mismatched quote
 * starts passing, and a quote that passes for the wrong reason is worse than a drop.
 */
function sameLine(actual: string, evidence: string): boolean {
  return actual.replace(/\r$/, "").trim() === evidence.trim()
}

export function checkFinding(finding: Finding, options: FindingCheckOptions): CheckedFinding {
  const containment = checkContainment(finding.file, options.workspaceRoots, options.cwd)

  if (!containment.inside) {
    return { finding, verified: false, reason: `解析后在工作区之外（${containment.resolved}），不采信` }
  }

  const read = readLine(containment.resolved, finding.line)
  if ("error" in read) return { finding, verified: false, reason: read.error }

  if (finding.line > read.totalLines) {
    return { finding, verified: false, reason: `文件只有 ${read.totalLines} 行，没有第 ${finding.line} 行` }
  }

  if (!sameLine(read.text, finding.evidence)) {
    const shown = read.text.replace(/\r$/, "").trim().slice(0, 80)

    return {
      finding,
      verified: false,
      // What is actually there, so a human can tell "the reviewer misquoted" apart from
      // "the reviewer is right and the check is wrong".
      reason: `第 ${finding.line} 行不是它引用的内容（实际是：${shown.length > 0 ? shown : "空行"}）`,
    }
  }

  return { finding, verified: true, reason: `第 ${finding.line} 行确实是它引用的内容` }
}

/**
 * The round's findings, as the lead is allowed to see them.
 *
 * Verified items only, in full; everything filtered appears as a count. A dropped finding
 * rendered as text would be the invented-defect case arriving with a label on it, and
 * labels do not stop a model from acting on the claim.
 */
export function renderFindingsForLead(verified: readonly CheckedFinding[], dropped: number, overflow: number): string {
  const lines = [
    "【交付闸门 · 评审者已核验的发现】",
    "这些是评审者指出、且 harness 逐条回读原文确认过的行。逐条自己核对后再决定改不改：",
    "不认同的，写明理由丢弃；不要照单全改，也不要改你没读过的行。",
  ]

  for (const entry of verified) {
    const f = entry.finding
    lines.push(`- ${f.file}:${f.line}（${f.severity}｜${entry.reason}）：${f.claim}`)
    lines.push(`  该行原文：${f.evidence}`)
  }

  if (verified.length === 0) lines.push("（这一轮没有新的可核验发现）")
  if (dropped > 0) lines.push(`（另有 ${dropped} 条未通过核验，已丢弃，不呈现）`)
  if (overflow > 0) lines.push(`（本轮发现超出上限，另有 ${overflow} 条未处理）`)

  return lines.join("\n")
}

/**
 * The key that decides whether a finding is *new*.
 *
 * File, line and claim: not the evidence, because a reviewer that re-quotes the same
 * problem with different whitespace should not buy the team another round, and not the
 * severity, because that is the reviewer's tone rather than its observation.
 */
export function findingKey(finding: Finding): string {
  // Unit separator, not a space: two findings whose file/claim differ only by spacing
  // must not collapse into one key and thereby count as already delivered.
  return [finding.file, finding.line, finding.claim.trim()].join("\u001F")
}

/**
 * Look again, after the author has had its turn, and report what is still visible.
 *
 * This is the part of "did the review lead to a change" that can be measured instead of
 * asked. It deliberately does not produce a verdict about whether the *problem* was fixed:
 * the only thing a re-read line proves is whether the quoted text is still there. Hence
 * three buckets, and the middle one is named for what it actually means - the line moved,
 * so this check can no longer see the problem - rather than for "resolved", which is the
 * claim nobody is entitled to make from a diff.
 */
export function recheckFindings(
  delivered: readonly CheckedFinding[],
  options: FindingCheckOptions,
  verdicts: ReadonlyMap<string, "adopt" | "reject"> = new Map(),
): ReviewActivityContent {
  // Index-aligned with `rows` below, so the verdict tallies are read off the same
  // addresses the rows were judged against rather than re-derived a second time.
  const verdictOfRow: Array<"adopt" | "reject" | undefined> = []
  const rows: ReviewFinding[] = delivered.slice(0, MAX_FINDINGS_PER_ROUND).map((entry) => {
    const finding = entry.finding
    const containment = checkContainment(finding.file, options.workspaceRoots, options.cwd)
    const address = `${containment.resolved}:${finding.line}`
    // The verdict question is asked of the *address*, because that is what both sides can
    // name: the reviewer wrote a file and a line, the author answers a file and a line.
    const verdict = containment.inside ? verdicts.get(address) : undefined
    const answered = verdict !== undefined
    verdictOfRow.push(verdict)

    if (!containment.inside) {
      return { file: finding.file, line: finding.line, severity: finding.severity, bucket: "unreadable", detail: "解析后已不在工作区内", answered }
    }

    const read = readLine(containment.resolved, finding.line)
    if ("error" in read) {
      return { file: finding.file, line: finding.line, severity: finding.severity, bucket: "unreadable", detail: read.error, answered }
    }

    if (finding.line > read.totalLines) {
      return {
        file: finding.file,
        line: finding.line,
        severity: finding.severity,
        bucket: "changed",
        detail: `行号已超出（现在 ${read.totalLines} 行）`,
        answered,
      }
    }

    if (sameLine(read.text, finding.evidence)) {
      return {
        file: finding.file,
        line: finding.line,
        severity: finding.severity,
        bucket: "still",
        // Quote it back: a row that says "still there" without the line asks the reader
        // to trust the check rather than look at it.
        detail: `引用仍在：${read.text.replace(/\r$/, "").trim().slice(0, 80)}`,
        answered,
      }
    }

    return {
      file: finding.file,
      line: finding.line,
      severity: finding.severity,
      bucket: "changed",
      detail: `该行已变为：${read.text.replace(/\r$/, "").trim().slice(0, 60) || "空行"}`,
      answered,
    }
  })

  const countOf = (bucket: ReviewFinding["bucket"]) => rows.filter((row) => row.bucket === bucket).length
  const unansweredRows = rows.filter((row) => !row.answered)
  /*
   * The verdict tallies are counted over *these rows*, not over the map: the map can hold
   * answers to findings from an earlier round, and a payload whose "采纳 2" sits above a
   * one-item list is refused by the activity schema - which is how the re-check row
   * disappeared from the packaged window while the durable message kept rendering. An
   * off-list answer is real, so it is reported as `offList` instead of inflating a tally
   * the reader cannot attest to from the rows shown.
   */
  const answeredCount = verdictOfRow.filter((verdict) => verdict !== undefined).length

  return {
    round: 1,
    checked: rows.length,
    still: countOf("still"),
    changed: countOf("changed"),
    unreadable: countOf("unreadable"),
    adopted: verdictOfRow.filter((verdict) => verdict === "adopt").length,
    rejected: verdictOfRow.filter((verdict) => verdict === "reject").length,
    unanswered: unansweredRows.length,
    offList: Math.max(0, verdicts.size - answeredCount),
    // The only number in this payload that drives behaviour: a `warn` nobody answered is
    // the author's choice, a `blocker` nobody answered is the review going unwitnessed.
    unansweredBlockers: unansweredRows.filter((row) => row.severity === "blocker").length,
    // Still-present first: it is the row a reader has to act on, and a list ordered by
    // file would bury it among the ones this check can say nothing about.
    findings: [...rows.filter((row) => row.bucket === "still"), ...rows.filter((row) => row.bucket !== "still")],
  }
}

/**
 * The same list the lead was given, described for it one more time after its own turn.
 *
 * Phrased so the model cannot read "changed" as "fixed": the sentence that goes into the
 * transcript is the difference between what was measured and what is merely no longer
 * visible to the measurement.
 */
export function renderRecheckReport(
  report: ReviewActivityContent,
  owed: readonly ReviewFinding[] = [],
  nagging = false,
): string {
  const lines = [
    "【交付闸门 · 复核】作者改动之后，harness 重新读了这些行。",
    `仍然成立 ${report.still} 条；引用行已改动（机器无法判断问题是否解决）${report.changed} 条；读不到 ${report.unreadable} 条。`,
    `作者表态：采纳 ${report.adopted} 条 · 驳回 ${report.rejected} 条 · 未表态 ${report.unanswered} 条。`,
  ]
  // Stated separately rather than folded into the tallies above: those three numbers are
  // this list, and a verdict aimed at a line that is no longer on it is true of the
  // conversation, not of what the reader is being shown.
  if (report.offList > 0) lines.push(`另有 ${report.offList} 条表态针对的是本轮清单之外的行。`)

  for (const row of report.findings.filter((entry) => entry.bucket === "still")) {
    lines.push(`- 仍然成立：${row.file}:${row.line}（${row.severity}）${row.detail}`)
  }

  // Only blockers are chased, and only once: a `nit` nobody answered is a choice the
  // author is allowed to make silently, while an unaddressed blocker shipped without a
  // word is the case where the review would have been theatre.
  if (owed.length > 0) {
    lines.push("", nagging
      ? "以下 blocker 你还没有表态。调用 respond_findings 逐条给出 采纳/驳回 + 理由；不表态也能交付，但会照原样记在交付里。"
      : "以下 blocker 至今没有表态，已照原样记入交付。")
    for (const row of owed) lines.push(`- 未表态：${row.file}:${row.line} ${row.detail}`)
  }

  return lines.join("\n")
}

/**
 * The address a finding is identified by, resolved the way the gates resolve a path.
 *
 * Both the gate (marking what it delivered) and the author (answering it) go through this
 * one function, so "the same finding" means the same resolved file and line rather than
 * whatever spelling each side happened to use - `src/a.ts` and the absolute path are one
 * address, and a path that escapes the workspace is refused here exactly as it is when a
 * write is judged.
 */
export function findingAddress(file: string, line: number, options: FindingCheckOptions): string {
  const resolved = checkContainment(file, options.workspaceRoots, options.cwd).resolved

  return `${resolved}:${line}`
}

/**
 * Split a round's findings into what may reach the lead and what may not.
 *
 * The ceiling is applied before the checks, not after: a reviewer that returns two hundred
 * items would otherwise turn a delivery gate into a second bill, and the count it was
 * trimmed at has to be reported rather than silently dropped.
 */
export function checkFindings(
  findings: readonly Finding[],
  options: FindingCheckOptions,
): { verified: CheckedFinding[]; dropped: CheckedFinding[]; overflow: number } {
  const kept = findings.slice(0, MAX_FINDINGS_PER_ROUND)
  const checked = kept.map((finding) => checkFinding(finding, options))

  return {
    verified: checked.filter((entry) => entry.verified),
    dropped: checked.filter((entry) => !entry.verified),
    overflow: findings.length - kept.length,
  }
}
