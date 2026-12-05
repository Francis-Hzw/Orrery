import { realpathSync, statSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import type { NodeSqliteSaver } from "./persistence/checkpointer"
import type { LeadRequest, LeadRuntime } from "./graph/lead"

/** A selection changes future conversations; a conversation keeps its original roots. */
export class Workspaces {
  private roots: string[]
  private readonly threads = new Map<string, string[]>()

  constructor(initial: string[], private readonly saver?: NodeSqliteSaver) {
    this.roots = initial.length ? [...initial] : [process.cwd()]
  }

  get current(): string { return this.roots[0]! }

  workspaceFor(threadId: string): string | undefined {
    return this.threads.get(threadId)?.[0] ?? this.saver?.workspaceFor(threadId)
  }

  select(path: unknown): string {
    if (typeof path !== "string" || !path.trim() || !isAbsolute(path.trim())) throw new Error("请选择绝对路径的工作区文件夹")
    let canonical: string
    try {
      canonical = realpathSync(path.trim())
      if (!statSync(canonical).isDirectory()) throw new Error()
    } catch { throw new Error("工作区文件夹不存在或无法访问") }
    this.roots = [canonical]
    return canonical
  }

  forThread(threadId: string): { cwd: string; workspaceRoots: string[] } {
    let roots = this.threads.get(threadId)
    if (!roots) {
      const stored = this.saver?.workspaceFor(threadId)
      // Unclassified legacy history can be read, but its original directory
      // cannot safely be inferred from the current selection.
      if (!stored && this.saver?.hasThread(threadId)) throw new Error("此旧会话没有工作区记录。请在所需工作区新建任务，以免读写错误目录。")
      roots = stored ? [stored] : [...this.roots]
      const bound = this.saver?.recordWorkspace(threadId, roots[0])
      if (bound && resolve(bound) !== resolve(roots[0]!)) roots = [bound]
      this.threads.set(threadId, roots)
    }
    for (const root of roots) {
      try { if (!statSync(root).isDirectory()) throw new Error() }
      catch { throw new Error(`工作区文件夹已失效，请重新选择目录：${root}`) }
    }
    return { cwd: roots[0]!, workspaceRoots: [...roots] }
  }

  forget(threadId: string): void { this.threads.delete(threadId) }

  /** Each invocation captures its runtime before yielding, including approval resumes. */
  runtime(factory: (scope: { cwd: string; workspaceRoots: string[] }) => LeadRuntime): LeadRuntime {
    // Build once at startup so graph construction failures retain their normal
    // diagnostic state. Other roots get a graph on first use, sharing storage.
    const runtimes = new Map<string, LeadRuntime>([[JSON.stringify(this.roots), factory({ cwd: this.current, workspaceRoots: [...this.roots] })]])
    const workspaces = this
    return async function* (request: LeadRequest) {
      const scope = workspaces.forThread(request.threadId)
      const key = JSON.stringify(scope.workspaceRoots)
      let run = runtimes.get(key)
      if (!run) {
        run = factory(scope)
        if (runtimes.size >= 8) runtimes.delete(runtimes.keys().next().value!)
        runtimes.set(key, run)
      }
      yield* run(request)
    }
  }
}
