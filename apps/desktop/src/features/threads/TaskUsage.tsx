import { useEffect, useState } from "react"
import { api } from "../../lib/api"
import type { BootInfo } from "../../lib/boot"
interface Task { id: string; calls: number; models: number; searches: number; tokens: number; maxCalls: number; maxTokens: number; status: string; reason: string | null }
export function TaskUsage({ boot, threadId, runNonce }: { boot: BootInfo; threadId: string; runNonce: number }) {
  const [tasks, setTasks] = useState<Task[]>([])
  const [failure, setFailure] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    const read = () => { if (document.visibilityState === "hidden") return; void api<{ tasks: Task[] }>(boot, "/threads/" + encodeURIComponent(threadId) + "/tasks", undefined, controller.signal).then(data => { if (!controller.signal.aborted) { setTasks(data.tasks); setFailure("") } }, () => { if (!controller.signal.aborted) setFailure("任务额度暂不可用") }) }
    read(); const timer = setInterval(read, 5000)
    document.addEventListener("visibilitychange", read)
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", read) }
  }, [boot, threadId, runNonce])
  const task = tasks[0]
  return <section className="task-usage" aria-label="当前任务额度"><h3>任务额度</h3>
    {task ? <><p className="note">任务 {task.id.slice(0, 8)} · {({ running: "运行中", limited: "额度用尽", stopped: "已停止", interrupted: "重启中断", "waiting-or-complete": "已结束或等待审批" } as Record<string, string>)[task.status] ?? task.status}</p>
      <p>调用 {task.calls} / {task.maxCalls}<br /><span className="note">模型 {task.models} · 搜索/网页 {task.searches}</span></p>
      <progress max={task.maxCalls} value={task.calls} aria-label="任务调用额度" />
      <p>token 预留 {task.tokens.toLocaleString()} / {task.maxTokens.toLocaleString()}</p><progress max={task.maxTokens} value={task.tokens} aria-label="任务 token 预留额度" />
      {task.reason ? <p className="warn" role="status">{task.reason}</p> : null}
      <p className="note">预算预留量，供应商实际用量见下方统计。额度在「工作台设置 → 运行」配置。</p></> : <p className="note">新任务开始后显示，审批续跑沿用原额度。</p>}
    {failure ? <p className="warn" role="status">{failure}</p> : null}
  </section>
}
