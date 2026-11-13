import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { ContextStore } from "./store"

let tmpRoot: string
let store: ContextStore

const base = {
  threadId: "t",
  kind: "tool-result" as const,
  title: "read_file src/a.ts",
  summary: "240 行",
  body: "content",
  tool: "read_file",
  resourceKey: "file:/a.ts:0-all",
  subject: "file:/a.ts",
  contentHash: "hash-1",
  tokensBody: 12,
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-store-")))
  store = ContextStore.fromFilePath(path.join(tmpRoot, "context.sqlite"))
})

afterAll(() => {
  store.close()
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("ContextStore", () => {
  it("dedups by thread, resource and hash rather than creating a row per render", () => {
    const first = store.upsert(base)
    const second = store.upsert(base)

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.id).toBe(first.id)
    expect(store.count("t")).toBe(1)
  })

  it("stores a changed hash as a new conclusion", () => {
    const before = store.count("t")
    const a = store.upsert({ ...base, resourceKey: "file:/b.ts:0-all", subject: "file:/b.ts", contentHash: "h1" })
    const b = store.upsert({ ...base, resourceKey: "file:/b.ts:0-all", subject: "file:/b.ts", contentHash: "h2" })

    expect(a.id).not.toBe(b.id)
    expect(store.count("t")).toBe(before + 2)
  })

  it("returns the stored record for a handle", () => {
    const { id } = store.upsert({ ...base, resourceKey: "file:/c.ts:0-all", subject: "file:/c.ts" })
    const record = store.get(id)

    expect(record?.body).toBe("content")
    expect(record?.tool).toBe("read_file")
    expect(record?.subject).toBe("file:/c.ts")
  })

  it("returns undefined for an unknown handle instead of throwing", () => {
    expect(store.get("nope")).toBeUndefined()
  })

  it("records an event once per dedupe key", () => {
    const event = { threadId: "ev", runId: "r1", kind: "offload" as const, detail: { tokens: 5 } }

    expect(store.record({ ...event, dedupeKey: "same" })).toBe(true)
    expect(store.record({ ...event, dedupeKey: "same" })).toBe(false)
    expect(store.record({ ...event, dedupeKey: "other" })).toBe(true)
    // Without a key nothing is deduped, which is the point of it being optional.
    expect(store.record(event)).toBe(true)
    expect(store.record(event)).toBe(true)
  })

  it("sums saved tokens and counts each kind separately", () => {
    const thread = "stats"
    store.record({ threadId: thread, runId: "r", kind: "offload", detail: { tokens: 100 }, dedupeKey: "1" })
    store.record({ threadId: thread, runId: "r", kind: "offload", detail: { tokens: 50 }, dedupeKey: "2" })
    store.record({ threadId: thread, runId: "r", kind: "duplicate-observation", dedupeKey: "3" })
    store.record({ threadId: thread, runId: "r", kind: "dereference", dedupeKey: "4" })
    store.record({ threadId: thread, runId: "r", kind: "blind-write", dedupeKey: "5" })

    expect(store.stats(thread)).toMatchObject({
      offloaded: 2,
      tokensSaved: 150,
      duplicateObservations: 1,
      dereferences: 1,
      blindWrites: 1,
    })
  })
})
