/*
 * A real team run: DeepSeek as the lead, a different vendor as the expert.
 *
 * Unit tests prove routing, isolation and the board channel against doubles. What
 * only a real run can answer is whether the shapes these vendors actually return
 * survive the path - a gateway whose answer arrives as content blocks, a reasoning
 * model whose `content` is null until it finishes thinking, an adapter that emits no
 * token callbacks. Each of those has already produced one wrong conclusion in this
 * project when it was reasoned about instead of run.
 *
 * The key is read from the repo's .env (never printed). Usage:
 *   pnpm --filter @orrery/harness exec tsx ../../scripts/probe-team-live.mts
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { loadDotEnv, readConfig } from "../packages/harness/src/config"
import { tryCreateHarness } from "../packages/harness/src/graph/bootstrap"
import { teamFilePath } from "../packages/harness/src/team/config"
import { defaultTeam } from "../packages/shared/src/team"
import { answerApproval } from "./probe-approval.mts"

loadDotEnv()

// Both credentials come from the repo's .env, which is gitignored; neither is ever
// printed by this script.
const CUSTOM_KEY = (process.env.ORRERY_CUSTOM_API_KEY ?? "").trim()
if (CUSTOM_KEY.length === 0 || !process.env.DEEPSEEK_API_KEY) {
  console.log("需要 .env 里有 DEEPSEEK_API_KEY（lead 侧）与 ORRERY_CUSTOM_* （专家侧：api key + base url）")
  process.exit(1)
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-team-live-")))
const workspace = path.join(root, "ws")
const dataDir = path.join(root, "data")
fs.mkdirSync(workspace, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

process.env.ORRERY_WORKSPACE = workspace
process.env.ORRERY_DATA_DIR = dataDir
process.env.ORRERY_PROVIDER = "deepseek"
process.env.ORRERY_MODEL = "deepseek-v4-flash"
process.env.ORRERY_CUSTOM_BASE_URL = "https://api.mosi.cn/v1"
process.env.ORRERY_CUSTOM_API_KEY = CUSTOM_KEY
process.env.ORRERY_CUSTOM_PROTOCOL = "openai"
// The expert holds no tools in this run, so the tool-calling gate is not what is
// under test here; a flagged gateway would blur two questions at once.
delete process.env.ORRERY_MOA

const team = defaultTeam()
team.enabled = true
for (const expert of team.experts) {
  expert.model = { provider: "custom", model: "nex-n2.6-2026-11-05" }
  expert.capabilities = []
}
team.lead.model = null

fs.writeFileSync(teamFilePath(dataDir), JSON.stringify(team, null, 2), "utf8")

const PROMPT =
  "必须先调用 delegate 工具，把这个问题交给 terra 专家，拿到它的结果之后你再回答。" +
  "问题是：一个 JSON 文件里有重复的 __proto__ 键，JSON.parse 之后会怎样？" +
  "回答请用两三句话，并明确说明你是否采纳了专家的意见。"

async function run(threadId: string) {
  const { lead, messageLog } = tryCreateHarness(readConfig())
  if (!lead) {
    console.log("lead 不可用，检查 key")
    return null
  }

  const texts: string[] = []
  const reasoning: string[] = []
  const board: Array<Record<string, unknown>> = []
  const calls: string[] = []

  // The lead may reach for a real tool after the hop, and that is an approval -
  // a probe that stops at the first gate proves nothing about the run it started.
  let request: { threadId: string; prompt: string; resume?: unknown } = { threadId, prompt: PROMPT }

  for (let turn = 0; turn < 6; turn += 1) {
  const pending: Array<{ id: string; metadata?: unknown }> = []

  for await (const event of lead(request)) {
    if (event.kind === "text") texts.push(event.delta)
    else if (event.kind === "reasoning") reasoning.push(event.delta)
    else if (event.kind === "tool-call") {
      calls.push(`${event.name}(${event.args.slice(0, 40)})`)
      if (event.name === "terra") board.push({ answeredChars: event.result.length, head: event.result.slice(0, 60) })
    } else if (event.kind === "activity") board.push(event.content as Record<string, unknown>)
    else if (event.kind === "interrupt") {
      calls.push("INTERRUPT")
      pending.push({ id: event.interrupt.id, metadata: event.interrupt.metadata })
    }
  }

  if (pending.length === 0) break
  const decision = answerApproval(pending[0] ?? {})
  console.log("  [审批 " + decision.outcome + "] " + (pending[0]?.metadata as { tool?: string } | undefined)?.tool)
  request = { threadId, prompt: "", resume: decision }
  }

  const stored = await messageLog(threadId)

  return {
    answer: texts.join(""),
    answerChunks: texts.length,
    reasoningChars: reasoning.join("").length,
    board,
    calls,
    storedTurns: stored.map((entry) => `${entry.kind}:${entry.text.length}`),
  }
}

const result = await run(`live-team-${Date.now()}`)

if (result) {
  console.log("\n=== 委派与工具 ===")
  for (const call of result.calls) console.log("  调用:", call)
  console.log("\n=== 板子事件 ===")
  for (const row of result.board) console.log("  ", JSON.stringify(row).slice(0, 180))
  console.log("\n=== lead 的回答 ===")
  console.log("  分块数:", result.answerChunks, "| 思考字符:", result.reasoningChars)
  console.log("  文本:", JSON.stringify(result.answer.slice(0, 300)))
  console.log("\n=== 落库回放 ===")
  console.log("  ", result.storedTurns.join(" | "))

  const done = result.board.filter((row) => row.status === "done")
  console.log("\n=== 判定 ===")
  console.log("  专家跑完并有字符数:", done.length > 0 && Number(done.at(-1)?.chars ?? 0) > 0 ? "ok" : "FAIL")
  console.log("  回答非空:", result.answer.trim().length > 0 ? "ok" : "FAIL")
  // A single chunk would mean the token stream is broken somewhere in the nesting -
  // the failure mode that produced an empty answer before `subgraphs: true`.
  console.log("  回答是逐块流出的:", result.answerChunks > 1 ? "ok" : "注意：只有一个块")
}

try {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch {
  // The harness keeps both sqlite files open until the process exits; on Windows that
  // makes the temp dir undeletable from inside the run. Not a result.
  console.log("（临时目录留待下次清理：", root, "）")
}
