/*
 * Drives one real lead turn in which the agent is asked to consult the panel,
 * and checks that the panel was really used and really merged.
 *
 * The unit tests pin the panel's own contract with fake models. What cannot be
 * faked is the wiring: that the tool is registered, that the lead reaches for it,
 * and that two live provider calls come back without their text interleaving
 * into the user's answer - which is what happens if the branches are not
 * detached from the run's callback tree.
 *
 * Usage: pnpm --filter @orrery/harness exec tsx ../../scripts/probe-moa.mts
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { loadDotEnv, readConfig } from "../packages/harness/src/config"
import { tryCreateHarness } from "../packages/harness/src/graph/bootstrap"
import { answerApproval } from "./probe-approval.mts"

loadDotEnv()

const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-moa-")))
const workspace = path.join(tmpRoot, "ws")
const dataDir = path.join(tmpRoot, "data")
fs.mkdirSync(workspace, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

process.env.ORRERY_WORKSPACE = workspace
process.env.ORRERY_DATA_DIR = dataDir
// MoA must be on for this probe; the default lineup is what production runs.
delete process.env.ORRERY_MOA

const threadId = `moa-${Date.now()}`
const PROMPT =
  "这里有一个有争议的问题，先别自己下结论：在 JavaScript 里，`JSON.parse` 能否安全地用于解析" +
  "任意深度嵌套、可能带有 __proto__ 键的用户输入？请用 consult_panel 获取多方意见，" +
  "然后给出你自己的最终判断，并说明参考模型之间是否有分歧。"

const { lead: runtime } = tryCreateHarness(readConfig())

if (!runtime) {
  console.error("FAIL  lead runtime unavailable - check DEEPSEEK_API_KEY in .env")
  process.exitCode = 1
} else {
  await run(runtime)
}

async function run(fn: NonNullable<typeof runtime>): Promise<void> {
  console.log(`\n=== run ${threadId} ===`)

  let answer = ""
  const calls: string[] = []
  let consultResult = ""
  let request: { threadId: string; prompt: string; resume?: unknown } = { threadId, prompt: PROMPT }

  for (let turn = 0; turn < 8; turn++) {
    const pending: Array<{ id: string; metadata?: unknown }> = []

    for await (const event of fn(request)) {
      if (event.kind === "tool-call") {
        calls.push(event.name)
        if (event.name === "consult_panel") consultResult = event.result
        const result = event.result.replace(/\s+/g, " ").slice(0, 260)
        console.log(`  [tool] ${event.name} ${event.args.slice(0, 80)}\n         -> ${result}`)
      } else if (event.kind === "text") {
        answer += event.delta
      } else {
        pending.push({ id: event.interrupt.id, metadata: event.interrupt.metadata })
      }
    }

    if (pending.length === 0) break
    // Not a blanket allow: see probe-approval.mts for why that was wrong.
    const decision = answerApproval(pending[0] ?? {})
    console.log(`  [approval ${decision.outcome}] ${decision.outcome === "deny" ? decision.note : pending[0]?.id}`)
    request = { threadId, prompt: "", resume: decision }
  }

  console.log(`\n=== answer ===\n${answer.trim()}`)

  const consulted = calls.includes("consult_panel")
  const parsed = parsePanel(consultResult)
  const merged = Number(parsed?.mergedFrom ?? 0)
  const partial = Boolean(parsed?.partial)

  console.log("\n=== verdict ===")
  console.log(`  lead consulted the panel: ${consulted}`)
  console.log(`  panellists merged: ${merged} (partial=${partial})`)
  console.log(`  produced a final answer: ${answer.trim().length > 40}`)
  /*
   * The detachment check that a fake model cannot make: if the branch calls
   * inherited the run's callbacks, their raw text would also have been streamed
   * as the lead's own tokens, and the answer would read as two conversations in
   * one paragraph. A single coherent answer is the observable.
   */
  console.log(`  answer reads as one voice (no pasted panel text): ${!answer.includes("【回答 1")}`)
  console.log(`\n  data left in ${tmpRoot}`)

  if (!consulted || merged < 1 || partial) process.exitCode = 1
}

function parsePanel(result: string): { mergedFrom?: number; partial?: boolean } | undefined {
  try {
    return JSON.parse(result) as { mergedFrom?: number; partial?: boolean }
  } catch {
    return undefined
  }
}