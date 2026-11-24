/*
 * What offload costs, and what it saves - measured on a real gateway, per agent.
 *
 * §8.3 left this open on purpose: the knobs were built with their *cost* pinned by tests
 * and their *benefit* only argued. This answers with the number that matters - the
 * gateway's own `usage_metadata.input_tokens` for each model call - rather than with the
 * harness's estimate, which decides eligibility and must never be quoted in the model's
 * units (`context/tokens.ts` says so).
 *
 * Default mode - three arms over the same corpus and brief, with the work delegated:
 *   A  `ORRERY_AGENT_OFFLOAD` unset  (today's production behaviour: expert sees verbatim)
 *   B  the knob =1                   (expert's view may evict, protection still on)
 *   C  the knob =1, `ORRERY_DISTILL=0` (eviction alone, without the summary calls it causes)
 *
 * `--lead` mode - two arms, collaboration switched off so the lead does the same reads
 * itself. It exists because the bill used to be one mixed number: the store is keyed by
 * conversation, so lead-side and expert-side distillation landed in the same total, and
 * `distillBy` is what makes "which knob would cut this" answerable at all.
 *   L1  production dials (`ORRERY_OFFLOAD_*` unset) - what an operator gets by default
 *   L2  threshold 150 / live window 0 - the same task with the lead's own eviction turned up
 *
 * Why comparisons are made at a matched position rather than on totals: the identical brief
 * produced 10, 3 and 10 expert calls across samples. Summing compares different amounts of
 * work - an earlier version of this file reported arm B as "36% more expensive" for exactly
 * that reason. Prompt size is a function of how much history the view still holds, so every
 * call is recorded against the number of tool results in front of it.
 *
 * What is deliberately out: writes (a refused overwrite would change the task mid-run; the
 * write-guard consequence of eviction is pinned in `team/runtime.test.ts`), and the
 * reviewer row, which stays configured because `loadTeam` refuses a collaboration without
 * one and costs nothing here - the gate arms only on written artifacts.
 *
 * Usage:
 *   pnpm --filter @orrery/harness exec tsx ../../scripts/probe-expert-offload.mts
 *   pnpm --filter @orrery/harness exec tsx ../../scripts/probe-expert-offload.mts --lead
 * Needs DEEPSEEK_API_KEY in the repo's .env. Default mode spends roughly 3 x 12 calls,
 * `--lead` roughly 2 x 12.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ContextStore } from "../packages/harness/src/context/store"
import { loadDotEnv, readConfig } from "../packages/harness/src/config"
import { NodeSqliteSaver } from "../packages/harness/src/persistence/checkpointer"
import { tryCreateHarness } from "../packages/harness/src/graph/bootstrap"
import { teamFilePath } from "../packages/harness/src/team/config"
import { defaultTeam } from "../packages/shared/src/team"
import { answerApproval } from "./probe-approval.mts"

const WORDS = ["ORBITE-7741", "NEBULA-2210", "QUARTZ-9033", "VESSEL-4417", "TUNDRA-6620", "AXIOM-1187"]

const READ_STEPS =
  "1. 用 read_file 依次完整读取 src/f1.ts 到 src/f6.ts 这 6 个文件（一次一个调用，都不要带 limit）。\n" +
  "2. 然后把 src/f2.ts、src/f4.ts、src/f6.ts 这三个文件**再各读一遍**（同样不带 limit）。\n" +
  "3. 最后用不超过 120 字报告：这 6 个文件里出现的代号，逐个列出。"

const BRIEF = `侦察任务，只读不写。按顺序做：\n${READ_STEPS}`

/** The lead does the same work itself, with no team to hand it to. */
const LEAD_PROMPT = `这个任务你自己做，不要委派（今天也没有可委派的团队）。只读不写。按顺序做：\n${READ_STEPS}`

const leadMode = process.argv.includes("--lead")

loadDotEnv()
if (!process.env.DEEPSEEK_API_KEY) {
  console.log("需要 .env 里的 DEEPSEEK_API_KEY")
  process.exit(1)
}

interface Spend {
  calls: number
  input: number
  unreported: number
}

type RunResult = {
  label: string
  expertCalls: number
  expertInputTokens: number[]
  /** Prompt size against accumulated tool results - the only comparison two unequal runs support. */
  expertCurve: Array<{ toolResults: number; input: number; output: number }>
  expertOutputTokens: number
  leadCalls: number
  leadInputTokens: number[]
  /** Whose view the curve above belongs to, so the printed table cannot lie about it. */
  subject: string
  state: { bodiesWithCodeword: number; toolChars: number; markers: number }
  stats: Record<string, unknown>
  spend: Spend
  byProducer: Array<{ producer: string; calls: number; inputTokens: number; unreported: number }>
  storedByProducer: Record<string, number>
  finalAnswer: string
  hopEnded: boolean
  threadRows: string[]
}

function corpus(dir: string): void {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true })
  for (const [index, codeword] of WORDS.entries()) {
    const filler = Array.from(
      { length: 26 },
      (_, line) => `line ${line}: the quick brown fox jumps over the lazy dog while index ${index} keeps counting`,
    ).join("\n")
    // Each file opens with a distinct sentence so a mechanical summary cannot look like
    // another file's, and the codeword sits in the middle where a window read would miss it.
    fs.writeFileSync(
      path.join(dir, "src", `f${index + 1}.ts`),
      `// 文件 ${index + 1}：侦察样本，共 40 行\n${filler.slice(0, 700)}\nexport const CODEWORD = "${codeword}"\n${filler.slice(700)}\n`,
      "utf8",
    )
  }
}

interface ArmConfig {
  label: string
  /** expert: the knob under test. lead: whether the lead's dials are lowered. */
  offload: boolean
  distill: boolean
}

async function run(arm: ArmConfig): Promise<RunResult> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `orrery-offload-${arm.label.toLowerCase()}-`)))
  const workspace = path.join(root, "ws")
  const dataDir = path.join(root, "data")
  corpus(workspace)
  fs.mkdirSync(dataDir, { recursive: true })

  process.env.ORRERY_WORKSPACE = workspace
  process.env.ORRERY_DATA_DIR = dataDir
  process.env.ORRERY_PROVIDER = "deepseek"
  process.env.ORRERY_MODEL = "deepseek-v4-flash"
  process.env.ORRERY_MOA = "0"
  process.env.ORRERY_MODEL_TOOL_CALLING = "1"
  delete process.env.ORRERY_AGENT_OFFLOAD
  delete process.env.ORRERY_DISTILL
  delete process.env.ORRERY_OFFLOAD_PROTECT

  if (leadMode) {
    // L1 leaves `ORRERY_OFFLOAD_*` unset on purpose - that is what an operator who never
    // touched the dials runs, and quoting a saving measured at threshold 150 as if it were
    // the default would be the instrument's error, not the product's.
    if (arm.offload) {
      process.env.ORRERY_OFFLOAD_THRESHOLD = "150"
      process.env.ORRERY_OFFLOAD_LIVE_WINDOW = "0"
    } else {
      delete process.env.ORRERY_OFFLOAD_THRESHOLD
      delete process.env.ORRERY_OFFLOAD_LIVE_WINDOW
    }
  } else {
    // The expert arms: the shared dials stay low in every arm so the only variable is
    // whose view is allowed to evict.
    process.env.ORRERY_OFFLOAD_THRESHOLD = "150"
    process.env.ORRERY_OFFLOAD_LIVE_WINDOW = "0"
    if (arm.offload) process.env.ORRERY_AGENT_OFFLOAD = "1"
  }

  /*
   * Arm C exists because of what arms A and B showed: every entry an agent offloads is also
   * an entry the distiller is asked to summarise, one model call per entry, charged to no
   * prompt curve anyone is reading. C turns it off, which is the only way to see what
   * eviction alone buys.
   */
  if (!arm.distill) process.env.ORRERY_DISTILL = "0"

  const team = defaultTeam()
  team.enabled = !leadMode
  team.lead.model = null
  for (const expert of team.experts) {
    expert.model = { provider: "deepseek", model: "deepseek-v4-flash" }
    expert.enabled = !leadMode && (expert.id === "terra" || expert.triggers.beforeDelivery)
    if (expert.id === "terra") expert.capabilities = ["read_file", "read_conclusion", "search_conclusions"]
    else if (expert.triggers.beforeDelivery) expert.capabilities = ["read_file"]
    else expert.capabilities = []
  }
  fs.writeFileSync(teamFilePath(dataDir), JSON.stringify(team, null, 2), "utf8")

  const threadId = `off-${arm.label.toLowerCase()}-${Date.now()}`
  const services = tryCreateHarness(readConfig())
  // `null` and `undefined` are both on this type, and the old guard checked one: a run
  // without a usable lead then died on "lead is not a function" instead of saying which
  // credential was missing - the kind of failure that reads like a bug in the thing being
  // measured.
  if (services.lead === undefined || services.lead === null) {
    throw new Error(`${arm.label}: lead 不可用（检查 .env 的 key 与 provider/model）`)
  }
  const lead = services.lead

  const prompt = leadMode
    ? LEAD_PROMPT
    : `调用 delegate 把这活儿交给 terra，brief 一字不改地使用下面这段，拿到 terra 的结果后不要再调用任何工具，直接把 terra 报上来的代号列出来。\n\n【brief】\n${BRIEF}`

  let request: { threadId: string; prompt: string; resume?: unknown } = { threadId, prompt }

  const texts: string[] = []
  for (let round = 0; round < 8; round += 1) {
    const pending: Array<{ id?: string; metadata?: unknown }> = []
    for await (const event of lead(request)) {
      if (event.kind === "text") texts.push(event.delta)
      else if (event.kind === "interrupt") pending.push(event.interrupt)
    }
    if (pending.length === 0) break
    // Read-only tools should not ask; if something did, answer and keep going so the work
    // is not truncated - a truncated run would report savings it never earned.
    const card = pending[0] ?? {}
    request = { threadId, prompt: "", resume: { [card.id as string]: answerApproval(card) } }
  }

  const result = await inspect(dataDir, root, threadId, arm.label, texts.join(""))
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    console.log(`（${arm.label} 的临时目录留待清理：${root}）`)
  }
  return result
}

/** Reads the run's own checkpoint file back, the way the replay path does. */
async function inspect(dataDir: string, root: string, threadId: string, label: string, answer: string): Promise<RunResult> {
  const file = path.join(dataDir, "checkpoints.sqlite")
  const reader = NodeSqliteSaver.fromFilePath(file, root) as unknown as {
    db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] }; close: () => void }
    serde: { loadsTyped: (type: string | undefined, blob: Uint8Array) => Promise<unknown> }
  }

  type Row = { thread_id: string; checkpoint_ns: string; checkpoint_id: string; type: string; checkpoint: Uint8Array }
  const rows = reader.db
    .prepare("select thread_id, checkpoint_ns, checkpoint_id, type, checkpoint from checkpoints")
    .all() as unknown as Row[]

  const newest = new Map<string, Row>()
  for (const row of rows) {
    const key = `${row.thread_id}|${row.checkpoint_ns}`
    const before = newest.get(key)
    if (before === undefined || row.checkpoint_id > before.checkpoint_id) newest.set(key, row)
  }

  /*
   * Select by thread and take the greatest checkpoint id. The expert's rows live under
   * `thread = <会话>#<agent>` with a *non-empty* namespace (`expert:<task uuid>`, the hop
   * being a hand-invoked nested graph) and the lead writes under several `lead:<uuid>`
   * namespaces too - matching on an empty ns, as the first version did, found nothing and
   * reported zero calls for a hop that had plainly run.
   */
  const usageOf = async (wantedThread: string) => {
    const candidates = [...newest.entries()].filter(([key]) => key.split("|")[0] === wantedThread)
    if (candidates.length === 0) return null
    candidates.sort((x, y) => (x[1].checkpoint_id < y[1].checkpoint_id ? 1 : -1))
    const entry = candidates[0]
    const checkpoint = (await reader.serde.loadsTyped(entry[1].type, entry[1].checkpoint)) as {
      channel_values?: { messages?: unknown[] }
    }
    const messages = checkpoint.channel_values?.messages ?? []
    const isKind = (message: unknown, kind: string) => (message as { getType?: () => string }).getType?.() === kind

    const curve: Array<{ toolResults: number; input: number; output: number }> = []
    let seenToolResults = 0
    for (const message of messages) {
      if (isKind(message, "tool")) seenToolResults += 1
      if (!isKind(message, "ai")) continue
      const usage = (message as { usage_metadata?: { input_tokens?: number; output_tokens?: number } }).usage_metadata
      curve.push({ toolResults: seenToolResults, input: usage?.input_tokens ?? -1, output: usage?.output_tokens ?? 0 })
    }

    const ai = messages.filter((message) => isKind(message, "ai")) as Array<{
      usage_metadata?: { input_tokens?: number; output_tokens?: number }
      content?: unknown
    }>
    const tool = messages.filter((message) => isKind(message, "tool")) as Array<{ content?: unknown }>
    const text = tool.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))).join("\n")

    return {
      calls: ai.length,
      curve,
      inputs: ai.map((m) => m.usage_metadata?.input_tokens ?? -1),
      outputs: ai.reduce((total, m) => total + (m.usage_metadata?.output_tokens ?? 0), 0),
      /*
       * Not a savings counter, a *state* counter. Offload reshapes the prompt and never the
       * recorded history, so the checkpointed tool results still carry the bodies: the
       * marker count has to read zero in every arm and the codewords have to be present. A
       * marker found in the state would mean the run rewrote its own transcript, which is
       * the thing §9.1 forbids and no unit test can see on a real provider.
       */
      bodiesWithCodeword: WORDS.filter((word) => text.includes(word)).length,
      toolChars: text.length,
      markers: (text.match(/\[offloaded #/g) ?? []).length + (text.match(/\[已去重 #/g) ?? []).length,
    }
  }

  const expert = leadMode ? null : await usageOf(`${threadId}#terra`)
  const leadRun = await usageOf(threadId)
  // In `--lead` mode the subject under test *is* the lead's thread; reporting its curve as
  // "the expert's" would be a label that misdescribes the number it sits next to.
  const subject = expert ?? leadRun

  const store = ContextStore.fromFilePath(path.join(dataDir, "context.sqlite"))
  const stats = store.stats(threadId)
  const spend: Spend = {
    calls: stats.distillCalls,
    input: stats.distillInputTokens,
    unreported: stats.distillUnreported,
  }
  const byProducer = stats.distillBy.map((row) => ({
    producer: row.producer,
    calls: row.calls,
    inputTokens: row.inputTokens,
    unreported: row.unreported,
  }))
  const storedByProducer: Record<string, number> = {}
  for (const row of stats.distillBy) storedByProducer[row.producer] = row.calls
  store.close()
  reader.db.close()

  const threadRows = [...newest.keys()].filter((key) => key.startsWith(threadId)).map((key) => key.slice(threadId.length))

  return {
    label,
    subject: leadMode ? "lead" : "terra",
    expertCalls: subject?.calls ?? 0,
    expertInputTokens: subject?.inputs ?? [],
    expertCurve: subject?.curve ?? [],
    expertOutputTokens: subject?.outputs ?? 0,
    leadCalls: leadRun?.calls ?? 0,
    leadInputTokens: leadRun?.inputs ?? [],
    state: {
      bodiesWithCodeword: subject?.bodiesWithCodeword ?? 0,
      toolChars: subject?.toolChars ?? 0,
      markers: subject?.markers ?? 0,
    },
    stats: stats as unknown as Record<string, unknown>,
    spend,
    byProducer,
    storedByProducer,
    finalAnswer: answer.slice(0, 300),
    hopEnded: (subject?.calls ?? 0) > 0,
    threadRows,
  }
}

const arms: ArmConfig[] = leadMode
  ? [
      { label: "L1", offload: false, distill: true },
      { label: "L2", offload: true, distill: true },
    ]
  : [
      { label: "A", offload: false, distill: true },
      { label: "B", offload: true, distill: true },
      { label: "C", offload: true, distill: false },
    ]

const results: RunResult[] = []
for (const arm of arms) results.push(await run(arm))

const verdict = (name: string, ok: boolean, note = "") => console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${note ? ` - ${note}` : ""}`)
const sum = (values: number[]) => values.reduce((total, value) => total + (value < 0 ? 0 : value), 0)

fs.writeFileSync(
  path.join(fs.realpathSync(os.tmpdir()), leadMode ? "orrery-lead-offload.json" : "orrery-expert-offload.json"),
  JSON.stringify(results, null, 2),
  "utf8",
)

for (const runResult of results) {
  console.log(
    `\n=== ${runResult.label}（${leadMode ? "lead 自己做" : "委托 terra"}，offload=${runResult.label === "A" || runResult.label === "L1" ? "默认" : "开"}，distill=${runResult.label === "C" ? "关" : "默认"}）===\n` +
      `  主角（${runResult.subject}）调用 ${runResult.expertCalls} 次，输入合计 ${sum(runResult.expertInputTokens)}，输出 ${runResult.expertOutputTokens}\n` +
      `  曲线（攒到的工具结果数 → 该次调用的输入 token）：${JSON.stringify(runResult.expertCurve.map((point) => [point.toolResults, point.input]))}\n` +
      `  state 里仍是全文的工具结果：${runResult.state.toolChars} 字符，命中代号 ${runResult.state.bodiesWithCodeword}/6，state 里的 marker ${runResult.state.markers} 条\n` +
      `  存储账目：${JSON.stringify(runResult.stats)}\n` +
      `  蒸馏账单按 agent：${JSON.stringify(runResult.byProducer)}\n` +
      `  主角收尾：${JSON.stringify(runResult.finalAnswer.slice(0, 110))}`,
  )
}

const [first, ...rest] = results
const positions = results.map((runResult) => Math.max(0, ...runResult.expertCurve.map((point) => point.toolResults)))
const shared = Math.min(...positions)
const atPosition = (runResult: RunResult, toolResults: number): number | undefined =>
  runResult.expertCurve.filter((point) => point.toolResults === toolResults).at(-1)?.input
const base = atPosition(first, shared)

console.log(`\n=== 判定（主角=${first.subject}，共同位置=${shared} 条工具结果）===`)
verdict("每一跑都真跑完了", results.every((runResult) => runResult.expertCalls > 0), results.map((r) => `${r.label}=${r.expertCalls} 次`).join(" "))
verdict(
  "网关报的每个数字都是真的（没有 -1）",
  results.every((runResult) => runResult.expertCurve.every((point) => point.input >= 0)),
  results.map((r) => `${r.label}=${String(atPosition(r, shared))}`).join(" "),
)
verdict(
  `除基线外每一跑都搬出了东西`,
  rest.every((r) => Number(r.stats.offloaded) > 0) && Number(first.stats.offloaded) === 0,
  results.map((r) => `${r.label} offloaded=${String(r.stats.offloaded)}`).join(" "),
)
verdict(
  "每一跑的 state 都还是原文（offload 只改视图，没改历史）",
  results.every((r) => r.state.markers === 0 && r.state.bodiesWithCodeword === 6),
  JSON.stringify(results.map((r) => r.state)),
)
for (const runResult of rest) {
  const value = atPosition(runResult, shared)
  if (base === undefined || value === undefined) continue
  console.log(
    `  ${runResult.label} 在共同位置上：${value} vs 基线 ${base}（省 ${base - value}，${Math.round(((base - value) / base) * 100)}%）；` +
      `这一跑的蒸馏账单 ${runResult.spend.calls} 次 / ${runResult.spend.input} token（未报 ${runResult.spend.unreported} 次）→ 回本约需 ` +
      (base - value > 0 ? `${Math.ceil(runResult.spend.input / (base - value))} 次同等大小的后续调用` : "不可算（没省）"),
  )
}
console.log(
  `  账单落在谁头上：${JSON.stringify(results.map((r) => ({ arm: r.label, by: r.byProducer.map((row) => `${row.producer}:${row.calls}/${row.inputTokens}`) })))}\n` +
    `  主角各自调用次数：${results.map((r) => `${r.label}=${r.expertCalls}`).join(" ")}——所以总和只当参考，收益看同一位置。`,
)
console.log(
  "\n=== 这组数字说明不了什么 ===\n" +
    "  - 每档 1 跑，读法由模型决定（同一 brief 出现过 3/8/10 次调用），所以逐次那一行看的是同一位置上的 prompt。\n" +
    "  - 账单只在 provider 报了数时才是准数；`unreported` 不为 0 就说明那一档的总账是下限。\n" +
    "  - 收益的结构上限是重复读的比例：保护开关开着时只有同一文件的前一份观测会被换掉，一次性读很多不同文件的 hop 省不到东西。\n" +
    (leadMode
      ? "  --lead 模式关着协作，所以这两跑的量全在 lead 自己身上；它和专家那三档不在同一张表里比。\n"
      : "  专家那三档的账单今天只到 `distillBy` 这一层；lead 自己的搬出用 --lead 单跑。\n") +
    "  回本点用的是同一跑的两个实测数相除，不是外推。",
)
