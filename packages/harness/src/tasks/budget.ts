import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { randomUUID } from "node:crypto"
import { currentTask, taskScope, type TaskScope } from "./scope"
import type { LeadRuntime } from "../graph/lead"

export interface TaskLimits { calls: number; tokens: number; output: number }
export interface TaskUsage { id: string; thread: string; calls: number; models: number; searches: number; tokens: number; status: string; created: string; reason: string | null; maxCalls: number; maxTokens: number }
export function taskLimits(env: NodeJS.ProcessEnv = process.env): TaskLimits {
  const n = (s: string | undefined, fallback: number, max: number) => s && /^[0-9]+$/.test(s) && Number(s) > 0 && Number(s) <= max ? Number(s) : fallback
  return { calls: n(env.ORRERY_TASK_MAX_CALLS, 80, 10000), tokens: n(env.ORRERY_TASK_MAX_TOKENS, 1000000, 100000000), output: n(env.ORRERY_TASK_MAX_OUTPUT, 4096, 65536) }
}
export class BudgetExceeded extends Error {}
/** Synchronous SQLite admission serializes parallel experts before any network request. */
export class TaskBudgets {
  private db: DatabaseSync
  private active = new Set<string>()
  constructor(file: string, readonly limits = taskLimits()) {
    mkdirSync(dirname(file), { recursive: true }); this.db = new DatabaseSync(file)
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,thread TEXT,calls INTEGER,models INTEGER,searches INTEGER,tokens INTEGER,status TEXT,created TEXT,reason TEXT,maxCalls INTEGER,maxTokens INTEGER)")
    this.db.exec("UPDATE tasks SET status='interrupted' WHERE status='running'")
  }
  close() { this.db.close() }
  removeThread(thread: string) { this.db.prepare("DELETE FROM tasks WHERE thread=?").run(thread) }
  list(thread: string) { return this.db.prepare("SELECT * FROM tasks WHERE thread=? ORDER BY rowid DESC LIMIT 20").all(thread) as unknown as TaskUsage[] }
  start(thread: string, resume: boolean, controller: AbortController): TaskScope {
    if (this.active.has(thread)) throw new Error("该会话已有任务运行，请等待或先停止。")
    let row = resume ? this.list(thread)[0] : undefined
    if (resume && !row) throw new Error("找不到原任务额度，无法安全继续；请发送新任务。")
    if (!row) {
      const id = randomUUID()
      this.db.prepare("INSERT INTO tasks VALUES(?,?,0,0,0,0,'running',?,NULL,?,?)").run(id, thread, new Date().toISOString(), this.limits.calls, this.limits.tokens)
      row = this.list(thread)[0]!
    }
    if (row.status === "limited") throw new BudgetExceeded("该任务已达到额度并停止，请调整设置后发送新任务。")
    const id = row.id
    this.db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(id)
    const reserve = (kind: "models" | "searches", input = 0, output = 0) => {
      controller.signal.throwIfAborted()
      const tokens = Math.ceil(input + output)
      const changed = this.db.prepare("UPDATE tasks SET calls=calls+1," + kind + "=" + kind + "+1,tokens=tokens+? WHERE id=? AND status IN ('running','waiting-or-complete') AND calls<maxCalls AND tokens+?<=maxTokens").run(tokens, id, tokens)
      if (changed.changes === 0) {
        const reason = "任务调用量或 token 预留额已达上限，已停止后续模型、搜索和网页请求。"
        this.db.prepare("UPDATE tasks SET status='limited',reason=? WHERE id=?").run(reason, id)
        const error = new BudgetExceeded(reason); controller.abort(error); throw error
      }
    }
    return { id, thread, signal: controller.signal, modelCall: (i, o) => reserve("models", i, o), searchCall: () => reserve("searches") }
  }
  finish(id: string, status: string) { this.db.prepare("UPDATE tasks SET status=? WHERE id=? AND status='running'").run(status, id) }
  wrap(runtime: LeadRuntime): LeadRuntime {
    const self = this
    return async function* (request) {
      const controller = new AbortController()
      const abort = () => controller.abort(request.signal?.reason)
      if (request.signal?.aborted) abort()
      request.signal?.addEventListener("abort", abort, { once: true })
      let scope: TaskScope | undefined
      const iterator = runtime({ ...request, signal: controller.signal })[Symbol.asyncIterator]()
      try {
        scope = self.start(request.threadId, request.resume !== undefined, controller)
        self.active.add(request.threadId)
        while (true) {
          const next = await taskScope.run(scope, () => iterator.next())
          controller.signal.throwIfAborted()
          if (next.done) break
          yield next.value
        }
        self.finish(scope.id, "waiting-or-complete")
      } catch (error) { if (scope) self.finish(scope.id, "stopped"); if (!controller.signal.aborted) controller.abort(error); throw controller.signal.reason }
      finally {
        request.signal?.removeEventListener("abort", abort)
        if (scope) { try { await taskScope.run(scope, () => iterator.return?.()) } finally { self.active.delete(request.threadId); self.finish(scope.id, "stopped") } }
      }
    }
  }
}
/** Every provider HTTP client uses this; bindTools, streams and SDK retries share the gate. */
export function budgetFetch(transport: typeof fetch = globalThis.fetch): typeof fetch {
  return async (input, init) => {
    const scope = currentTask()
    if (!scope) return transport(input, init)
    scope.signal.throwIfAborted()
    if (typeof init?.body !== "string") throw new Error("无法计算模型请求额度，已停止请求。")
    const body = JSON.parse(init.body) as Record<string, unknown>
    const limit = taskLimits().output
    const requested = Number(body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens)
    const output = Number.isInteger(requested) && requested > 0 ? Math.min(requested, limit) : limit
    if (body.max_output_tokens !== undefined || Object.hasOwn(body, "input")) body.max_output_tokens = output
    else if (body.max_completion_tokens !== undefined) body.max_completion_tokens = output
    else body.max_tokens = output
    const serialized = JSON.stringify(body)
    // UTF-8 bytes conservatively reserve input, including tool definitions. Not a vendor bill.
    scope.modelCall(Buffer.byteLength(serialized, "utf8"), output)
    return transport(input, { ...init, body: serialized, signal: AbortSignal.any([scope.signal, ...(init.signal ? [init.signal] : [])]) })
  }
}
