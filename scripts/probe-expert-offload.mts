/*
 * What expert offload actually saves, measured on a real gateway.
 *
 * §8.3 left this open on purpose: `ORRERY_AGENT_OFFLOAD` was built with its cost measured
 * in unit tests, but the *benefit* had only ever been argued. This answers it with the
 * number that matters - the gateway's own `usage_metadata.input_tokens` for each model call
 * the expert made - rather than with the harness's estimate. The estimate decides
 * eligibility and is never quotable in the model's units (`context/tokens.ts` says so); the
 * billed prompt tokens are what a person pays for.
 *
 * Three arms, one process, same corpus and same brief:
 *   A  the knob unset  (today's production behaviour: the expert sees its reads verbatim)
 *   B  the knob =1     (the expert's view may evict, protection still on, distiller on)
 *   C  the knob =1 with ORRERY_DISTILL=0 (eviction alone, without the summary calls it
 *      triggers - one model call per offloaded entry, charged to no curve this file reads)
 *
 * Why the comparison is made at a matched position rather than on totals: the same brief
 * produced 8 expert calls in one sample and 10 in another, and the first version of this
 * print therefore reported arm B as "36% more expensive" - an artifact of counting more
 * work, not of eviction. Prompt size is a function of how much history the view still
 * holds, so each call is recorded against the number of tool results in front of it.
 *
 * The brief is built to contain repeat reads, because that is where savings live while
 * `ORRERY_OFFLOAD_PROTECT` is on: the newest view of a file is never evicted, so only an
 * earlier copy of the same bytes can go. A run that read six files once would legitimately
 * report a saving of zero, and reading that as "offload does not help" would be the
 * instrument's error, not the feature's.
 *
 * What is deliberately not in these numbers: writes (the read-only shape is what a recon
 * hop is, and a refused overwrite would change the task mid-run). The reviewer row stays in
 * the team file because `loadTeam` refuses a collaboration with none - and the first version
 * of this probe discovered that the hard way, silently running with `team.enabled: false`
 * while the lead went off to read the six files itself and both arms recorded zero expert
 * calls. It costs nothing here: the gate's `ready` reads the ledger of written artifacts,
 * and a read-only hop leaves that empty, so no review or re-check model call is made.
 *
 * Usage:
 *   pnpm --filter @orrery/harness exec tsx ../../scripts/probe-expert-offload.mts
 * Needs DEEPSEEK_API_KEY in the repo's .env. It spends real calls (roughly 2 x 10).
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

const BRIEF =
  "侦察任务，只读不写。按顺序做：\n" +
  `1. 用 read_file 依次完整读取 src/f1.ts 到 src/f6.ts 这 6 个文件（一次一个调用，都不要带 limit）。\n` +
  "2. 然后把 src/f2.ts、src/f4.ts、src/f6.ts 这三个文件**再各读一遍**（同样不带 limit）。\n" +
  "3. 最后用不超过 120 字报告：这 6 个文件里出现的代号，逐个列出。"

loadDotEnv()
if (!process.env.DEEPSEEK_API_KEY) {
  console.log("需要 .env 里的 DEEPSEEK_API_KEY")
  process.exit(1)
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
  state: { bodiesWithCodeword: number; toolChars: number; markers: number }
  stats: Record<string, unknown>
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

async function run(label: string, agentOffload: boolean, distill = true): Promise<RunResult> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `orrery-agent-offload-${label.toLowerCase()}-`)))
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
  // The production dials, lowered so a six-file hop actually clears eligibility.
  process.env.ORRERY_OFFLOAD_THRESHOLD = "150"
  process.env.ORRERY_OFFLOAD_LIVE_WINDOW = "0"
  delete process.env.ORRERY_OFFLOAD_PROTECT
  if (agentOffload) process.env.ORRERY_AGENT_OFFLOAD = "1"
  else delete process.env.ORRERY_AGENT_OFFLOAD
  /*
   * Arm C exists because of what arms A and B showed: every entry an expert offloads is
   * also an entry the distiller is asked to summarise, one call per entry
   * (`context/distiller.ts`), charged to neither the expert's nor the lead's series. Sample
   * 1 recorded `distilled: 3` in B and 0 in A, so B's saving of ~2,000 input tokens was
   * sitting next to an unmeasured bill of roughly the same size. C turns distillation off,
   * which is the only way to see what eviction alone buys.
   */
  if (distill) delete process.env.ORRERY_DISTILL
  else process.env.ORRERY_DISTILL = "0"

  const team = defaultTeam()
  team.enabled = true
  team.lead.model = null
  for (const expert of team.experts) {
    expert.model = { provider: "deepseek", model: "deepseek-v4-flash" }
    /*
     * Terra is read-only, and the reviewer stays configured but never runs: the gate's
     * `ready` reads the ledger of *written artifacts*, and a read-only hop leaves it empty,
     * so no review model call enters these numbers. Keeping the reviewer row is not
     * decoration - `loadTeam` refuses a team with none, and a refused team is what the
     * first version of this probe silently measured (it printed `team.enabled: false` and
     * the lead went off and read the files itself, so both arms recorded zero expert
     * calls). The triggers are left as the defaults define them for the same reason.
     */
    expert.enabled = expert.id === "terra" || expert.triggers.beforeDelivery
    if (expert.id === "terra") expert.capabilities = ["read_file", "read_conclusion", "search_conclusions"]
    else if (expert.triggers.beforeDelivery) expert.capabilities = ["read_file"]
    else expert.capabilities = []
  }
  fs.writeFileSync(teamFilePath(dataDir), JSON.stringify(team, null, 2), "utf8")

  const threadId = `aoff-${label.toLowerCase()}-${Date.now()}`
  const services = tryCreateHarness(readConfig())
  const lead = services.lead
  if (lead === undefined) throw new Error("lead 不可用，检查 key")

  let request: { threadId: string; prompt: string; resume?: unknown } = {
    threadId,
    prompt: `调用 delegate 把这活儿交给 terra，brief 一字不改地使用下面这段，拿到 terra 的结果后不要再调用任何工具，直接把 terra 报上来的代号列出来。\n\n【brief】\n${BRIEF}`,
  }

  const texts: string[] = []
  for (let round = 0; round < 8; round += 1) {
    const pending: Array<{ id?: string; metadata?: unknown }> = []
    for await (const event of lead(request)) {
      if (event.kind === "text") texts.push(event.delta)
      else if (event.kind === "interrupt") pending.push(event.interrupt)
    }
    if (pending.length === 0) break
    // Read-only tools should not ask; if something did, answer and keep going so the hop
    // is not truncated - a truncated run would report savings it never earned.
    const card = pending[0] ?? {}
    request = { threadId, prompt: "", resume: { [card.id as string]: answerApproval(card) } }
  }

  const result = await inspect(root, dataDir, threadId, label, texts.join(""))
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch {
    console.log(`（${label} 的临时目录留待清理：${root}）`)
  }
  return result
}

/** Reads the expert's own thread out of the checkpoint file, the way the replay path does. */
async function inspect(root: string, dataDir: string, threadId: string, label: string, answer: string): Promise<RunResult> {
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
   * The expert's checkpoints live under `thread = <会话>#<agent>` with a *non-empty*
   * namespace (`expert:<task uuid>`, because the hop is a hand-invoked nested graph), and
   * the lead writes under several `lead:<uuid>` namespaces too. Matching `thread|ns` with
   * an empty ns - the first version here - found nothing and reported zero expert calls for
   * a hop that had plainly run: the decoding was wrong, not the product. Select by thread
   * and take the greatest checkpoint id.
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
    // The curve, not the total. Two runs of the same brief make a different number of
    // model calls (sample 2: 8 and 10), so summing input tokens across runs compares
    // different amounts of work - the first version of this print called arm B "36% more
    // expensive" purely because it ran twice more. Prompt size is a function of how much
    // history has accumulated, so that is what each call is recorded against.
    const curve: Array<{ toolResults: number; input: number; output: number }> = []
    let seenToolResults = 0
    for (const message of messages) {
      if (isKind(message, "tool")) seenToolResults += 1
      if (!isKind(message, "ai")) continue
      const usage = (message as { usage_metadata?: { input_tokens?: number; output_tokens?: number } }).usage_metadata
      curve.push({
        toolResults: seenToolResults,
        input: usage?.input_tokens ?? -1,
        output: usage?.output_tokens ?? 0,
      })
    }

    const ai = messages.filter((message) => isKind(message, "ai")) as Array<{
      usage_metadata?: { input_tokens?: number; output_tokens?: number }
      content?: unknown
    }>
    const tool = messages.filter((m) => (m as { getType?: () => string }).getType?.() === "tool") as Array<{ content?: unknown }>
    const text = tool.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))).join("\n")

    return {
      calls: ai.length,
      curve,
      inputs: ai.map((m) => m.usage_metadata?.input_tokens ?? -1),
      outputs: ai.reduce((sum, m) => sum + (m.usage_metadata?.output_tokens ?? 0), 0),
      // Not a savings counter, a *state* counter. Offload reshapes the prompt and never the
      // recorded history, so the checkpointed tool results still carry the bodies: the
      // marker count has to read zero in BOTH arms, and the codewords have to be present.
      // A marker found in the state would mean the run rewrote its own transcript, which is
      // the thing §9.1 forbids and which no unit test can see on a real gateway.
      bodiesWithCodeword: WORDS.filter((word) => text.includes(word)).length,
      toolChars: text.length,
      markers: (text.match(/\[offloaded #/g) ?? []).length + (text.match(/\[已去重 #/g) ?? []).length,
      finalText: ((ai.at(-1) as unknown as { content?: unknown })?.content ?? "") as string,
    }
  }

  const expert = await usageOf(`${threadId}#terra`)
  const lead = await usageOf(threadId)

  const store = ContextStore.fromFilePath(path.join(dataDir, "context.sqlite"))
  const stats = store.stats(threadId) as unknown as Record<string, unknown>
  const storedByProducer: Record<string, number> = {}
  for (const hit of [...store.search({ threadId, producer: "lead" }), ...store.search({ threadId, producer: "terra" })]) {
    storedByProducer[hit.producer] = (storedByProducer[hit.producer] ?? 0) + 1
  }
  store.close()
  reader.db.close()

  const threadRows = [...newest.keys()].filter((key) => key.startsWith(threadId)).map((key) => key.slice(threadId.length))

  return {
    label,
    expertCalls: expert?.calls ?? 0,
    expertInputTokens: expert?.inputs ?? [],
    expertCurve: expert?.curve ?? [],
    expertOutputTokens: expert?.outputs ?? 0,
    leadCalls: lead?.calls ?? 0,
    leadInputTokens: lead?.inputs ?? [],
    state: {
      bodiesWithCodeword: expert?.bodiesWithCodeword ?? 0,
      toolChars: expert?.toolChars ?? 0,
      markers: expert?.markers ?? 0,
    },
    stats,
    storedByProducer,
    finalAnswer: answer.slice(0, 300),
    hopEnded: (expert?.calls ?? 0) > 0,
    threadRows,
  }
}

const a = await run("A", false)
const b = await run("B", true)
const c = await run("C", true, false)

const verdict = (name: string, ok: boolean, note = "") => console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${note ? ` - ${note}` : ""}`)
const sum = (values: number[]) => values.reduce((total, value) => total + (value < 0 ? 0 : value), 0)

/**
 * The prompt size the run paid when its state held `toolResults` tool results. Read at a
 * matched position because that is the only comparison two runs that made different numbers
 * of calls support; the totals above are for the shape of the hop, not for the saving.
 */
const atPosition = (run: RunResult, toolResults: number): number | undefined =>
  run.expertCurve.filter((point) => point.toolResults === toolResults).at(-1)?.input

const report = { a, b, c }
fs.writeFileSync(path.join(fs.realpathSync(os.tmpdir()), "orrery-expert-offload.json"), JSON.stringify(report, null, 2), "utf8")

for (const runResult of [a, b, c]) {
  console.log(
    `\n=== ${runResult.label}（OFFLOAD=${runResult.label === "A" ? "未设" : "1"}，DISTILL=${runResult.label === "C" ? "0" : "默认"}）===\n` +
      `  专家调用 ${runResult.expertCalls} 次，输入合计 ${sum(runResult.expertInputTokens)}，输出 ${runResult.expertOutputTokens}\n` +
      `  曲线（攒到的工具结果数 → 该次调用的输入 token）：${JSON.stringify(runResult.expertCurve.map((point) => [point.toolResults, point.input]))}\n` +
      `  lead 调用 ${runResult.leadCalls} 次，输入合计 ${sum(runResult.leadInputTokens)}\n` +
      `  专家 state 里仍是全文的工具结果：${runResult.state.toolChars} 字符，命中代号 ${runResult.state.bodiesWithCodeword}/6，state 里出现的 marker ${runResult.state.markers} 条\n` +
      `  存储账目：${JSON.stringify(runResult.stats)}\n` +
      `  条目按 producer：${JSON.stringify(runResult.storedByProducer)}\n` +
      `  lead 收尾：${JSON.stringify(runResult.finalAnswer.slice(0, 110))}`,
  )
}

// The deepest position every arm reached, which is where the saving is largest and the
// comparison least hand-made.
const positions = [a, b, c].map((run) => Math.max(0, ...run.expertCurve.map((point) => point.toolResults)))
const shared = Math.min(...positions)
const base = atPosition(a, shared)
const withB = atPosition(b, shared)
const withC = atPosition(c, shared)

console.log("\n=== 判定 ===")
verdict("三跑都真跑完了专家那一跳", a.expertCalls > 0 && b.expertCalls > 0 && c.expertCalls > 0, `A ${a.expertCalls} / B ${b.expertCalls} / C ${c.expertCalls} 次`)
verdict(
  "网关报的每个数字都是真的（没有 -1）",
  [a, b, c].every((run) => run.expertCurve.every((point) => point.input >= 0)),
  `各跑到 ${shared} 条工具结果时的输入：A=${String(base)} B=${String(withB)} C=${String(withC)}`,
)
verdict("B 与 C 真的搬出了东西，A 没有", Number(b.stats.offloaded) > 0 && Number(c.stats.offloaded) > 0 && Number(a.stats.offloaded) === 0, `offloaded A=${String(a.stats.offloaded)} B=${String(b.stats.offloaded)} C=${String(c.stats.offloaded)}`)
verdict(
  "三跑的 state 都还是原文（offload 只改视图，没改历史）",
  [a, b, c].every((run) => run.state.markers === 0 && run.state.bodiesWithCodeword === 6),
  JSON.stringify([a.state, b.state, c.state]),
)
verdict(
  `同一攒到 ${shared} 条工具结果的位置上，B 与 C 的 prompt 都低于 A`,
  base !== undefined && withB !== undefined && withC !== undefined && withB < base && withC < base,
  base !== undefined && withB !== undefined && withC !== undefined
    ? `A=${base} → B=${withB}（省 ${base - withB}，${Math.round(((base - withB) / base) * 100)}%）、C=${withC}（省 ${base - withC}，${Math.round(((base - withC) / base) * 100)}%）`
    : "没找到共同位置，不可比",
)
verdict(
  "蒸馏那笔账看得见：B 有 distilled 条目，C 关掉了",
  Number(b.stats.distilled) > 0 && Number(c.stats.distilled) === 0,
  `distilled A=${String(a.stats.distilled)} B=${String(b.stats.distilled)} C=${String(c.stats.distilled)}`,
)

/*
 * The bill itself, now that the harness can say what it cost. These are the provider's
 * figures (`usage_metadata` on the distiller's reply, written to `context_events`), not the
 * character heuristic - which is the only reason a net number is quotable at all.
 */
const bill = (run: RunResult) => ({
  calls: Number(run.stats.distillCalls ?? 0),
  input: Number(run.stats.distillInputTokens ?? 0),
  unreported: Number(run.stats.distillUnreported ?? 0),
})
console.log(
  `\n  蒸馏账单（网关报的）：A=${JSON.stringify(bill(a))} B=${JSON.stringify(bill(b))} C=${JSON.stringify(bill(c))}\n` +
    `  参考：这一趟的输入总量（专家 + lead + 蒸馏，网关口径）A=${sum(a.expertInputTokens) + sum(a.leadInputTokens) + bill(a).input}` +
    ` B=${sum(b.expertInputTokens) + sum(b.leadInputTokens) + bill(b).input}` +
    ` C=${sum(c.expertInputTokens) + sum(c.leadInputTokens) + bill(c).input}` +
    `——但三跑分别发了 ${a.expertCalls}/${b.expertCalls}/${c.expertCalls} 次专家调用，总量混着"跑了多久"，所以它只是参考，不是收益。`,
)

/*
 * The question the run can actually answer: eviction makes every *later* call cheaper, and
 * distillation is paid *once per offloaded entry*. So the honest figure is not a total but a
 * break-even - how many further calls at the saving this run measured does a bill of
 * `bill(b).input` need? Read it as "the arm that distills needs N more turns of this size to
 * be worth it", and as no justification at all for a hop that ends now.
 */
const savingAtEnd = base !== undefined && withB !== undefined ? base - withB : 0
const breakEven = savingAtEnd > 0 ? Math.ceil(bill(b).input / savingAtEnd) : Number.NaN
console.log(
  `  同一位置上每次调用省 ${savingAtEnd} token，蒸馏这一趟共花 ${bill(b).input} token` +
    `（未报数 ${bill(b).unreported} 次）→ 大约 ${Number.isNaN(breakEven) ? "不可算" : `${breakEven} 次同等大小的后续调用`} 才回本。`,
)

// The read-set control, stated for what it is: equal bytes read is what makes the
// matched-position delta about the view rather than about the task. It does NOT make the
// totals comparable - different numbers of calls re-send the same state a different number
// of times - which is the mistake the first version of this line made.
verdict(
  "三跑读过的东西相同，所以同一位置上的差值就是视图的差值",
  a.state.toolChars === b.state.toolChars && a.state.toolChars === c.state.toolChars && a.state.bodiesWithCodeword === 6,
  `工具结果正文各 ${a.state.toolChars}/${b.state.toolChars}/${c.state.toolChars} 字符`,
)
console.log(
  `  估算口径对照：tokensSaved(估算) B=${String(b.stats.tokensSaved)} C=${String(c.stats.tokensSaved)}，解引用 B=${String(b.stats.dereferences)} C=${String(c.stats.dereferences)}，盲写 B=${String(b.stats.blindWrites)} C=${String(c.stats.blindWrites)}。\n` +
    `  调用次数 A=${a.expertCalls} / B=${b.expertCalls} / C=${c.expertCalls}：所以总和只在说明这一跳跑了多久时用，省了多少只看上面同一位置的比较。`,
)
console.log(
  "\n=== 这组数字说明不了什么 ===\n" +
    "  - 样本是每档 1 跑，读法由模型决定；同一份 brief 出现过 8 次和 10 次调用两种走法，所以逐次那一行看的是同一位置上的 prompt，总账另附上面那行。\n" +
    "  - 蒸馏的 token 已经进总账（网关口径），但只有 provider 报了数才报得出；`distillUnreported` 不为 0 就说明那一档的总账是下限而不是准数。\n" +
    "  - 省的量级由**重复读的比例**决定：保护开关开着时，只有同一文件的前一份观测会被换掉，一次性读很多不同文件的 hop 省不到东西。\n" +
    "  - 专家那一跳之外还有 lead 自己的读取，那一侧的搬出同样会触发蒸馏；这里的三档只把专家那一跳的开关拨来拨去。",
)
