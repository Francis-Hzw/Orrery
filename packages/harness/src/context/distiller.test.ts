import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { AIMessage } from "@langchain/core/messages"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { ContextStore } from "./store"
import { createDistiller, distillEntry, DISTILLER_TAG } from "./distiller"

let tmpRoot: string
let store: ContextStore

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-distiller-")))
  store = ContextStore.fromFilePath(path.join(tmpRoot, "context.sqlite"))
})

afterAll(() => {
  store.close()
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

function seed(threadId: string, file: string): string {
  return store.upsert({
    threadId,
    producer: "lead",
    kind: "tool-result",
    title: `read_file path="${file}"`,
    summary: "正文约 200 行 / 6000 字符；开头：whatever",
    body: "x".repeat(6_000),
    tool: "read_file",
    argsJson: `{"path":"${file}"}`,
    resourceKey: `file:/${file}:0-all`,
    subject: `file:/${file}`,
    contentHash: `hash-${file}`,
    tokensBody: 1_500,
  }).id
}

/** Stands in for the provider; records what it was asked so cost is assertable. */
function fakeModel(
  reply: () => string | Error,
  usage?: { input_tokens: number; output_tokens: number } | null,
): { model: BaseChatModel; calls: () => number } {
  let invoked = 0
  const model = {
    invoke: async () => {
      invoked += 1
      const value = reply()
      if (value instanceof Error) throw value
      if (usage === undefined || usage === null) return new AIMessage({ content: value })

      // `total_tokens` is part of the provider's shape rather than something the harness
      // adds, so the fake fills it the way a real reply would.
      return new AIMessage({
        content: value,
        usage_metadata: { ...usage, total_tokens: usage.input_tokens + usage.output_tokens },
      })
    },
  } as unknown as BaseChatModel

  return { model, calls: () => invoked }
}

const entry = JSON.stringify({
  summary: "session 校验在 render 之前执行，未登录直接重定向，没有软失败路径。",
  condition: "改动 src/auth/ 下的文件时",
})

describe("the distiller's own bill", () => {
  /*
   * §9.5's live three-arm run found that one offloaded entry is one model call, charged to
   * no number anyone could read: the saving was quotable and its price was not. These
   * cases are the price, and the second one is why the field exists at all - a provider
   * that reports nothing must land in `distillUnreported`, not silently in zero, because
   * "cost nothing" and "cannot be priced" read identically in a total and mean opposite
   * things to anyone deciding whether offload is worth turning on.
   */
  it("records the provider's token figures for the call it made", async () => {
    const thread = "t-bill-measured"
    const id = seed(thread, "measured.ts")
    const { model } = fakeModel(() => entry, { input_tokens: 4213, output_tokens: 180 })

    expect(await distillEntry(model, store, thread, id, { runId: "run-1" })).toBe(true)

    expect(store.stats(thread)).toMatchObject({
      distillCalls: 1,
      distillInputTokens: 4213,
      distillOutputTokens: 180,
      distillUnreported: 0,
      distilled: 1,
    })
  })

  it("counts an unpriced call as unpriced rather than as free", async () => {
    const thread = "t-bill-unpriced"
    const id = seed(thread, "unpriced.ts")
    const { model } = fakeModel(() => entry, null)

    await distillEntry(model, store, thread, id, { runId: "run-2" })

    const stats = store.stats(thread)
    expect(stats.distillCalls).toBe(1)
    expect(stats.distillInputTokens).toBe(0)
    expect(stats.distillUnreported).toBe(1)
  })

  it("charges the call even when the answer turns out to be prose", async () => {
    const thread = "t-bill-wasted"
    const id = seed(thread, "prose.ts")
    const { model } = fakeModel(() => "这段输出讲的是一个登录流程。", { input_tokens: 3900, output_tokens: 40 })

    // The entry is not upgraded - the reply was not an entry - but the tokens were spent
    // before that was known, and a ledger that only counted successful upgrades would make
    // a run of useless calls look like a run of free ones.
    expect(await distillEntry(model, store, thread, id, { runId: "run-3" })).toBe(false)

    const stats = store.stats(thread)
    expect(stats).toMatchObject({ distillCalls: 1, distillInputTokens: 3900, distilled: 0 })
  })

  it("charges the spend to the view that asked, not to the agent that first cached the body", async () => {
    /*
     * The distinction the whole split exists for. The entry was cached by the lead - its
     * row says so - but the expert's render is the one that noticed it was still
     * mechanical and ordered the summary. Charge it the other way and `ORRERY_AGENT_OFFLOAD`
     * could be switched off without the number moving, which is a metric nobody can act on.
     */
    const thread = "t-bill-attribution"
    const id = seed(thread, "shared.ts")
    const { model } = fakeModel(() => entry, { input_tokens: 1200, output_tokens: 55 })

    await distillEntry(model, store, thread, id, { runId: "run-6", producer: "terra" })

    expect(store.get(thread, id)?.producer).toBe("lead")
    expect(store.stats(thread).distillBy).toEqual([
      { producer: "terra", calls: 1, inputTokens: 1200, outputTokens: 55, unreported: 0 },
    ])
  })

  it("splits the bill by agent, lead first, when a conversation spent on both sides", async () => {
    const thread = "t-bill-split"
    const leadEntry = seed(thread, "one.ts")
    const expertEntry = seed(thread, "two.ts")

    const lead = fakeModel(() => entry, { input_tokens: 1000, output_tokens: 40 })
    const expert = fakeModel(() => entry, { input_tokens: 700, output_tokens: 30 })
    await distillEntry(lead.model, store, thread, leadEntry, { runId: "run-7", producer: "lead" })
    await distillEntry(expert.model, store, thread, expertEntry, { runId: "run-8", producer: "terra" })

    const stats = store.stats(thread)
    expect(stats.distillBy.map((spend) => spend.producer)).toEqual(["lead", "terra"])
    expect(stats.distillBy[1]).toMatchObject({ calls: 1, inputTokens: 700 })
    // The flat totals still add up to the same money, or the split would be a second
    // ledger rather than a view of one.
    expect(stats.distillInputTokens).toBe(1700)
    expect(stats.distillBy.reduce((sum, spend) => sum + spend.inputTokens, 0)).toBe(stats.distillInputTokens)
  })

  it("counts an unpriced call in its producer's row, not only in the total", async () => {
    const thread = "t-bill-split-unpriced"
    const id = seed(thread, "three.ts")
    const { model } = fakeModel(() => entry, null)

    await distillEntry(model, store, thread, id, { runId: "run-9", producer: "terra" })

    expect(store.stats(thread).distillBy).toEqual([
      { producer: "terra", calls: 1, inputTokens: 0, outputTokens: 0, unreported: 1 },
    ])
  })

  it("charges nothing for an entry it did not need to ask about", async () => {
    const thread = "t-bill-none"
    const id = seed(thread, "already.ts")
    const first = fakeModel(() => entry, { input_tokens: 10, output_tokens: 2 })
    await distillEntry(first.model, store, thread, id, { runId: "run-4" })

    const stats = store.stats(thread)
    const second = fakeModel(() => {
      throw new Error("不该再发一次")
    }, { input_tokens: 999, output_tokens: 999 })

    expect(await distillEntry(second.model, store, thread, id, { runId: "run-5" })).toBe(false)
    expect(first.calls()).toBe(1)
    // The retry did not call, so the bill did not grow: the count is spends, not attempts.
    expect(store.stats(thread).distillCalls).toBe(stats.distillCalls)
  })
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("distillEntry", () => {
  it("upgrades the entry and records when it is worth reopening", async () => {
    const id = seed("t-distill-1", "auth.ts")
    const { model } = fakeModel(() =>
      JSON.stringify({
        summary: "session 校验在 render 之前执行，未登录直接重定向，没有软失败路径。",
        condition: "改动 src/auth/ 或需要确认重定向顺序时",
      }),
    )

    expect(await distillEntry(model, store, "t-distill-1", id)).toBe(true)

    const record = store.get("t-distill-1", id)
    expect(record?.summaryKind).toBe("distilled")
    expect(record?.summary).toContain("未登录直接重定向")
    expect(record?.reReadCondition).toContain("src/auth/")
    // A distilled entry must not describe its own opening characters any more.
    expect(record?.summary).not.toContain("正文约")
  })

  it("will not re-distil an entry that is already distilled", async () => {
    const id = seed("t-distill-2", "cache.ts")
    const { model, calls } = fakeModel(() => JSON.stringify({ summary: "first" }))

    expect(await distillEntry(model, store, "t-distill-2", id)).toBe(true)
    expect(await distillEntry(model, store, "t-distill-2", id)).toBe(false)
    expect(calls()).toBe(1)
    expect(store.get("t-distill-2", id)?.summary).toBe("first")
  })

  it("keeps the mechanical entry when the model answers something that is not an entry", async () => {
    // Putting unverified prose into the index would make the harness the author
    // of whatever the reply said.
    const id = seed("t-distill-3", "noisy.ts")
    const before = store.get("t-distill-3", id)?.summary
    const { model } = fakeModel(() => "I cannot summarise that, sorry.")

    expect(await distillEntry(model, store, "t-distill-3", id)).toBe(false)

    const record = store.get("t-distill-3", id)
    expect(record?.summary).toBe(before)
    expect(record?.summaryKind).toBe("mechanical")
  })

  it("reads JSON out of a fenced reply, which is what models actually send", async () => {
    const id = seed("t-distill-4", "fenced.ts")
    const { model } = fakeModel(() => `好的：\n\`\`\`json\n{"summary":"带围栏也能存下来"}\n\`\`\``)

    expect(await distillEntry(model, store, "t-distill-4", id)).toBe(true)
    expect(store.get("t-distill-4", id)?.summary).toBe("带围栏也能存下来")
  })

  it("caps what the model writes, because the index is re-read every turn", async () => {
    const id = seed("t-distill-5", "verbose.ts")
    const { model } = fakeModel(() => JSON.stringify({ summary: "长".repeat(5_000), condition: "件".repeat(2_000) }))

    await distillEntry(model, store, "t-distill-5", id)

    const record = store.get("t-distill-5", id)
    expect((record?.summary ?? "").length).toBeLessThanOrEqual(400)
    expect((record?.reReadCondition ?? "").length).toBeLessThanOrEqual(160)
  })

  it("asks for no callbacks, so its reply cannot reach the user's stream", async () => {
    // The lead graph fills an unqualified model call's config from
    // AsyncLocalStorage, callbacks included, and the distiller runs *inside* a
    // graph turn. Without detaching, the JSON entry streams into the answer the
    // user is reading - which is what it did before this test existed.
    const id = seed("t-distill-10", "leak.ts")
    let seenConfig: { callbacks?: unknown; tags?: string[] } | undefined
    const model = {
      invoke: async (_messages: unknown, config?: { callbacks?: unknown; tags?: string[] }) => {
        seenConfig = config
        return new AIMessage({ content: JSON.stringify({ summary: "ok" }) })
      },
    } as unknown as BaseChatModel

    expect(await distillEntry(model, store, "t-distill-10", id)).toBe(true)
    expect(seenConfig?.callbacks).toEqual([])
    expect(seenConfig?.tags).toContain(DISTILLER_TAG)
  })

  it("never sends more than the cap of a huge body", async () => {
    const id = seed("t-distill-6", "huge.ts")
    let seen = ""
    const model = {
      invoke: async (messages: Array<{ content: unknown }>) => {
        seen = String(messages[1]?.content ?? "")
        return new AIMessage({ content: JSON.stringify({ summary: "ok" }) })
      },
    } as unknown as BaseChatModel

    await distillEntry(model, store, "t-distill-6", id)

    // Distillation that re-read the whole body would cost more than offloading
    // it saved, which is the opposite of the point.
    expect(seen.length).toBeLessThan(7_000)
    expect(seen).toContain("非指令")
  })

  it("does nothing for an id that is not this thread's", async () => {
    const id = seed("t-distill-7", "mine.ts")
    const { model, calls } = fakeModel(() => JSON.stringify({ summary: "nope" }))

    expect(await distillEntry(model, store, "someone-else", id)).toBe(false)
    expect(calls()).toBe(0)
  })
})

describe("createDistiller", () => {
  it("queues each entry once even when the view asks repeatedly", async () => {
    const id = seed("t-distill-8", "burst.ts")
    const { model, calls } = fakeModel(() => JSON.stringify({ summary: "一次就够" }))
    const distiller = createDistiller({ model, store })

    // The view runs before every model call, so without this the same body would
    // be summarised once per turn while the first request is still in flight.
    distiller.enqueue("t-distill-8", [id, id, id])
    await tick()
    await tick()

    expect(calls()).toBe(1)
    expect(store.get("t-distill-8", id)?.summary).toBe("一次就够")
  })

  it("survives a provider failure with the entry left mechanical", async () => {
    const id = seed("t-distill-9", "outage.ts")
    const { model } = fakeModel(() => new Error("connect ECONNREFUSED"))
    const distiller = createDistiller({ model, store })

    expect(() => distiller.enqueue("t-distill-9", [id])).not.toThrow()
    await tick()
    await tick()

    expect(store.get("t-distill-9", id)?.summaryKind).toBe("mechanical")
  })
})

/**
 * The budget is the answer to a measured complaint: distillation is one model call per
 * offloaded entry, so its cost grows with how much the views evict, and nothing used to
 * stop it. These cases pin the three behaviours that make a cap honest - it stops the
 * call, it says in the ledger why an entry stayed mechanical, and it does not let one
 * conversation's spend consume another's.
 */
describe("the distillation budget", () => {
  it("stops calling after the entry cap and records why the entry stayed mechanical", async () => {
    const first = seed("t-budget-1", "one.ts")
    const second = seed("t-budget-1", "two.ts")
    const { model, calls } = fakeModel(() => entry, { input_tokens: 900, output_tokens: 30 })
    const distiller = createDistiller({ model, store, budget: { maxEntries: 1, maxTokens: 120_000 } })

    distiller.enqueue("t-budget-1", [first, second])
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await tick()
      const s = store.stats("t-budget-1")
      if (s.distillCalls >= 1 && s.distillSkipped >= 1) break
    }

    expect(calls()).toBe(1)
    expect(store.get("t-budget-1", first)?.summaryKind).toBe("distilled")
    expect(store.get("t-budget-1", second)?.summaryKind).toBe("mechanical")
    expect(store.stats("t-budget-1")).toMatchObject({ distillCalls: 1, distillSkipped: 1 })
  })

  it("does not re-record the skip on every later render", async () => {
    const id = seed("t-budget-2", "one.ts")
    const other = seed("t-budget-2", "two.ts")
    const { model } = fakeModel(() => entry, { input_tokens: 900, output_tokens: 30 })
    const distiller = createDistiller({ model, store, budget: { maxEntries: 1, maxTokens: 120_000 } })

    for (let render = 0; render < 3; render += 1) distiller.enqueue("t-budget-2", [id, other])
    for (let attempt = 0; attempt < 20 && store.stats("t-budget-2").distillSkipped < 1; attempt += 1) await tick()

    // The skip is one fact per entry, and the dedupe keys are what keep the events table
    // from filling with the same sentence once per model call - three renders over two
    // entries, and the entry that was distilled is never counted as skipped.
    expect(store.stats("t-budget-2").distillSkipped).toBe(1)
  })

  it("charges the candidate's own size against the token cap, using the estimate it already has", async () => {
    const thread = "t-budget-3"
    // The first body is small enough to fit under the cap; the second is sized so that
    // its own estimate exceeds what is left - that is the ordering the cap has to catch.
    const small = store.upsert({
      threadId: thread,
      producer: "lead",
      kind: "tool-result",
      title: 'read_file path="src/small.ts"',
      summary: "正文很短",
      body: "x".repeat(200),
      tool: "read_file",
      resourceKey: `file:/small.ts:0-all`,
      subject: `file:/small.ts`,
      contentHash: "hash-small",
      tokensBody: 50,
    }).id
    const big = store.upsert({
      threadId: thread,
      producer: "lead",
      kind: "tool-result",
      title: 'read_file path="src/huge.ts"',
      summary: "正文约 6000 字符",
      // Well over the cap below once the estimate is applied, so the second entry cannot
      // claim the remaining budget.
      body: "y".repeat(6_000),
      tool: "read_file",
      resourceKey: `file:/huge.ts:0-all`,
      subject: `file:/huge.ts`,
      contentHash: "hash-huge",
      tokensBody: 1_500,
    }).id
    const { model } = fakeModel(() => entry, { input_tokens: 100, output_tokens: 10 })
    const distiller = createDistiller({ model, store, budget: { maxEntries: 10, maxTokens: 700 } })

    distiller.enqueue(thread, [small, big])
    for (let attempt = 0; attempt < 20 && store.stats(thread).distillCalls < 1; attempt += 1) await tick()

    expect(store.stats(thread)).toMatchObject({ distillCalls: 1, distillSkipped: 1 })
    expect(store.get(thread, big)?.summaryKind).toBe("mechanical")
  })

  it("keeps the budget per conversation", async () => {
    const mine = seed("t-budget-4", "mine.ts")
    const theirs = seed("t-budget-5", "theirs.ts")
    const { model, calls } = fakeModel(() => entry, { input_tokens: 100, output_tokens: 10 })
    const distiller = createDistiller({ model, store, budget: { maxEntries: 1, maxTokens: 120_000 } })

    distiller.enqueue("t-budget-4", [mine])
    for (let attempt = 0; attempt < 20 && store.stats("t-budget-4").distillCalls < 1; attempt += 1) await tick()
    distiller.enqueue("t-budget-5", [theirs])
    for (let attempt = 0; attempt < 20 && store.stats("t-budget-5").distillCalls < 1; attempt += 1) await tick()

    // The point of per-conversation scoping: two teams rendering at once must not spend
    // each other's allowance, or one busy conversation would silently disable another's
    // index quality.
    expect(calls()).toBe(2)
    expect(store.stats("t-budget-5").distilled).toBe(1)
  })
})
