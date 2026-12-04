import { useEffect, useState } from "react"
import { api } from "../../lib/api"
import type { BootInfo } from "../../lib/boot"
interface Change { id: string; task: string; path: string; state: string; created: string; kind: string; diff: string }
export function ChangeReview({ boot, threadId, runNonce }: { boot: BootInfo; threadId: string; runNonce: number }) {
  const [rows, setRows] = useState<Change[]>([])
  const [failure, setFailure] = useState("")
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void api<{ changes: Change[] }>(boot, `/threads/${encodeURIComponent(threadId)}/changes`, undefined, controller.signal).then((data) => { if (!controller.signal.aborted) { setRows(data.changes); setFailure("") } }, (error: unknown) => { if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : "读取失败") })
    return () => controller.abort()
  }, [boot, threadId, runNonce, tick])
  async function undo(id: string) {
    setBusy(true); setFailure("")
    try { await api(boot, `/threads/${encodeURIComponent(threadId)}/changes/${encodeURIComponent(id)}/undo`, {}); setConfirm(null); setTick((n) => n + 1) }
    catch (error) { setFailure(error instanceof Error ? error.message : "撤销失败") } finally { setBusy(false) }
  }
  return <section className="change-review" aria-label="任务文件改动">
    <p className="note">记录文件工具的写入，较新的改动排在前面。撤销前检查文件仍与记录一致。Shell 与外部程序的改动不在此记录中。</p>
    <button type="button" className="btn btn-ghost" onClick={() => setTick((n) => n + 1)}>刷新改动</button>
    {failure ? <p className="warn" role="alert">{failure}</p> : null}
    {rows.length === 0 ? <p className="empty">暂无文件工具改动</p> : rows.map((row) => <details key={row.id} className="change-entry">
      <summary title={row.path}>{row.path.split(/[\\/]/).pop()} · {row.state === "undone" ? "已撤销" : row.state === "failed" ? "未写入" : row.kind === "created" ? "新建" : "修改"}</summary>
      <p className="note">{row.path}<br />任务 {row.task.slice(0, 8)} · {new Date(row.created).toLocaleString()}</p>
      <pre className="approval-diff">{row.diff}</pre>
      {["applied", "pending"].includes(row.state) ? confirm === row.id ? <div className="actions"><span className="note">{row.kind === "created" ? "撤销将删除该新建文件。" : "恢复为这次改动前的内容？"}</span><button type="button" className="btn" disabled={busy} onClick={() => void undo(row.id)}>确认撤销</button><button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setConfirm(null)}>取消</button></div> : <button type="button" className="btn" disabled={busy} onClick={() => setConfirm(row.id)}>撤销这次改动</button> : null}
    </details>)}
  </section>
}
