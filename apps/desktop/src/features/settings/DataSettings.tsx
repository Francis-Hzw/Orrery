import { useEffect, useState } from "react"
import { invoke } from "@tauri-apps/api/core"
import { open, save } from "@tauri-apps/plugin-dialog"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import { api } from "../../lib/api"
import type { BootInfo } from "../../lib/boot"

export function DataSettings({ boot }: { boot: BootInfo }) {
  const chat = useCopilotChatConfiguration()
  const threadId = chat?.threadId
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [message, setMessage] = useState("")
  useEffect(() => { let active = true; void invoke<string | null>("data_operation_result").then(value => { if (active && value) setMessage("上次操作：" + value) }, () => {}); return () => { active = false } }, [])
  async function archive(restore: boolean) {
    setBusy(true); setMessage("")
    let paused = false
    try {
      const path = restore ? await open({ multiple: false, directory: false, title: "选择 Orrery 备份", filters: [{ name: "Orrery 备份", extensions: ["orrery"] }] })
        : await save({ title: "保存 Orrery 备份", defaultPath: "Orrery-backup.orrery", filters: [{ name: "Orrery 备份", extensions: ["orrery"] }] })
      if (typeof path !== "string") return
      await api(boot, "/maintenance", { enabled: true }); paused = true
      await invoke(restore ? "restore_backup" : "create_backup", { path, ...(restore ? { confirmed: true } : {}) })
      setMessage(restore ? "恢复完成，正在重启服务。恢复前数据保留在应用数据目录的 recovery 文件夹。" : "备份已保存，正在重启服务。")
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)) }
    finally { if (paused) await api(boot, "/maintenance", { enabled: false }).catch(() => {}); setBusy(false) }
  }
  async function markdown() {
    if (!threadId) return
    setBusy(true); setMessage("")
    try {
      const path = await save({ title: "导出当前会话", defaultPath: "Orrery-conversation.md", filters: [{ name: "Markdown", extensions: ["md"] }] })
      if (!path) return
      const data = await api<{ markdown: string }>(boot, "/threads/" + encodeURIComponent(threadId) + "/export")
      await invoke("export_markdown", { path, text: data.markdown })
      setMessage("会话已导出。")
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)) } finally { setBusy(false) }
  }
  return <div className="dialog-body data-settings">
    <h3>备份与恢复</h3>
    <p className="note">备份包含会话、上下文、文件改动记录、任务额度、团队与非敏感策略。默认排除 API Key、接口与代理地址、日志、缓存和工作区文件。会话与代码片段可能包含你自行输入的敏感信息，请妥善保存。</p>
    <p className="note">操作会短暂重启后台服务，请先停止任务。恢复会替换当前会话与记录，保留本机凭据和工作区位置；恢复前会自动保留原数据副本。</p>
    <div className="actions"><button type="button" className="btn" disabled={busy} onClick={() => void archive(false)}>创建备份</button></div>
    <label className="check"><input type="checkbox" checked={confirm} disabled={busy} onChange={e => setConfirm(e.target.checked)} /><span>确认用备份替换当前应用数据</span></label>
    <div className="actions"><button type="button" className="btn" disabled={busy || !confirm} onClick={() => void archive(true)}>选择备份并恢复</button></div>
    <h3>导出会话</h3><p className="note">导出当前会话的用户与助手正文为 Markdown，排除工具原始结果、系统提示和配置凭据。</p>
    <button type="button" className="btn" disabled={busy || !threadId} onClick={() => void markdown()}>导出当前会话</button>
    {busy ? <p className="note" role="status">正在处理，请等待…</p> : null}
    {message ? <p className="note" role="status">{message}</p> : null}
  </div>
}
