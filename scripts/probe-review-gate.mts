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
const reviewRows: Array<Record<string, unknown>> = []

/*
 * The outer loop counts *resume rounds*, and the lead spent eight of them on `shell`
 * approvals in the previous run, which truncated the run before the re-check could ever
 * happen. Truncating the thing you are measuring is not a result: the cap now sits well
 * above what the gate's own budget can produce (2 review rounds + 2 re-checks), and the
 * probe reports how the loop ended so a future truncation is visible instead of silent.
 */
let endedCleanly = false

for (let round = 0; round < 30; round += 1) {
  const pending: Array<{ id?: string; metadata?: unknown }> = []

  for await (const event of lead(request)) {
    if (event.kind === "text") texts.push(event.delta)
    else if (event.kind === "tool-call" && (event.name === "terra" || event.name === "saturn")) hops.push(`${event.name} → ${event.result.slice(0, 160)}`)
    else if (event.kind === "activity" && event.activityType === "orrery.agent.review") {
      // The other half of the re-check's contract: the counts are also streamed as a row,
      // and a row whose numbers disagree with the durable message is a bug worth catching
      // here rather than in a window nobody has opened.
      reviewRows.push(event.content as Record<string, unknown>)
    } else if (event.kind === "interrupt") pending.push(event.interrupt)
  }

  if (pending.length === 0) {
    endedCleanly = true
    break
  }
  const card = pending[0] ?? {}
  const decision = answerApproval(card)
  console.log(`  [审批 ${decision.outcome}] ${JSON.stringify(card.metadata).slice(0, 90)}`)
  request = { threadId, prompt: "", resume: { [card.id as string]: decision } }
}

const transcript = await services.messageLog(threadId)
const allTexts = transcript.map((entry) => entry.text)
fs.writeFileSync(path.join(fs.realpathSync(os.tmpdir()), "orrery-gate-transcript.json"), JSON.stringify(transcript, null, 2), "utf8")
// The two blocks share a prefix in their title, so they are told apart by their own
// heading: counting them together once produced a "delivered 6" that was really two
// three-finding lists, one of them the re-check's own output.
const gateBlock = allTexts.filter((text) => text.includes("评审者已核验的发现"))
const recheckTexts = allTexts.filter((text) => text.includes("交付闸门 · 复核"))
console.log("\n=== 闸门是否真的跑过 ===")
console.log("  转录里带【交付闸门】的消息:", gateBlock.length, "条 | hop:", hops.length, "条 | lead 文本字数:", texts.join("").length)
for (const line of hops) console.log("    -", JSON.stringify(line.slice(0, 170)))

// The re-check looks at the list delivered by the most recent review round, so that is
// the block its counts have to add up against - not every block in the conversation.
const shown = gateBlock.at(-1) ?? ""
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

console.log("\n=== 复核（S5d）===")
const recheckBlock = recheckTexts
console.log("  复核段:", recheckBlock.length, "条 | 活动行:", reviewRows.length, "条")
if (recheckBlock.length > 0) console.log(recheckBlock.at(-1)!.split("\n").map((line) => "    " + line).join("\n"))

// `match` returns `undefined` on no match, not `null` - checking `!== null` here is what
// crashed the previous run's report at this exact line.
const counts = recheckBlock.at(-1)?.match(/仍然成立 (\d+) 条；引用行已改动（机器无法判断问题是否解决）(\d+) 条；读不到 (\d+) 条。/)
// The row format is `- 仍然成立：file:line（severity）引用仍在：<text>`; an earlier pattern
// here expected a `｜原因` segment that this renderer never emits, and matched nothing.
const stillRows = [...(recheckBlock.at(-1) ?? "").matchAll(/- 仍然成立：(\S+):(\d+)（[^）]*）引用仍在：([^\n]*)/g)]
const deliveredCount = (shown.match(/^- \S+:\d+（/gm) ?? []).length

verdict("run 自己跑完了（探针没有截断它）", endedCleanly, endedCleanly ? "" : "外层循环耗尽，后面的判据都不可信")
verdict("复核跑过（持久转录里出现了复核段）", recheckBlock.length > 0 && counts !== undefined, counts ? "" : "没解析到三桶计数")
verdict(
  "三桶的总数对得上交付清单",
  counts !== undefined && Number(counts[1]) + Number(counts[2]) + Number(counts[3]) === deliveredCount,
  counts ? `${counts[1]}+${counts[2]}+${counts[3]} vs 交付 ${deliveredCount} 条` : "",
)

// The re-check's core claim, checked by this script rather than trusted: every line it
// reports as still present has to read that way on disk right now.
const stillAgrees = stillRows.length > 0 && stillRows.every((row) => {
  const named = row[1] ?? ""
  const resolved = path.isAbsolute(named) ? named : path.join(workspace, named)
  const quoted = (row[3] ?? "").replace(/^引用仍在：/, "").trim()
  if (!fs.existsSync(resolved)) return false

  return (fs.readFileSync(resolved, "utf8").split("\n")[Number(row[2]) - 1] ?? "").trim() === quoted
})
verdict("每一条\"仍然成立\"都由本脚本回读确认", stillAgrees, `列出 ${stillRows.length} 条`)
verdict(
  "报告没有把\"看不见\"说成\"已修好\"",
  recheckBlock.every((text) => !["已修复", "可以交付", "已解决", "无问题"].some((claim) => text.includes(claim))),
  "",
)
verdict(
  "活动行的计数与持久段一致",
  reviewRows.length > 0 && reviewRows.length === recheckBlock.length &&
    reviewRows.every((row, index) => (recheckBlock[index] ?? "").includes(`仍然成立 ${String(row.still)} 条`)),
  JSON.stringify(reviewRows.map((row) => ({ still: row.still, changed: row.changed, unreadable: row.unreadable }))),
)
verdict(
  "每张清单只复核一次（没有反复重读同一份）",
  recheckBlock.length <= gateBlock.length,
  `复核 ${recheckBlock.length} 次 / 交付 ${gateBlock.length} 次`,
)

try {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch {
  console.log("（临时目录留待下次清理：", root, "）")
}
