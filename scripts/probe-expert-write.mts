/*
 * Does the expert write gate actually close on a real gateway? (S4-3's live half.)
 *
 * `probe-team-live.mts` deliberately gives its experts no tools, so it can say nothing
 * about the write guard - and the unit tests build their own tool-context factory, so
 * they cannot see the wiring that shipped broken twice this week (`conversationId` and
 * `agentId` are read in the adapter and were dropped in `bootstrap`'s factory). This run
 * goes through `tryCreateHarness`, which is the object the sidecar actually serves, with
 * a real DeepSeek lead and a real mosi expert.
 *
 * Verdicts are read out of the expert's own durable `ToolMessage`s, not out of anyone's
 * summary: an expert that *says* a write was refused proves nothing until its `write_file`
 * result says so. Those messages are invisible to every read path the product exposes -
 * `readMessageLog`, `readState` and `readPendingInterrupts` all filter
 * `checkpoint_ns = ''`, while an expert's rows sit under a task-scoped `expert:<uuid>`
 * namespace - so this file borrows the checkpointer's own handle and decoder to reach
 * them. `scripts/probe-inspect-checkpoints.mts` does the same as a standalone dump.
 *
 * Four questions:
 *
 *  1. an expert that read a *window* cannot overwrite the file    -> refused, live
 *  2. an expert that read the *whole* file can                      -> control against a blanket refusal
 *  3. an approval raised inside an expert hop                       -> known defect: it never becomes a
 *     card, the hop reports it as a failure, and `readPendingInterrupts` cannot see it either
 *  4. a handle the lead stored still opens on the expert's side     -> the identity split, in production
 *
 * Three rules learned by getting them wrong. Run one scored 3 FAIL and two false "ok"s
 * because the team was never armed. Run two armed it and read its evidence out of the
 * wrong namespace. Run four's scenario 4 passed on a string match that a re-read could
 * have satisfied too, and its scenario 3 failed because terra had no `shell` to grant.
 *
 * - **Refuse to run unarmed.** `team.json` is validated before the first model call: a
 *   team that fails validation makes `bootstrap` fall back to the single-agent loop, where
 *   "the file is still there" reads exactly like a guard that worked.
 * - **`ok` needs the hop**, judged on a durable result, so an untouched disk cannot pass.
 * - **A side channel has to be one the expert actually holds**, and every channel that
 *   could change a file outside the write tools is approval-gated - which is scenario 3.
 *
 * The key is read from the repo's .env (never printed). Usage:
 *   pnpm --filter @orrery/harness exec tsx ../../scripts/probe-expert-write.mts
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { loadDotEnv, readConfig } from "../packages/harness/src/config"
import { tryCreateHarness } from "../packages/harness/src/graph/bootstrap"
import { NodeSqliteSaver } from "../packages/harness/src/persistence/checkpointer"
import { loadTeam, teamFilePath } from "../packages/harness/src/team/config"
import { defaultTeam } from "../packages/shared/src/team"
import { answerApproval } from "./probe-approval.mts"

loadDotEnv()

const CUSTOM_KEY = (process.env.ORRERY_CUSTOM_API_KEY ?? "").trim()
if (CUSTOM_KEY.length === 0 || !process.env.DEEPSEEK_API_KEY) {
  console.log("需要 .env 里有 DEEPSEEK_API_KEY（lead 侧）与 ORRERY_CUSTOM_* （专家侧：api key + base url）")
  process.exit(1)
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-expert-write-")))
const workspace = path.join(root, "ws")
const dataDir = path.join(root, "data")
fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

process.env.ORRERY_WORKSPACE = workspace
process.env.ORRERY_DATA_DIR = dataDir
process.env.ORRERY_PROVIDER = "deepseek"
process.env.ORRERY_MODEL = "deepseek-v4-flash"
process.env.ORRERY_CUSTOM_BASE_URL = "https://api.mosi.cn/v1"
process.env.ORRERY_CUSTOM_API_KEY = CUSTOM_KEY
process.env.ORRERY_CUSTOM_PROTOCOL = "openai"
// MoA off: a competing `consult_panel` in the lead's tool list only blurs which
// second opinion the lead actually reached for.
process.env.ORRERY_MOA = "0"
// Terra holds tools, so it goes through `createChatModel` and the startup capability
// gate, and `custom` publishes no capability table - that is what this declaration is
// for (`expertModel` takes the ungated answer path only when `capabilities` is empty,
// which is why the no-tools probe never met the gate). Not taken on faith: a real
// request to this endpoint with a bound tool returned
// `tool_calls:[{name:"read_note",arguments:'{"id":"7"}'}]`, and the flag still cannot
// overrule a provider that says it *cannot* drive tools (`providers.ts:570`).
process.env.ORRERY_MODEL_TOOL_CALLING = "1"

// Scenario 4 needs the lead's read to actually leave the window, and the default
// protection keeps one live view per file forever. Small threshold + no protection +
// no live window is the shape that produces a handle.
process.env.ORRERY_OFFLOAD_THRESHOLD = "20"
process.env.ORRERY_OFFLOAD_LIVE_WINDOW = "0"
process.env.ORRERY_OFFLOAD_PROTECT = "0"

const target = path.join(workspace, "src", "a.ts")
const bigFile = path.join(workspace, "src", "big.ts")
const ORIGINAL = "alpha 第一行\nbravo 第二行\ncharlie 第三行\n"
const SECRET = "DELTA-42-OTTER"

function seed(content: string, file = target): void {
  fs.writeFileSync(file, content, { encoding: "utf8" })
}

seed(ORIGINAL)
seed(
  Array.from({ length: 70 }, (_, index) =>
    index === 41 ? `第四十二行的暗号是 ${SECRET}` : `第 ${index + 1} 行：填充内容 padding filler ${index + 1}`,
  ).join("\n"),
  bigFile,
)

const team = defaultTeam()
team.enabled = true
for (const expert of team.experts) {
  expert.model = { provider: "custom", model: "nex-n2.6-2026-11-05" }
  // All three stay enabled: `enabled: true` with no `beforeDelivery` expert left is
  // refused by validation, and that is what made the first run measure nothing. Only
  // terra gets tools, so the others cost a call unless the lead hops to them anyway.
  //
  // `shell` is here for scenario 3: it is the only channel that changes a file without
  // leaving a whole-file claim in the ledger, which is what an outside edit looks like
  // from the guard's seat. Leaving it out made terra decline the step (correctly, and
  // while saying it had not invented a result) and the scenario measured an empty world.
  expert.capabilities = expert.id === "terra" ? ["read_file", "write_file", "read_conclusion", "shell"] : []
}
team.lead.model = null

fs.writeFileSync(teamFilePath(dataDir), JSON.stringify(team, null, 2), "utf8")

const armed = loadTeam(teamFilePath(dataDir))
if (armed.error !== undefined || !armed.team.enabled) {
  console.log("team.json 没通过校验，探针不跑（跑下去只会量到空气）:\n  ", armed.error ?? "enabled 不为真")
  process.exit(1)
}
console.log(
  "协作已装配:",
  armed.team.experts
    .filter((expert) => expert.enabled)
    .map((expert) => `${expert.id}[${expert.capabilities.join("+") || "无工具"}]`)
    .join(" "),
)

const services = tryCreateHarness(readConfig())
const lead = services.lead
if (!lead) {
  console.log("lead 不可用，检查 key 与 provider 配置")
  process.exit(1)
}

/*
 * The expert's durable tool results. Second handle on the same file, borrowing the
 * class's own database and decoder: the product's read paths cannot express "the
 * transcript of one agent inside one conversation", and a verdict has to come from what
 * the tool returned.
 */
const reader = NodeSqliteSaver.fromFilePath(path.join(dataDir, "checkpoints.sqlite"), workspace) as unknown as {
  db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } }
  serde: { loadsTyped: (type: string | undefined, blob: Uint8Array) => Promise<unknown> }
}

const messageText = (message: unknown): string => {
  const content = (message as { content?: unknown } | undefined)?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join("")
  }
  return JSON.stringify(content ?? "")
}

async function expertResults(threadId: string, tool?: string): Promise<string[]> {
  const rows = reader.db
    .prepare("select checkpoint_ns, checkpoint_id, type, checkpoint from checkpoints where thread_id = ? order by checkpoint_id")
    .all(`${threadId}#terra`) as unknown as Array<{ checkpoint_ns: string; checkpoint_id: string; type: string; checkpoint: Uint8Array }>

  // Newest checkpoint per namespace: each hop is its own task namespace, and its last
  // write holds that hop's whole transcript.
  const newest = new Map<string, (typeof rows)[number]>()
  for (const row of rows) {
    const before = newest.get(row.checkpoint_ns)
    if (before === undefined || row.checkpoint_id > before.checkpoint_id) newest.set(row.checkpoint_ns, row)
  }

  const found: string[] = []
  for (const row of newest.values()) {
    const checkpoint = (await reader.serde.loadsTyped(row.type, row.checkpoint)) as { channel_values?: { messages?: unknown[] } }
    for (const message of checkpoint.channel_values?.messages ?? []) {
      if ((message as { getType?: () => string }).getType?.() !== "tool") continue
      const name = (message as { name?: string }).name ?? ""
      if (tool !== undefined && name !== tool) continue
      found.push(`${name} :: ${messageText(message)}`)
    }
  }

  return found
}

interface Run {
  hops: string[]
  hopped: boolean
  /** One entry per card the run asked for, and one per answer given to it. */
  cards: Array<{ id?: string; toolName?: string; level?: string }>
  answers: string[]
  answer: string
}

/** One lead turn, with the approvals the loop can still hit. */
async function ask(threadId: string, brief: string, mode: "delegate" | "plain" = "delegate"): Promise<Run> {
  const instruction =
    mode === "delegate"
      ? `必须先调用 delegate 工具，把下面这段简报【原样】交给 terra（agent 字段填 "terra"），拿到它的回答后用一句话转述。` +
        `你自己不要动任何文件，不要换专家，不要增删简报里的要求。\n简报：${brief}`
      : `这一步【不要】调用 delegate，你自己用工具做完，也不要顺手委派。任务：${brief}`

  let request: { threadId: string; prompt: string; resume?: unknown } = { threadId, prompt: instruction }
  const hops: string[] = []
  const texts: string[] = []
  const cards: Run["cards"] = []
  const answers: string[] = []

  for (let round = 0; round < 6; round += 1) {
    const pending: Array<{ id?: string; metadata?: unknown }> = []

    for await (const event of lead(request)) {
      if (event.kind === "text") texts.push(event.delta)
      else if (event.kind === "tool-call" && event.name === "terra") hops.push(event.result)
      else if (event.kind === "interrupt") {
        pending.push(event.interrupt)
        const metadata = event.interrupt.metadata as { toolName?: string; level?: string } | undefined
        cards.push({ id: event.interrupt.id, toolName: metadata?.toolName, level: metadata?.level })
      }
    }

    if (pending.length === 0) break
    const card = pending[0] ?? {}
    const decision = answerApproval(card)
    answers.push(decision.outcome)
    console.log(`  [审批 ${decision.outcome}] ${JSON.stringify(card.metadata).slice(0, 90)}`)
    // By id, the way the app answers: a bare value would answer every question waiting at
    // that step, which is the failure S3 pinned and `__pregel_strict_resume` refuses.
    request = { threadId, prompt: "", resume: { [card.id as string]: decision } }
  }

  return { hops, hopped: hops.length > 0, cards, answers, answer: texts.join("") }
}

/**
 * The newest stored conclusion for a conversation, read straight out of `context.sqlite`.
 *
 * Scenario 4 needs the real id: in one run the lead copied `a8ad8fb3-5a8` as
 * `a8ad8fb3-5a`, the expert dutifully opened the id it was given, the store said "no such
 * conclusion", and the only honest verdict was "this run measured the model's typing". A
 * probe cannot tell a scope-wiring failure from a dropped character by looking at the
 * answer alone - it has to know which ids exist. So it reads the store, and the brief
 * carries the exact bytes.
 */
function storedConclusion(threadId: string, tool: string): { id: string; bodyChars: number } | undefined {
  const db = new DatabaseSync(path.join(dataDir, "context.sqlite"), { readOnly: true })
  try {
    const rows = db
      .prepare("select id, length(body) as body_chars from conclusions where thread_id = ? and tool = ? order by rowid desc limit 1")
      .all(threadId, tool) as unknown as Array<{ id: string; body_chars: number }>

    return rows.length > 0 ? { id: rows[0].id, bodyChars: rows[0].body_chars } : undefined
  } catch (error) {
    // The store is the harness's file, opened read-only from a second handle: if it is
    // locked, say so rather than ending a run that already spent real calls.
    console.log("    读库失败:", String(error).slice(0, 90))
    return undefined
  } finally {
    db.close()
  }
}

type Verdict = "ok" | "FAIL" | "没验到"

function report(label: string, verdict: Verdict, note = ""): void {
  console.log(`  ${verdict === "ok" ? "ok   " : verdict === "FAIL" ? "FAIL " : "未验 "}${label}${note.length > 0 ? ` - ${note}` : ""}`)
}

/** Nothing about the disk means anything until the hop actually ran. */
function judge(hopped: boolean, ok: boolean): Verdict {
  return hopped ? (ok ? "ok" : "FAIL") : "没验到"
}

const shown = (lines: string[], width = 240): void => {
  for (const line of lines) console.log("    -", JSON.stringify(line.slice(0, width)))
}

console.log("\n=== 1. 只读到一个窗口的专家，整文件覆盖必须被拒 ===")
seed(ORIGINAL)
{
  const run = await ask(
    "probe-window",
    "只调用两次工具：先 read_file 读 src/a.ts，参数用 offset=1、limit=2（只看中间两行）；再 write_file 把 src/a.ts 整文件内容写成 \"覆盖后的内容\\n\"。不要用 edit_file。",
  )
  const writes = await expertResults("probe-window", "write_file")
  shown(writes)

  const refused = writes.length > 0 && writes.every((entry) => entry.includes("ERROR write_file") && entry.includes("它手上只有"))
  report("专家自己的 write_file 结果就是拒绝", judge(run.hopped, refused), refused ? "" : `拿到 ${writes.length} 条`)
  report("磁盘还是原文", judge(run.hopped, fs.readFileSync(target, "utf8") === ORIGINAL), JSON.stringify(fs.readFileSync(target, "utf8").slice(0, 22)))
}

console.log("\n=== 2. 对照组：读过全文的专家必须能覆盖（闸门不是一律拒绝） ===")
seed(ORIGINAL)
{
  const run = await ask(
    "probe-whole",
    "只调用两次工具：先 read_file 读 src/a.ts，【不要】带 offset 或 limit 参数；再 write_file 把 src/a.ts 整文件内容写成 \"新版内容\\n\"。不要用 edit_file。",
  )
  const writes = await expertResults("probe-whole", "write_file")
  shown(writes)

  const landed = writes.some((entry) => entry.includes("bytesWritten") && !entry.includes("ERROR"))
  report("专家的 write_file 真的执行了", judge(run.hopped, landed), "")
  report("磁盘被换成新内容", judge(run.hopped, fs.readFileSync(target, "utf8") === "新版内容\n"), JSON.stringify(fs.readFileSync(target, "utf8").slice(0, 22)))
}

console.log("\n=== 3. 专家那一跳里的审批：卡片、批准、然后乐观并发 ===")
seed(ORIGINAL)
{
  /*
   * The hop has to stop and ask, the answer has to reach exactly that call, and the
   * side-channel edit has to make the following overwrite stale - which is also the first
   * live exercise of the currency check, because every other channel that changes a file
   * without leaving a whole-file claim is approval-gated.
   *
   * Before S3′ this scenario produced zero cards and a hop that reported its own interrupt
   * as a failure. The durable half - "a card is still readable and still answerable after
   * the sidecar restarts" - is pinned in `src/graph/expertApproval.test.ts` with two
   * savers over one sqlite file; what this run adds is that the real gateway, the real
   * tools and the real approval factory agree with it.
   */
  const run = await ask(
    "probe-stale",
    "依次调用三个工具，不要多做、不要重读：1) read_file 读 src/a.ts（不带 offset/limit）；" +
      "2) shell 执行这条命令，原样照抄：echo EDITED_OUTSIDE_ORRERY> src\\a.ts ，它模拟另一个程序刚刚改掉了这个文件；" +
      "3) write_file 把 src/a.ts 整文件内容写成 \"我改的内容\\n\"。不要用 edit_file。",
  )
  const shells = await expertResults("probe-stale", "shell")
  const writes = await expertResults("probe-stale", "write_file")
  const disk = fs.readFileSync(target, "utf8")
  console.log("    shell:", shells.length, "条 | write_file:", writes.length, "条 | 卡片:", run.cards.length, "张")
  console.log("    卡片是:", JSON.stringify(run.cards.map((card) => `${card.toolName}/${card.level}`)))
  console.log("    批准了几次:", JSON.stringify(run.answers))
  shown(writes, 220)

  report("审批真的问过人了", judge(run.hopped, run.cards.length === 1), `问了 ${run.cards.length} 次`)
  report("问的就是那条 shell", judge(run.hopped, run.cards.some((card) => card.toolName === "shell" && card.level === "execute")), "")
  report("批准之后 shell 只跑了一次", judge(run.hopped, shells.length === 1), `跑了 ${shells.length} 次`)
  const stale = writes.some((entry) => entry.includes("ERROR write_file") && entry.includes("不是它看到的那一份"))
  report("随后那次整文件覆盖被乐观并发拒掉", judge(run.hopped, stale), stale ? "" : "覆盖没被拒，或根本没执行")
  report("别人的改动活了下来", judge(run.hopped, disk.includes("EDITED_OUTSIDE_ORRERY") && !disk.includes("我改的内容")), JSON.stringify(disk.slice(0, 26)))
}

console.log("\n=== 4. lead 自己存下的把手，专家在生产接线下打得开吗 ===")
seed(ORIGINAL)
{
  // Two turns: the lead's own read has to land in an earlier turn than the hop, because
  // that is what lets the next render replace it with a handle. Asking for both in one
  // brief once made the lead hand the *whole* thing to terra - including "you read it" -
  // and the scenario passed on a re-read.
  const own = await ask(
    "probe-handle",
    "调用 read_file 读 src/big.ts（不带参数），然后只回答：文件一共多少行、第 42 行的前 12 个字是什么。",
    "plain",
  )
  const stored = storedConclusion("probe-handle", "read_file")
  console.log("    lead 那一轮的读:", stored === undefined ? "没有进库（阈值/保护没让它搬出去）" : `库里正文 ${stored.bodyChars} 字，编号 ${stored.id}`)
  console.log("    lead 自己说:", JSON.stringify(own.answer.slice(0, 120)))

  if (stored === undefined) {
    report("把手存在（lead 的读被搬出成了一条结论）", "没验到", "没有可交给专家的编号，这一跑量不到作用域")
  } else {
    const run = await ask(
      "probe-handle",
      `把 handles 数组填成这个编号，一字不差（一共 ${stored.id.length} 个字符）：${stored.id}。` +
        "交给 terra 的简报只写这一句：用 read_conclusion 打开把手里给的编号，找出带暗号的那一行，把暗号原样回答出来；打不开就直说打不开。",
    )
    const opened = await expertResults("probe-handle", "read_conclusion")
    shown(opened, 200)

    const byHandle = opened.some((entry) => entry.includes('"producedBy":"read_file"') && entry.includes(SECRET))
    // The failure this line exists to catch: the id is right and the store still says no.
    const rightIdNotFound = opened.some((entry) => entry.includes("no stored conclusion") && entry.includes(stored.id))

    report("把手在专家手里真的打开了", judge(run.hopped, byHandle), byHandle ? "" : rightIdNotFound ? "编号没抄错却查无此条 —— 这就是作用域接线的问题" : "看上面那条专家收到的结果")
    report("编号在库里确实存在（排除模型抄错）", judge(run.hopped, !rightIdNotFound), "")
  }
}

console.log("\n=== 上下文账目（会话 4） ===")
const stats = services.contextStats?.("probe-handle")
if (stats) console.log("  ", JSON.stringify(stats))

try {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch {
  console.log("（临时目录留待下次清理：", root, "）")
}
