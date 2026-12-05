import { t, useLocale, getLocale } from "../../lib/i18n"
import { useEffect, useState } from "react"
import { api } from "../../lib/api"
import type { BootInfo } from "../../lib/boot"
interface Task { id: string; calls: number; models: number; searches: number; tokens: number; maxCalls: number; maxTokens: number; status: string; reason: string | null }
export function TaskUsage({ boot, threadId, runNonce }: { boot: BootInfo; threadId: string; runNonce: number }) {
  useLocale()
  const [tasks, setTasks] = useState<Task[]>([])
  const [failure, setFailure] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    const read = () => { if (document.visibilityState === "hidden") return; void api<{ tasks: Task[] }>(boot, "/threads/" + encodeURIComponent(threadId) + "/tasks", undefined, controller.signal).then(data => { if (!controller.signal.aborted) { setTasks(data.tasks); setFailure("") } }, () => { if (!controller.signal.aborted) setFailure(t("任务额度暂不可用")) }) }
    read(); const timer = setInterval(read, 5000)
    document.addEventListener("visibilitychange", read)
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", read) }
  }, [boot, threadId, runNonce])
  const task = tasks[0]
  if (!task && !failure) return null
  return <section className="task-usage" aria-label={t("当前任务额度")}><h3>{t("任务额度")}</h3>
    {task ? <><p className="note">{t("任务 ")}{task.id.slice(0, 8)} · {({ running: t("运行中"), limited: t("额度用尽"), stopped: t("已停止"), interrupted: t("重启中断"), "waiting-or-complete": t("已结束或等待审批") } as Record<string, string>)[task.status] ?? task.status}</p>
      <p>{t("调用 ")}{task.calls} / {task.maxCalls}<br /><span className="note">{t("模型 ")}{task.models}{t(" · 搜索/网页 ")}{task.searches}</span></p>
      <progress max={task.maxCalls} value={task.calls} aria-label={t("任务调用额度")} />
      <p>{t("token 预留 ")}{task.tokens.toLocaleString(getLocale())} / {task.maxTokens.toLocaleString(getLocale())}</p><progress max={task.maxTokens} value={task.tokens} aria-label={t("任务 token 预留额度")} />
      {task.reason ? <p className="warn" role="status">{task.reason}</p> : null}
      </> : null}
    {failure ? <p className="warn" role="status">{failure}</p> : null}
  </section>
}
