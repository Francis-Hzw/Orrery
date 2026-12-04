import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ChangeJournal } from "./changes"
import { defaultPolicy } from "../permissions/defaults"
import type { ToolContext } from "../tools/registry"

describe("safe task undo", () => {
  let root: string; let file: string; let db: string; let journal: ChangeJournal; let ctx: ToolContext
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "orrery-changes-")); file = path.join(root, "file.txt"); db = path.join(root, "journal.sqlite"); journal = new ChangeJournal(db); ctx = { cwd: root, policy: defaultPolicy([root]), threadId: "thread" } })
  afterEach(async () => { journal.close(); await fs.rm(root, { recursive: true, force: true }) })
  const write = async (journal: ChangeJournal, ctx: ToolContext, file: string, before: string | null, after: string) => journal.write(ctx, file, before, after, () => fs.writeFile(file, after))
  it("persists original and diff across restart and restores edits", async () => {
    await fs.writeFile(file, "old"); await write(journal, ctx, file, "old", "new")
    const id = journal.list("thread")[0]!.id
    expect(journal.list("thread")[0]!.diff).toContain("-old")
    journal.close(); journal = new ChangeJournal(db)
    await journal.undo("thread", id, ctx); expect(await fs.readFile(file, "utf8")).toBe("old"); expect(journal.list("thread")[0]!.state).toBe("undone")
  })
  it("removes only files created by the task", async () => {
    await write(journal, ctx, file, null, "created"); await journal.undo("thread", journal.list("thread")[0]!.id, ctx)
    await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" })
  })
  it("refuses other threads, outside roots, changed paths, and later manual edits", async () => {
    await write(journal, ctx, file, null, "first"); const id = journal.list("thread")[0]!.id
    await expect(journal.undo("other", id, ctx)).rejects.toThrow("找不到")
    await expect(journal.undo("thread", id, { ...ctx, policy: defaultPolicy([path.join(root, "other")]) })).rejects.toThrow("工作区")
    await fs.writeFile(file, "manual"); await expect(journal.undo("thread", id, ctx)).rejects.toThrow("未覆盖")
    expect(await fs.readFile(file, "utf8")).toBe("manual")
  })
  it("requires reverse order even when another thread changed the same file", async () => {
    await write(journal, ctx, file, null, "first"); const old = journal.list("thread")[0]!.id
    await write(journal, { ...ctx, threadId: "other" }, file, "first", "second")
    await expect(journal.undo("thread", old, ctx)).rejects.toThrow("较新")
    await journal.undo("other", journal.list("other")[0]!.id, ctx); await journal.undo("thread", old, ctx)
  })
  it("serializes competing writes and detects stale originals", async () => {
    const results = await Promise.allSettled([write(journal, ctx, file, null, "a"), write(journal, ctx, file, null, "b")])
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1); expect(journal.list("thread")).toHaveLength(1)
  })
  it("does not offer rollback of a failed write or unchanged content", async () => {
    await fs.writeFile(file, "old")
    await expect(journal.write(ctx, file, "old", "new", async () => { throw new Error("disk-full") })).rejects.toThrow("disk-full")
    expect(journal.list("thread")[0]!.state).toBe("failed")
    await write(journal, ctx, file, "old", "old"); expect(journal.list("thread")).toHaveLength(1)
  })
  it("retains a recoverable pending record if write succeeded before failure", async () => {
    await expect(journal.write(ctx, file, null, "new", async () => { await fs.writeFile(file, "new"); throw new Error("crash") })).rejects.toThrow()
    expect(journal.list("thread")[0]!.state).toBe("pending")
    await journal.undo("thread", journal.list("thread")[0]!.id, ctx)
  })
})
