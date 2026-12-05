import { useState } from "react"
import { X } from "lucide-react"
import type { RunningTask } from "@orrery/shared"
import type { useRunningTasks } from "../../lib/useRunningTasks"
import { Dialog } from "./Dialog"

export function RunningTasksDialog({ state, onOpen, onClose }: {
  state: ReturnType<typeof useRunningTasks>; onOpen: (task: RunningTask) => Promise<void>; onClose: () => void
}) {
  const [opening, setOpening] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  async function open(task: RunningTask) {
    setOpening(true); setFailure(null)
    try { await onOpen(task) }
    catch (reason) { setFailure(reason instanceof Error ? reason.message : String(reason)) }
    finally { setOpening(false) }
  }
  return <Dialog label="所有工作区的运行任务" className="running-tasks-dialog" onClose={onClose}>
    <header className="settings-dialog-head"><h2>运行任务 · 所有工作区</h2><button type="button" className="icon-button" aria-label="关闭运行任务" data-dialog-close onClick={onClose}><X size={18} /></button></header>
    <div className="dialog-body">
      <div className="actions"><span className="note">停止任务会保留文件、会话与执行记录。</span><button type="button" className="btn" onClick={state.refresh}>刷新</button></div>
      {failure || state.failure || state.stopFailure ? <p className="warn" role="alert">{failure ?? state.failure ?? state.stopFailure}</p> : null}
      {state.loading ? <p className="empty">正在读取…</p> : !state.failure && !state.tasks.length ? <p className="empty">当前没有运行中的任务。等待审批的任务可从历史会话打开。</p> : null}
      {state.tasks.map(task => <div key={task.threadId} className="running-task-row">
        <div><strong>{task.title}</strong><p className="note" title={task.workspace}>{task.workspace ?? "工作区尚未记录"}</p><p className="note">{task.threadId.slice(0, 12)} · {new Date(task.startedAt).toLocaleTimeString()} 开始 · {task.stopping ? "正在停止" : "运行中"}{task.runs > 1 ? ` · ${task.runs} 个执行` : ""}</p></div>
        <div className="actions"><button type="button" className="btn" disabled={opening} onClick={() => void open(task)}>打开会话</button><button type="button" className="btn btn-danger" disabled={state.pending.includes(task.threadId)} onClick={() => void state.stop(task.threadId)}>{state.pending.includes(task.threadId) ? "停止中…" : "停止任务"}</button></div>
      </div>)}
    </div>
  </Dialog>
}
