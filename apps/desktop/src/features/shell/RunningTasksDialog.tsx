import { t, useLocale, getLocale } from "../../lib/i18n"
import { useState } from "react"
import { X } from "lucide-react"
import type { RunningTask } from "@orrery/shared"
import type { useRunningTasks } from "../../lib/useRunningTasks"
import { Dialog } from "./Dialog"

export function RunningTasksDialog({ state, onOpen, onClose }: {
  state: ReturnType<typeof useRunningTasks>; onOpen: (task: RunningTask) => Promise<void>; onClose: () => void
}) {
  useLocale()
  const [opening, setOpening] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  async function open(task: RunningTask) {
    setOpening(true); setFailure(null)
    try { await onOpen(task) }
    catch (reason) { setFailure(reason instanceof Error ? reason.message : String(reason)) }
    finally { setOpening(false) }
  }
  return <Dialog label={t("所有工作区的运行任务")} className="running-tasks-dialog" onClose={onClose}>
    <header className="settings-dialog-head"><h2>{t("运行任务 · 所有工作区")}</h2><button type="button" className="icon-button" aria-label={t("关闭运行任务")} data-dialog-close onClick={onClose}><X size={18} /></button></header>
    <div className="dialog-body">
      <div className="actions"><button type="button" className="btn" onClick={state.refresh}>{t("刷新")}</button></div>
      {failure || state.failure || state.stopFailure ? <p className="warn" role="alert">{failure ?? state.failure ?? state.stopFailure}</p> : null}
      {state.loading ? <p className="empty">{t("正在读取…")}</p> : !state.failure && !state.tasks.length ? <p className="empty">{t("暂无运行任务")}</p> : null}
      {state.tasks.map(task => <div key={task.threadId} className="running-task-row">
        <div><strong>{task.title}</strong><p className="note" title={task.workspace}>{task.workspace ?? t("工作区尚未记录")}</p><p className="note">{task.threadId.slice(0, 12)} · {new Date(task.startedAt).toLocaleTimeString(getLocale())}{t(" 开始 · ")}{task.stopping ? t("正在停止") : t("运行中")}{task.runs > 1 ? t(" · {0} 个执行", task.runs) : ""}</p></div>
        <div className="actions"><button type="button" className="btn" disabled={opening} onClick={() => void open(task)}>{t("打开会话")}</button><button type="button" className="btn btn-danger" disabled={state.pending.includes(task.threadId)} onClick={() => void state.stop(task.threadId)}>{state.pending.includes(task.threadId) ? t("停止中…") : t("停止任务")}</button></div>
      </div>)}
    </div>
  </Dialog>
}
