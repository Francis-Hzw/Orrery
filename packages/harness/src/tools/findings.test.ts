import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultPolicy } from "../permissions/defaults"
import { invokeTool, ToolRegistry, type ToolContext } from "./registry"
import { createReportFindingsTool, FindingsLedger } from "./findings"

/**
 * The reviewer's exit, tested where it does its work: the tool call is the contract, so
 * what a reviewer may hand back is decided by the schema and by the harness re-reading the
 * file - not by whatever the review round happens to render.
 */

let root: string
let workspace: string
let outside: string
let ledger: FindingsLedger
let registry: ToolRegistry

function seed(content: string, rel = "src/a.ts"): void {
  const target = path.join(workspace, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, { encoding: "utf8" })
}

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: workspace,
    threadId: "conv-1",
    conversationId: "conv-1",
    policy: defaultPolicy([workspace], path.join(root, "home")),
    ...over,
  }
}

const finding = (over: Record<string, unknown> = {}) => ({
  file: "src/a.ts",
  line: 2,
  claim: "这里的正则没把点转义",
  evidence: "const re = /a.b/",
  severity: "blocker",
  ...over,
})

function report(findings: unknown[], context: ToolContext = ctx()) {
  return invokeTool(registry, { callId: "c1", name: "report_findings", args: { findings } }, context)
}

/** What the gate would find when it reads this conversation's round. */
const filed = (conversationId = "conv-1") => ledger.peek(conversationId)

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-findings-")))
  workspace = path.join(root, "proj")
  outside = path.join(root, "elsewhere")
  fs.mkdirSync(workspace, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  seed("l1\nconst re = /a.b/\nl3\n")
  fs.writeFileSync(path.join(outside, "secret.ts"), "l1\n不该被端出去的一行\n", { encoding: "utf8" })

  ledger = new FindingsLedger()
  registry = new ToolRegistry([createReportFindingsTool(ledger)])
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("report_findings", () => {
  it("is auto: reporting an opinion never waits on a person", async () => {
    const outcome = await report([finding()])

    // A delivery gate that paused for approval on the reviewer's own sentence would ask
    // the user to approve a paragraph of text.
    expect(outcome.status).toBe("ok")
  })

  it("keeps what it can confirm and tells the reviewer why the rest is not", async () => {
    seed("l1\nconst re = /a.b/\nl3\n")
    const outcome = await report([finding(), finding({ line: 3, evidence: "l3", claim: "另一条", severity: "warn" }), finding({ line: 2, evidence: "不存在的引文", claim: "编的" })])

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    const data = outcome.data as { verified: number; dropped: number; verdicts: Array<{ verified: boolean; reason: string }> }

    expect(data.verified).toBe(2)
    expect(data.dropped).toBe(1)
    expect(data.verdicts.filter((entry) => !entry.verified)).toHaveLength(1)
    // The reason has to be actionable inside this hop, or the correction never happens.
    expect(data.verdicts[2]?.reason).toContain("不是它引用的内容")

    // And only the confirmed ones are what the gate will hand to the lead.
    expect(filed().verified).toHaveLength(2)
    expect(filed().verified.every((entry) => entry.verified)).toBe(true)
  })

  it("refuses a finding it cannot submit at all when the quote is missing", async () => {
    const without = { file: "src/a.ts", line: 2, claim: "没有引用就交上来", severity: "nit" }
    const outcome = await report([without])

    // This is why the contract is a tool schema and not a prose block: a finding with no
    // `evidence` is exactly the unverifiable kind, and here it cannot be reported - as
    // opposed to being parsed, accepted, and quietly dropped one layer later.
    expect(outcome.status).toBe("error")
    if (outcome.status !== "error") return
    expect(outcome.message).toContain("evidence")
  })

  it("never puts a file from outside the workspace in front of the lead", async () => {
    const outcome = await report([
      finding({ file: path.join(outside, "secret.ts"), line: 2, evidence: "不该被端出去的一行" }),
    ])

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    const data = outcome.data as { verified: number; dropped: number; verdicts: Array<{ reason: string }> }

    expect(data.verified).toBe(0)
    expect(data.dropped).toBe(1)
    expect(data.verdicts[0]?.reason).toContain("工作区之外")
    // Neither the tool's answer nor the ledger carries the outside line's text.
    expect(JSON.stringify(outcome)).not.toContain("不该被端出去的一行")
    expect(filed().verified).toHaveLength(0)
  })

  it("the last report is the round's answer, so a corrected second call does not double up", async () => {
    seed("l1\nconst re = /a.b/\nl3\n")
    await report([finding({ line: 9, evidence: "越界的一条" })])
    expect(filed().verified).toHaveLength(0)

    // The reviewer re-reads, fixes its quote and reports again: the round must carry the
    // corrected list, not the union of everything it ever said.
    await report([finding({ line: 2, evidence: "const re = /a.b/" })])
    expect(filed().verified).toHaveLength(1)
  })

  it("will not record findings it cannot attribute to a conversation", async () => {
    // Cleared first: asserting on whatever the previous case left behind would pass even
    // if this one wrote somewhere, which is the shape of a test that measures nothing.
    ledger.take("conv-1")

    const outcome = await report([finding()], ctx({ conversationId: undefined, threadId: undefined }))

    // The call itself succeeds - the reviewer is not the one at fault - but nothing is
    // filed, because guessing which conversation these belong to is how one run's review
    // starts authorising another's edits.
    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ filed: false })
    expect(filed("").verified).toHaveLength(0)
    expect(filed().verified).toHaveLength(0)
  })

  it("takes a round once, which is what makes 'no new findings' mean anything", async () => {
    seed("l1\nconst re = /a.b/\nl3\n")
    await report([finding()])

    // `take` is the gate's read: the first one sees the round, the second sees nothing,
    // so a later turn cannot re-deliver the same finding and count it as new.
    expect(ledger.take("conv-1").verified).toHaveLength(1)
    expect(ledger.take("conv-1").verified).toHaveLength(0)
    expect(ledger.peek("conv-1").dropped).toBe(0)
  })
})
