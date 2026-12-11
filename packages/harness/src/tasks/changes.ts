import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { guardPath } from "../tools/fs"
import { unifiedDiff } from "../tools/diff"
import type { ToolContext } from "../tools/registry"
import { currentTask } from "./scope"

interface Change { id: string; thread: string; task: string; path: string; before: string | null; after: string; state: string; created: string }
/** Stores originals before writing; a crash leaves a recoverable pending record. */
export class ChangeJournal {
  private db: DatabaseSync
  private locks = new Map<string, Promise<unknown>>()
  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS changes(id TEXT PRIMARY KEY,thread TEXT,task TEXT,path TEXT,before TEXT,after TEXT,state TEXT,created TEXT);")
  }
  close() { this.db.close() }
  removeThread(thread: string) { this.db.prepare("DELETE FROM changes WHERE thread=?").run(thread) }
  async write(ctx: ToolContext, target: string, before: string | null, after: string, effect: () => Promise<void>) {
    const thread = ctx.conversationId ?? ctx.threadId
    if (!thread || before === after) return effect()
    if (Buffer.byteLength(after) > 8 * 1024 * 1024 || (before !== null && Buffer.byteLength(before) > 8 * 1024 * 1024)) throw new Error("文件超过 8 MiB，无法建立安全撤销记录，未执行写入。")
    return this.lock(target, async () => {
      const actual = await this.read(target)
      if (actual !== before) throw new Error("文件已被其他操作修改，请重新读取后再编辑。")
      const id = randomUUID()
      this.db.prepare("INSERT INTO changes VALUES(?,?,?,?,?,?,?,?)").run(id, thread, currentTask()?.id ?? thread, target, before, after, "pending", new Date().toISOString())
      try { await effect() } catch (error) {
        if (await this.read(target) === before) this.db.prepare("UPDATE changes SET state='failed' WHERE id=?").run(id)
        throw error
      }
      this.db.prepare("UPDATE changes SET state='applied' WHERE id=?").run(id)
    })
  }
  list(thread: string) {
    return (this.db.prepare("SELECT * FROM changes WHERE thread=? ORDER BY rowid DESC LIMIT 200").all(thread) as unknown as Change[]).map((row) => ({
      id: row.id, task: row.task, path: row.path, state: row.state, created: row.created, kind: row.before === null ? "created" : "modified",
      diff: unifiedDiff(row.before ?? "", row.after, { maxLines: 160 }),
    }))
  }
  async undo(thread: string, id: string, ctx: ToolContext) {
    const row = this.db.prepare("SELECT * FROM changes WHERE id=? AND thread=?").get(id, thread) as unknown as Change | undefined
    if (!row || !["pending", "applied"].includes(row.state)) throw new Error("找不到可撤销的改动。")
    const checked = guardPath(row.path, ctx, true)
    if (!checked.inside || checked.resolved !== row.path) throw new Error("该文件不在当前工作区，或路径已变化，不能自动撤销。")
    const target = checked.resolved
    return this.lock(target, async () => {
      const latest = this.db.prepare("SELECT state FROM changes WHERE id=?").get(id) as { state: string } | undefined
      if (!latest || !["pending", "applied"].includes(latest.state)) throw new Error("该改动已经撤销或没有实际写入。")
      const actual = await this.read(target)
      // A crash after journaling but before the write has nothing to restore.
      if (latest.state === "pending" && actual === row.before) {
        this.db.prepare("UPDATE changes SET state='undone' WHERE id=?").run(id)
        return
      }
      const newer = this.db.prepare("SELECT id FROM changes WHERE path=? AND rowid>(SELECT rowid FROM changes WHERE id=?) AND state IN ('applied','pending') LIMIT 1").get(target, id)
      if (newer) throw new Error("该文件还有较新的改动，请先撤销较新的记录。")
      if (actual !== row.after) throw new Error("文件内容已变化，安全撤销已停止，未覆盖你的修改。")
      if (row.before === null) await fs.unlink(target)
      else {
        const temp = `${target}.orrery-${randomUUID()}.tmp`
        try { await fs.writeFile(temp, row.before); await fs.rename(temp, target) }
        finally { await fs.rm(temp, { force: true }).catch(() => {}) }
      }
      this.db.prepare("UPDATE changes SET state='undone' WHERE id=?").run(id)
    })
  }
  private async read(target: string) {
    try { return await fs.readFile(target, "utf8") } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error }
  }
  private async lock<T>(target: string, effect: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(target) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(effect)
    this.locks.set(target, pending)
    try { return await pending } finally { if (this.locks.get(target) === pending) this.locks.delete(target) }
  }
}
