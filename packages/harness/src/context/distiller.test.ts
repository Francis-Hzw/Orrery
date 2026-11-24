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
function fakeModel(reply: () => string | Error): { model: BaseChatModel; calls: () => number } {
  let invoked = 0
  const model = {
    invoke: async () => {
      invoked += 1
      const value = reply()
      if (value instanceof Error) throw value
      return new AIMessage({ content: value })
    },
  } as unknown as BaseChatModel

  return { model, calls: () => invoked }
}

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
