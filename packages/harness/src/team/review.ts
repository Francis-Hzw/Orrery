import fs from "node:fs"
import { checkContainment } from "../permissions/paths"
import type { CheckedFinding, Finding } from "@orrery/shared"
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
