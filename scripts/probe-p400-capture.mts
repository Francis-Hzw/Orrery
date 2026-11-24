/*
 * P-400 capture: record the exact request the gateway rejected.
 *
 * The error text says the API wants `reasoning_content` passed back, and a direct minimal
 * two-turn repro does NOT behave that way (both with and without the block came back 200),
 * so the message cannot be trusted as the diagnosis. This script runs a real team flow far
 * enough to hit the rejection and writes the rejected request body to disk, which is the
 * only artifact that can be bisected offline against the API afterwards.
 *
 * It logs request bodies to `%TEMP%/orrery-p400/`:
 *   requests.jsonl        one line per chat/completions call: model, message roles, whether
 *                         any message carried reasoning_content, byte size, response status
 *   failed-request.json   the full body of the first request that got a 4xx
 *
 * Keys are never written: headers are not recorded, and the body has no credential in it.
 *
 * Usage: pnpm --filter @orrery/harness exec tsx ../../scripts/probe-p400-capture.mts
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { loadDotEnv, readConfig } from "../packages/harness/src/config"
import { tryCreateHarness } from "../packages/harness/src/graph/bootstrap"
import { loadTeam, teamFilePath } from "../packages/harness/src/team/config"
import { defaultTeam } from "../packages/shared/src/team"
import { answerApproval } from "./probe-approval.mts"

loadDotEnv()

const outDir = path.join(fs.realpathSync(os.tmpdir()), "orrery-p400")
fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

const logFile = path.join(outDir, "requests.jsonl")
const failedFile = path.join(outDir, "failed-request.json")

if (!process.env.DEEPSEEK_API_KEY) {
  console.log("需要 .env 里有 DEEPSEEK_API_KEY")
  process.exit(1)
}

/*
 * The recorder. `openai`'s SDK uses global fetch, and the deepseek adapter goes through it
 * too, so one wrapper sees every candidate request. Bodies are parsed only to summarise;
 * the failing one is dumped whole.
 */
const realFetch = globalThis.fetch
let seq = 0

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = typeof input === "string" ? input : ((input as Request).url ?? "")
  const index = (seq += 1)
  const isChat = url.includes("/chat/completions")
  let body: Record<string, unknown> | undefined

  if (isChat && typeof init?.body === "string") {
    try {
      body = JSON.parse(init.body) as Record<string, unknown>
    } catch {
      body = undefined
    }
  }

  const response = await realFetch(input as never, init)

  if (isChat && body) {
    const messages = (body.messages ?? []) as Array<Record<string, unknown>>
    const summary = {
      seq: index,
      model: body.model,
      http: response.status,
      count: messages.length,
      roles: messages.map((message) => `${String(message.role)}${message.tool_calls ? "+tc" : ""}${typeof message.reasoning_content === "string" ? "+rc" : ""}${message.content === null ? "(null)" : ""}`),
      bytes: JSON.stringify(body).length,
    }

    fs.appendFileSync(logFile, JSON.stringify(summary) + "\n", "utf8")
    if (response.status >= 400 && !fs.existsSync(failedFile)) {
      fs.writeFileSync(failedFile, JSON.stringify(body, null, 2), "utf8")
      console.log("  >>> 抓到被拒的请求:", JSON.stringify(summary))
    }
  }

  return response
}) as typeof fetch

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-p400-run-")))
const workspace = path.join(root, "ws")
const dataDir = path.join(root, "data")
fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

fs.writeFileSync(path.join(workspace, "src", "a.ts"), "第 1 行：模块说明\nconst re = /a.b/\n第 3 行：使用处\n", { encoding: "utf8" })

process.env.ORRERY_WORKSPACE = workspace
process.env.ORRERY_DATA_DIR = dataDir
process.env.ORRERY_PROVIDER = "deepseek"
process.env.ORRERY_MODEL = "deepseek-v4-flash"
process.env.ORRERY_MOA = "0"
process.env.ORRERY_MODEL_TOOL_CALLING = "1"

const team = defaultTeam()
team.enabled = true
for (const expert of team.experts) {
  expert.model = { provider: "deepseek", model: "deepseek-v4-flash" }
  expert.enabled = expert.id === "terra" || expert.triggers.beforeDelivery
  expert.capabilities = expert.id === "terra" ? ["read_file", "write_file"] : expert.triggers.beforeDelivery ? ["read_file", "report_findings"] : []
}
team.lead.model = null
fs.writeFileSync(teamFilePath(dataDir), JSON.stringify(team, null, 2), "utf8")

const loaded = loadTeam(teamFilePath(dataDir))
if (loaded.error !== undefined || !loaded.team.enabled) {
  console.log("team.json 没通过校验:", loaded.error ?? "enabled 不为真")
  process.exit(1)
}

const services = tryCreateHarness(readConfig())
if (!services.lead) {
  console.log("lead 不可用")
  process.exit(1)
}

const threadId = `p400-${Date.now()}`
let request: { threadId: string; prompt: string; resume?: unknown } = {
  threadId,
  prompt:
    "必须先调用 delegate 把任务交给 terra：让 terra 用 read_file 读 src/a.ts，再用 write_file 把第 2 行的正则里的点转义（其余行原样）。" +
    "拿到 terra 的结果后你自己确认一遍再收尾。不要自己用 shell。",
}

const texts: string[] = []

try {
  for (let round = 0; round < 8; round += 1) {
    const pending: Array<{ id?: string; metadata?: unknown }> = []

    for await (const event of services.lead(request)) {
      if (event.kind === "text") texts.push(event.delta)
      else if (event.kind === "interrupt") pending.push(event.interrupt)
    }

    if (pending.length === 0) break
    const card = pending[0] ?? {}
    const decision = answerApproval(card)
    console.log(`  [审批 ${decision.outcome}] ${JSON.stringify(card.metadata).slice(0, 80)}`)
    request = { threadId, prompt: "", resume: { [card.id as string]: decision } }
  }
  console.log("run 正常结束，没有抓到 4xx —— 那这条路径今天不复现，需要换触发条件")
} catch (error) {
  console.log("run 抛错:", String(error).slice(0, 200))
}

console.log("\n=== 请求序列 ===")
if (fs.existsSync(logFile)) console.log(fs.readFileSync(logFile, "utf8"))
console.log("失败请求:", fs.existsSync(failedFile) ? failedFile : "无")
console.log("（临时目录保留供离线二分：", root, "）")
