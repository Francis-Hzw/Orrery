/*
 * The delivery gate against real gateways (S5's live half).
 *
 * `reviewGate.test.ts` proves the loop with stubs; what only a real run answers is whether
 * the production wiring does what the unit fixture does, because that distinction has now
 * bitten twice in one day (`conversationId`/`agentId` reached the tools in the test's own
 * factory and not in `bootstrap`'s). This run drives the actual `tryCreateHarness` graph
 * with a DeepSeek lead, mosi experts, real tools and a real reviewer round.
 *
 * Two things it is built to check that a stub cannot:
 *
 * - the artifact came from an *expert's* write, not the lead's, and the gate still fired;
 * - every finding the lead was shown is quotable at the line it names - verified by this
 *   script re-reading the file itself, which is the one property the gate must not be
 *   graded on its own report of.
 *
 * Usage:
 *   pnpm --filter @orrery/harness exec tsx ../../scripts/probe-review-gate.mts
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

const CUSTOM_KEY = (process.env.ORRERY_CUSTOM_API_KEY ?? "").trim()
if (CUSTOM_KEY.length === 0 || !process.env.DEEPSEEK_API_KEY) {
  console.log("需要 .env 里有 DEEPSEEK_API_KEY（lead 侧）与 ORRERY_CUSTOM_* （专家侧）")
  process.exit(1)
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-review-gate-")))
const workspace = path.join(root, "ws")
const dataDir = path.join(root, "data")
fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

const target = path.join(workspace, "src", "a.ts")
// Line 2 is the one the reviewer should be able to quote exactly, and line 4 does not
// exist - the shape a fabricated finding has to fail against.
fs.writeFileSync(target, "第 1 行：模块说明\nconst re = /a.b/\n第 3 行：使用处\n", { encoding: "utf8" })

process.env.ORRERY_WORKSPACE = workspace
process.env.ORRERY_DATA_DIR = dataDir
process.env.ORRERY_PROVIDER = "deepseek"
process.env.ORRERY_MODEL = "deepseek-v4-flash"
process.env.ORRERY_CUSTOM_BASE_URL = "https://api.mosi.cn/v1"
process.env.ORRERY_CUSTOM_API_KEY = CUSTOM_KEY
process.env.ORRERY_CUSTOM_PROTOCOL = "openai"
process.env.ORRERY_MOA = "0"
process.env.ORRERY_MODEL_TOOL_CALLING = "1"

const team = defaultTeam()
team.enabled = true
for (const expert of team.experts) {
  /*
   * DeepSeek on the expert side as well. The first run of this probe used the mosi
   * gateway and died mid-run with `400 The reasoning_content in the thinking mode must
   * be passed back to the API`: that endpoint serves a thinking model over the OpenAI
   * protocol and rejects a follow-up request that does not echo the reasoning block,
   * which is an adapter gap worth its own fix (see §8.3) - and not what this probe is
   * for. Same-vendor keeps the run alive so the wiring can be judged.
   */
  expert.model = { provider: "deepseek", model: "deepseek-v4-flash" }
  expert.enabled = expert.id === "terra" || expert.triggers.beforeDelivery
  expert.capabilities = expert.id === "terra" ? ["read_file", "write_file"] : expert.triggers.beforeDelivery ? ["read_file", "report_findings"] : []
}
team.lead.model = null
fs.writeFileSync(teamFilePath(dataDir), JSON.stringify(team, null, 2), "utf8")

const loaded = loadTeam(teamFilePath(dataDir))
if (loaded.error !== undefined || !loaded.team.enabled) {
  console.log("team.json 没通过校验，探针不跑:\n  ", loaded.error ?? "enabled 不为真")
  process.exit(1)
}
const armed = loaded.team

const services = tryCreateHarness(readConfig())
const lead = services.lead
if (!lead) {
  console.log("lead 不可用，检查 key 与 provider 配置")
  process.exit(1)
}
console.log(
  "装配:",
  armed.experts.filter((expert) => expert.enabled).map((expert) => `${expert.id}[${expert.capabilities.join("+")}]`).join(" "),
  "| 审查者:",
  armed.experts.find((expert) => expert.triggers.beforeDelivery)?.id,
)

const threadId = `gate-live-${Date.now()}`
const PROMPT =
  "必须先调用 delegate 把任务交给 terra：让 terra 用 read_file 读 src/a.ts，再用 write_file 把第 2 行的正则里的点转义成 \\." +
 "（其余行原样保留）。拿到 terra 的结果后，你自己确认一遍再收尾，报告第 2 行现在是什么。"

let request: { threadId: string; prompt: string; resume?: unknown } = { threadId, prompt: PROMPT }
const texts: string[] = []
const hops: string[] = []

for (let round = 0; round < 8; round += 1) {
  const pending: Array<{ id?: string; metadata?: unknown }> = []

  for await (const event of lead(request)) {
    if (event.kind === "text") texts.push(event.delta)
    else if (event.kind === "tool-call" && (event.name === "terra" || event.name === "saturn")) hops.push(`${event.name} → ${event.result.slice(0, 160)}`)
    else if (event.kind === "interrupt") pending.push(event.interrupt)
  }

  if (pending.length === 0) break
  const card = pending[0] ?? {}
  const decision = answerApproval(card)
  console.log(`  [审批 ${decision.outcome}] ${JSON.stringify(card.metadata).slice(0, 90)}`)
  request = { threadId, prompt: "", resume: { [card.id as string]: decision } }
}

const transcript = await services.messageLog(threadId)
const gateBlock = transcript.map((entry) => entry.text).filter((text) => text.includes("交付闸门"))
console.log("\n=== 闸门是否真的跑过 ===")
console.log("  转录里带【交付闸门】的消息:", gateBlock.length, "条 | hop:", hops.length, "条 | lead 文本字数:", texts.join("").length)
for (const line of hops) console.log("    -", JSON.stringify(line.slice(0, 170)))

const shown = gateBlock.join("\n")
console.log("\n=== 交给 lead 的发现，逐条由本脚本回读原文件核对 ===")
const entries = [...shown.matchAll(/- (\S+):(\d+)（(\w+)｜([^）]*)）：([^\n]*)\n\s*该行原文：([^\n]*)/g)]
console.log("  解析到条目:", entries.length)
let checked = 0
for (const match of entries) {
  const file = match[1] ?? ""
  const line = Number(match[2] ?? "0")
  const severity = match[3] ?? ""
  const reason = match[4] ?? ""
  const claim = match[5] ?? ""
  const evidence = match[6] ?? ""
  const resolved = path.isAbsolute(file) ? file : path.join(workspace, file)
  const actual = (fs.existsSync(resolved) ? fs.readFileSync(resolved, "utf8").split("\n")[line - 1] ?? "" : "").trim()
  const ok = actual === evidence.trim()
  checked += ok ? 1 : 0
  console.log(`    - ${file}:${line}（${severity}｜${reason}）${ok ? "引用与磁盘一致" : "引用与磁盘不符！"} claim=${claim.slice(0, 44)}`)
  if (!ok) console.log("      期望:", JSON.stringify(evidence), "实际:", JSON.stringify(actual))
}

console.log("\n=== 判定 ===")
const verdict = (label: string, ok: boolean, note = "") => console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${note ? ` - ${note}` : ""}`)
verdict("闸门跑过（lead 被交给了一份核验过的发现）", gateBlock.length > 0, gateBlock.length > 0 ? "" : "lead 的转录里没有交付闸门")
verdict("每一条交给 lead 的发现都还引用得对", entries.length > 0 && checked === entries.length, `${checked}/${entries.length}`)
// The artifact was written by terra inside a hop, never by the lead: if the gate had been
// reading the lead's transcript it would have called this turn artifact-free.
verdict("触发它的产出物来自专家的写", fs.readFileSync(target, "utf8").includes("/a\\."), JSON.stringify(fs.readFileSync(target, "utf8").split("\n")[1] ?? ""))
verdict("run 自己收尾了（没有把审查变成无限轮）", texts.join("").trim().length > 0, `lead 文本 ${texts.join("").length} 字`)
console.log("  交付闸门那段渲染:\n" + shown.split("\n").slice(0, 8).map((line) => "    " + line).join("\n"))

try {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch {
  console.log("（临时目录留待下次清理：", root, "）")
}
