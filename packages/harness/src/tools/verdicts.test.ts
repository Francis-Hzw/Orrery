import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultPolicy } from "../permissions/defaults"
import { MAX_FINDINGS_PER_ROUND, type CheckedFinding } from "@orrery/shared"
import { findingAddress } from "../team/review"
import { invokeTool, ToolRegistry, type ToolContext } from "./registry"
import { FindingsLedger } from "./findings"
import { createRespondFindingsTool } from "./verdicts"

/**
 * The author's answer channel. What matters is not that verdicts are stored - it is that
 * only verdicts about findings the gate actually delivered can count, because otherwise
 * "the lead adjudicated the review" would be satisfiable by naming any file and line an
 * author likes.
 *
 * A fresh ledger per case: the first draft shared one across the whole file, and two
 * assertions then passed on another test's residue - including one that read as "nothing
 * was recorded" while a previous case's verdict was still in the tally.
 */

let root: string
let workspace: string

const scope = () => ({ cwd: workspace, workspaceRoots: [workspace] })
const address = (line: number) => findingAddress("src/a.ts", line, scope())

function harness() {
  const ledger = new FindingsLedger()
  const registry = new ToolRegistry([createRespondFindingsTool(ledger)])
  const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
    cwd: workspace,
    threadId: "T",
    conversationId: "T",
    policy: defaultPolicy([workspace], path.join(root, "home")),
    ...over,
  })
  const respond = (verdicts: unknown[], context: ToolContext = ctx()) =>
    invokeTool(registry, { callId: "c1", name: "respond_findings", args: { verdicts } }, context)

  return { ledger, respond, ctx }
}

const entry = (line: number): CheckedFinding => ({
  finding: { file: "src/a.ts", line, claim: `第 ${line} 行有问题`, evidence: "l", severity: "blocker" },
  verified: true,
  reason: "引用一致",
})

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-verdicts-")))
  workspace = path.join(root, "proj")
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
  fs.writeFileSync(path.join(workspace, "src", "a.ts"), "l1\nl2\nl3\n", { encoding: "utf8" })
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("respond_findings", () => {
  it("is auto: answering a review never waits on a person", async () => {
    const { ledger, respond } = harness()
    ledger.markDelivered("T", [address(2)])

    expect((await respond([{ file: "src/a.ts", line: 2, verdict: "adopt", reason: "改了" }])).status).toBe("ok")
  })

  it("counts a verdict about a finding that was delivered", async () => {
    const { ledger, respond } = harness()
    ledger.markDelivered("T", [address(2), address(3)])

    const outcome = await respond([{ file: "src/a.ts", line: 3, verdict: "reject", reason: "那行是给人看的占位说明" }])
    if (outcome.status !== "ok") throw new Error("调用没通过")

    expect(outcome.data).toMatchObject({ recorded: 1, unmatched: [], remaining: 1 })
    expect(ledger.owedAddresses("T")).toEqual([address(2)])
    expect(ledger.verdictTally("T")).toEqual({ adopted: 0, rejected: 1 })
  })

  it("refuses a verdict about a line nobody flagged", async () => {
    const { ledger, respond } = harness()
    ledger.markDelivered("T", [address(2)])

    const outcome = await respond([
      { file: "src/a.ts", line: 1, verdict: "adopt", reason: "没人提过这行" },
      { file: path.join(root, "elsewhere.ts"), line: 1, verdict: "adopt", reason: "也不在工作区里" },
    ])
    if (outcome.status !== "ok") throw new Error("调用没通过")

    expect(outcome.data).toMatchObject({ recorded: 0, remaining: 1 })
    // Named rather than dropped: an author that believes it closed something it did not is
    // worse than one that is told which address it missed.
    expect((outcome.data as { unmatched: string[] }).unmatched).toEqual([address(1), findingAddress(path.join(root, "elsewhere.ts"), 1, scope())])
    expect(ledger.verdictTally("T")).toEqual({ adopted: 0, rejected: 0 })
  })

  it("answers a finding once: a second attempt at the same line does not count twice", async () => {
    const { ledger, respond } = harness()
    ledger.markDelivered("T", [address(2)])

    await respond([{ file: "src/a.ts", line: 2, verdict: "adopt", reason: "改了" }])
    const again = await respond([{ file: "src/a.ts", line: 2, verdict: "reject", reason: "改主意了" }])
    if (again.status !== "ok") throw new Error("调用没通过")

    expect(again.data).toMatchObject({ recorded: 0, unmatched: [address(2)] })
    expect(ledger.verdictTally("T")).toEqual({ adopted: 1, rejected: 0 })
  })

  it("normalises the path, so a different spelling of the same file still counts", async () => {
    const { ledger, respond } = harness()
    ledger.markDelivered("T", [address(2)])

    const outcome = await respond([{ file: path.join(workspace, "src", "a.ts"), line: 2, verdict: "adopt", reason: "绝对路径" }])
    if (outcome.status !== "ok") throw new Error("调用没通过")

    expect(outcome.data).toMatchObject({ recorded: 1, remaining: 0 })
  })

  it("records nothing when the call cannot be attributed to a conversation", async () => {
    const { ledger, respond, ctx } = harness()
    ledger.markDelivered("T", [address(2)])

    const outcome = await respond([{ file: "src/a.ts", line: 2, verdict: "adopt", reason: "无主调用" }], ctx({ conversationId: undefined, threadId: undefined }))
    if (outcome.status !== "ok") throw new Error("调用没通过")

    expect(outcome.data).toMatchObject({ recorded: 0, remaining: 0 })
    expect(ledger.owedAddresses("")).toHaveLength(0)
    // The delivered list of the real conversation is untouched: an unattributed answer
    // must not be able to close someone else's finding.
    expect(ledger.owedAddresses("T")).toEqual([address(2)])
  })

  it("refuses an empty verdict list rather than treating it as \"all addressed\"", async () => {
    const { ledger, respond } = harness()
    ledger.markDelivered("T", [address(2)])

    expect((await respond([])).status).toBe("error")
    expect(ledger.owedAddresses("T")).toHaveLength(1)
  })

  it("is bounded by the same ceiling as the findings themselves", async () => {
    const { respond } = harness()
    const many = Array.from({ length: MAX_FINDINGS_PER_ROUND + 5 }, (_, index) => ({
      file: "src/a.ts",
      line: index + 1,
      verdict: "adopt",
      reason: "批量",
    }))

    expect((await respond(many)).status).toBe("error")
  })
})
