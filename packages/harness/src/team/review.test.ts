import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultPolicy } from "../permissions/defaults"
import { MAX_FINDINGS_PER_ROUND, type Finding } from "@orrery/shared"
import { checkFinding, checkFindings } from "./review"

/**
 * The mechanical check behind the delivery gate, tested against the shapes a reviewer
 * actually produces rather than against a convenient fixture: CRLF files, quotes trimmed
 * by the model, a line count it misremembered, and - the one that matters most - a claim
 * about a file it never opened, including one outside the workspace.
 */

let root: string
let workspace: string
let outside: string

const options = () => ({ cwd: workspace, workspaceRoots: [workspace] })

const file = (rel: string) => path.join(workspace, rel)

function seed(content: string, rel = "src/a.ts"): string {
  const target = file(rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, { encoding: "utf8" })

  return target
}

function finding(over: Partial<Finding> = {}): Finding {
  return { file: "src/a.ts", line: 2, claim: "第 2 行的正则没转义", evidence: "const re = /a.b/", severity: "blocker", ...over }
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-review-")))
  workspace = path.join(root, "proj")
  outside = path.join(root, "elsewhere")
  fs.mkdirSync(workspace, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  seed("l1\nconst re = /a.b/\nl3\n")
  fs.writeFileSync(path.join(outside, "secret.ts"), "l1\n外面的那一行\n", { encoding: "utf8" })
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("checkFinding", () => {
  it("confirms a quote that is on the line it names", () => {
    const result = checkFinding(finding(), options())

    expect(result.verified).toBe(true)
    expect(result.reason).toContain("第 2 行")
  })

  it("confirms a quote against a CRLF file, because the checkout has CRLF", () => {
    seed("l1\r\nconst re = /a.b/\r\nl3\r\n")

    // The reviewer quotes LF text: read_file hands it the file with the \r removed from
    // the line's content by the model's own trimming. Refusing here would drop every
    // honest finding on this machine.
    expect(checkFinding(finding(), options()).verified).toBe(true)
  })

  it("does not collapse internal whitespace to make a quote match", () => {
    seed("l1\nconst  re = /a.b/\nl3\n")

    // Same characters, different spacing: `a  b` vs `a b`. A check that normalised
    // internally would call this verified, which is how a mismatched quote starts
    // passing - the same reason `edit_file` refuses to guess.
    const result = checkFinding(finding(), options())
    expect(result.verified).toBe(false)
    expect(result.reason).toContain("不是它引用的内容")
  })

  it("shows the actual line when the quote is wrong, so a human can tell who erred", () => {
    seed("l1\nconst re = /a\\b/\nl3\n")

    const result = checkFinding(finding({ evidence: "const re = /a.b/" }), options())
    expect(result.verified).toBe(false)
    expect(result.reason).toContain("const re = /a\\b/")
  })

  it("refuses a line the file does not have, and says how many it has", () => {
    const result = checkFinding(finding({ line: 99, evidence: "const re = /a.b/" }), options())

    expect(result.verified).toBe(false)
    expect(result.reason).toMatch(/只有 \d+ 行/)
  })

  it("refuses a file that is not there", () => {
    const result = checkFinding(finding({ file: "src/ghost.ts" }), options())

    expect(result.verified).toBe(false)
    expect(result.reason).toBe("文件不存在")
  })

  it("refuses to quote a blank line, because a blank line confirms nothing", () => {
    seed("l1\n\nl3\n")

    expect(checkFinding(finding({ evidence: "l1" }), options()).verified).toBe(false)
  })

  it("refuses a binary file rather than reading lines out of it", () => {
    fs.writeFileSync(file("blob.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]))

    const result = checkFinding(finding({ file: "blob.bin", evidence: "PK" }), options())
    expect(result.verified).toBe(false)
    expect(result.reason).toContain("文本")
  })

  it("will not confirm a finding about a file outside the workspace, and never reads it", () => {
    // `read_file` may read outside the roots with a human's approval; a delivery gate may
    // not put content from out there into the lead's hands as a "verified" review, and it
    // must not even echo the line back into the reason string.
    const result = checkFinding(
      finding({ file: path.join(outside, "secret.ts"), line: 2, evidence: "外面的那一行" }),
      options(),
    )

    expect(result.verified).toBe(false)
    expect(result.reason).toContain("工作区之外")
    expect(result.reason).not.toContain("外面的那一行")
  })

  it("resolves a path that escapes, the same way the permission gates do", () => {
    // Re-seeded because the blank-line case above left this file with an empty line 2 -
    // the same fixture-sharing trap `edit.test.ts` already documents.
    seed("l1\nconst re = /a.b/\nl3\n")

    const result = checkFinding(finding({ file: "src/../src/a.ts", evidence: "const re = /a.b/" }), options())
    expect(result.verified).toBe(true)

    const escape = checkFinding(finding({ file: `..${path.sep}elsewhere${path.sep}secret.ts`, evidence: "外面的那一行" }), options())
    expect(escape.verified).toBe(false)
  })
})

describe("checkFindings", () => {
  it("splits a round into what may reach the lead and what is dropped", () => {
    seed("l1\nconst re = /a.b/\nl3\n")

    const { verified, dropped } = checkFindings(
      [finding(), finding({ line: 3, evidence: "l3" }), finding({ line: 40, evidence: "不存在" })],
      options(),
    )

    expect(verified.map((entry) => entry.finding.line)).toEqual([2, 3])
    expect(dropped).toHaveLength(1)
    expect(dropped[0]?.reason).toMatch(/只有 \d+ 行/)
  })

  it("caps a round, and reports what it cut rather than hiding it", () => {
    seed("l1\nconst re = /a.b/\nl3\n")

    const many = Array.from({ length: MAX_FINDINGS_PER_ROUND + 5 }, () => finding())
    const { verified, overflow } = checkFindings(many, options())

    expect(verified).toHaveLength(MAX_FINDINGS_PER_ROUND)
    expect(overflow).toBe(5)
  })

  it("counts nothing as verified when the file changed under the reviewer", () => {
    seed("l1\nconst re = /a.b/\nl3\n")
    const before = checkFindings([finding()], options()).verified.length

    // A formatter, another window, or the lead itself between the review and the check:
    // the gate answers "can this still be confirmed", not "was it true once".
    seed("l1\n改过了\nl3\n")
    const after = checkFindings([finding()], options())

    expect(before).toBe(1)
    expect(after.verified).toHaveLength(0)
    expect(after.dropped[0]?.reason).toContain("不是它引用的内容")
  })
})
