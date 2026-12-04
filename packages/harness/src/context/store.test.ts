import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { ContextStore } from "./store"

let tmpRoot: string
let store: ContextStore

const base = {
  threadId: "t",
  producer: "lead",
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
    const record = store.get("t", id)

    expect(record?.body).toBe("content")
    expect(record?.tool).toBe("read_file")
    expect(record?.subject).toBe("file:/c.ts")
  })

  it("returns undefined for an unknown handle instead of throwing", () => {
    expect(store.get("t", "nope")).toBeUndefined()
  })

  it("will not hand one thread another thread's body", () => {
    // The id is not a capability. Reaching across would import a stale
    // understanding of a different project, silently.
    const { id } = store.upsert({ ...base, resourceKey: "file:/mine.ts:0-all", subject: "file:/mine.ts" })

    expect(store.get("other-thread", id)).toBeUndefined()
    expect(store.get("t", id)?.body).toBe("content")
    expect(store.search({ threadId: "other-thread", query: "src/a.ts" })).toHaveLength(0)
  })

  it("deletes a thread's bodies and its events, and only that thread's", () => {
    const doomed = "doomed-thread"
    const kept = "kept-thread"
    store.upsert({ ...base, threadId: doomed, resourceKey: "file:/d.ts:0-all", subject: "file:/d.ts" })
    // Same resource key in the thread that survives: the dedup index is keyed by
    // (thread, resource, hash), so an unscoped sweep would take this row too.
    const survivor = store.upsert({ ...base, threadId: kept, resourceKey: "file:/d.ts:0-all", subject: "file:/d.ts" })
    store.record({ threadId: doomed, runId: "r", kind: "offload", detail: { tokens: 5 } })

    expect(store.deleteThread(doomed)).toEqual({ conclusions: 1, events: 1 })
    expect(store.count(doomed)).toBe(0)
    expect(store.stats(doomed)).toMatchObject({ offloaded: 0, tokensSaved: 0, stored: 0, distilled: 0 })
    expect(store.get(kept, survivor.id)?.body).toBe("content")

    // Second call reports that there was nothing there, which is how the caller
    // tells a completed delete apart from a delete of a thread that never was.
    expect(store.deleteThread(doomed)).toEqual({ conclusions: 0, events: 0 })
  })

  describe("search", () => {
    it("matches titles and summaries, newest first, without returning bodies", () => {
      const thread = "search"
      store.upsert({
        ...base,
        threadId: thread,
        resourceKey: "file:/login.ts:0-all",
        subject: "file:/login.ts",
        title: "read_file path=\"src/login.ts\"",
        summary: "checks the session cookie before rendering",
        body: "WHOLE_FILE_BODY_SHOULD_NOT_LEAK",
      })
      store.upsert({
        ...base,
        threadId: thread,
        resourceKey: "file:/billing.ts:0-all",
        subject: "file:/billing.ts",
        title: "read_file path=\"src/billing.ts\"",
        summary: "charges the card on retry",
        body: "SECOND_BODY",
      })

      const hits = store.search({ threadId: thread, query: "login" })

      expect(hits).toHaveLength(1)
      expect(hits[0]?.summary).toContain("session cookie")
      // A search that returned bodies would hand back the tokens offload removed.
      expect(JSON.stringify(hits)).not.toContain("WHOLE_FILE_BODY_SHOULD_NOT_LEAK")
      expect(store.search({ threadId: thread })).toHaveLength(2)
    })

    it("filters by producing tool and by path", () => {
      const thread = "filters"
      store.upsert({
        ...base,
        threadId: thread,
        tool: "shell",
        resourceKey: "shell:git log",
        subject: "tool:shell",
        title: "shell command=\"git log\"",
        summary: "three commits",
      })

      expect(store.search({ threadId: thread, tool: "shell" })).toHaveLength(1)
      expect(store.search({ threadId: thread, tool: "read_file" })).toHaveLength(0)
      expect(store.search({ threadId: thread, path: "tool:shell" })).toHaveLength(1)
      expect(store.search({ threadId: thread, path: "nope" })).toHaveLength(0)
    })

    it("treats the query as text, not as LIKE wildcards", () => {
      const thread = "wildcards"
      store.upsert({
        ...base,
        threadId: thread,
        resourceKey: "file:/one.ts:0-all",
        subject: "file:/one.ts",
        title: "read_file path=\"src/one.ts\"",
        summary: "a 100% coverage file",
      })
      store.upsert({
        ...base,
        threadId: thread,
        resourceKey: "file:/two.ts:0-all",
        subject: "file:/two.ts",
        title: "read_file path=\"src/two.ts\"",
        summary: "no unusual punctuation here",
      })

      // `%` as LIKE syntax would report every row relevant; as literal text it
      // finds only the one that actually contains a percent sign.
      expect(store.search({ threadId: thread, query: "%" })).toHaveLength(1)
      expect(store.search({ threadId: thread, query: "100%" })).toHaveLength(1)
      // `_` is the other one, and matches any single character when unescaped.
      expect(store.search({ threadId: thread, query: "here_9" })).toHaveLength(0)
    })

    it("caps the limit so a search cannot dump the index into the window", () => {
      const thread = "limit"
      for (let i = 0; i < 6; i++) {
        store.upsert({
          ...base,
          threadId: thread,
          resourceKey: `file:/bulk${i}.ts:0-all`,
          subject: `file:/bulk${i}.ts`,
          title: `read_file path="src/bulk${i}.ts"`,
        })
      }

      expect(store.search({ threadId: thread, limit: 2 })).toHaveLength(2)
      expect(store.search({ threadId: thread, limit: 5_000 })).toHaveLength(6)
    })
  })

  it("upgrades an entry only from mechanical, at the write itself", () => {
    // The distiller's own pre-check is per process. Two runtimes sharing a data
    // directory can both decide to write, and the second must not overwrite a
    // summary that is already there - so the guarantee belongs on the row.
    const thread = "distill-guard"
    const { id } = store.upsert({ ...base, threadId: thread, resourceKey: "file:/g:0-all", subject: "file:/g" })

    expect(store.distill(thread, id, { summary: "第一次写的" })).toBe(true)
    expect(store.distill(thread, id, { summary: "后来者想覆盖" })).toBe(false)
    expect(store.get(thread, id)?.summary).toBe("第一次写的")
    // And never for another thread's row.
    expect(store.distill("no-such-thread", id, { summary: "越界" })).toBe(false)
  })

  it("adds the distiller's columns to a database written before they existed", () => {
    // Dev databases are already on disk. A store that could not open one would
    // take the lead agent down with it, so this migration is not optional.
    const file = path.join(tmpRoot, "legacy.sqlite")
    const legacy = new DatabaseSync(file)
    legacy.exec(`
      create table conclusions (
        id text not null primary key,
        thread_id text not null,
        kind text not null,
        title text not null,
        summary text not null,
        body text not null,
        tool text,
        args_json text,
        resource_key text,
        subject text,
        content_hash text,
        tokens_body integer not null,
        created_at text not null
      );
      insert into conclusions values
        ('old1','t','tool-result','read_file path="x"','mechanical summary','body','read_file',
         null,'file:/x:0-all','file:/x','h',10,'2026-01-01T00:00:00Z');
    `)
    legacy.close()

    const migrated = ContextStore.fromFilePath(file)
    const record = migrated.get("t", "old1")

    expect(record?.summaryKind).toBe("mechanical")
    expect(record?.reReadCondition).toBeUndefined()

    /*
     * The `producer` column is covered by the same case because it is the same kind of
     * risk, and the row above is the only honest test of it: an entry cached before any
     * expert could offload *was* cached by the lead, and a default that said otherwise
     * would quietly relabel history. Verified against the packaged app's own database
     * shape - thirteen columns, no producer - rather than against a fixture written with
     * the new schema in mind.
     */
    expect(record?.producer).toBe("lead")
    expect(migrated.search({ threadId: "t", producer: "lead" }).map((hit) => hit.id)).toEqual(["old1"])
    expect(migrated.search({ threadId: "t", producer: "terra" })).toEqual([])

    expect(migrated.distill("t", "old1", { summary: "写好了", reReadCondition: "要核对时" })).toBe(true)
    expect(migrated.get("t", "old1")?.summaryKind).toBe("distilled")
    // Opening it a second time must not fail on columns that are already there.
    const again = ContextStore.fromFilePath(file)
    expect(again.get("t", "old1")?.summary).toBe("写好了")
    again.close()
    migrated.close()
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


it("persists the latest prompt view by agent and removes it with its conversation", () => {
  const file = path.join(tmpRoot, "views.sqlite")
  const first = ContextStore.fromFilePath(file)
  const view = { producer: "lead", beforeTokens: 1000, afterTokens: 600, reductionTokens: 400,
    contextWindowTokens: 4000, responseReserveTokens: 400, inputBudgetTokens: 3200, overBudget: false }
  first.publishView("views", view)
  first.publishView("views", { ...view, producer: "terra", afterTokens: 200 })
  first.close()
  const reopened = ContextStore.fromFilePath(file)
  expect(reopened.stats("views").latestViews).toHaveLength(2)
  reopened.publishView("views", { ...view, afterTokens: 500 })
  for (let i = 0; i < 30; i += 1) reopened.publishView("bounded-history", { ...view, afterTokens: i })
  expect(reopened.stats("bounded-history").recentViews).toHaveLength(24)
  expect(reopened.stats("bounded-history").recentViews![0]!.afterTokens).toBe(6)
  expect(reopened.stats("views").latestViews?.find((item) => item.producer === "lead")?.afterTokens).toBe(500)
  reopened.deleteThread("views")
  expect(reopened.stats("views").latestViews).toEqual([])
  expect(reopened.stats("views").recentViews).toEqual([])
  reopened.close()
})
