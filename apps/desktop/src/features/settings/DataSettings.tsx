import { t, useLocale } from "../../lib/i18n"
import { useEffect, useState } from "react"
import { invoke } from "@tauri-apps/api/core"
import { open, save } from "@tauri-apps/plugin-dialog"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import { api } from "../../lib/api"
import type { BootInfo } from "../../lib/boot"

export function DataSettings({ boot }: { boot: BootInfo }) {
  useLocale()
  const chat = useCopilotChatConfiguration()
  const threadId = chat?.threadId
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [message, setMessage] = useState("")
  useEffect(() => { let active = true; void invoke<string | null>("data_operation_result").then(value => { if (active && value) setMessage(t("上次操作：") + value) }, () => {}); return () => { active = false } }, [])
  async function archive(restore: boolean) {
    setBusy(true); setMessage("")
    let paused = false
    try {
      const path = restore ? await open({ multiple: false, directory: false, title: t("选择 Orrery 备份"), filters: [{ name: t("Orrery 备份"), extensions: ["orrery"] }] })
        : await save({ title: t("保存 Orrery 备份"), defaultPath: "Orrery-backup.orrery", filters: [{ name: t("Orrery 备份"), extensions: ["orrery"] }] })
      if (typeof path !== "string") return
      await api(boot, "/maintenance", { enabled: true }); paused = true
      await invoke(restore ? "restore_backup" : "create_backup", { path, ...(restore ? { confirmed: true } : {}) })
      setMessage(restore ? t("恢复完成，正在重启服务。恢复前数据保留在应用数据目录的 recovery 文件夹。") : t("备份已保存，正在重启服务。"))
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)) }
    finally { if (paused) await api(boot, "/maintenance", { enabled: false }).catch(() => {}); setBusy(false) }
  }
  async function markdown() {
    if (!threadId) return
    setBusy(true); setMessage("")
    try {
      const path = await save({ title: t("导出当前会话"), defaultPath: "Orrery-conversation.md", filters: [{ name: "Markdown", extensions: ["md"] }] })
      if (!path) return
      const data = await api<{ markdown: string }>(boot, "/threads/" + encodeURIComponent(threadId) + "/export")
      await invoke("export_markdown", { path, text: data.markdown })
      setMessage(t("会话已导出。"))
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)) } finally { setBusy(false) }
  }
  return <div className="dialog-body data-settings">
    <h3>{t("备份与恢复")}</h3>
    <p className="note">{t("备份不含 API Key 和工作区文件，内容可能含会话中的敏感信息。")}</p>
    <details className="help-details"><summary>{t("备份范围")}</summary><p className="note">{t("包含会话、上下文、改动记录、任务额度、团队与非敏感策略；不含接口和代理地址、日志及缓存。")}</p></details>
    <p className="note">{t("请先停止任务，操作将重启后台服务。恢复会替换当前记录，并自动保留恢复前副本；本机凭据和工作区位置不变。")}</p>
    <div className="actions"><button type="button" className="btn" disabled={busy} onClick={() => void archive(false)}>{t("创建备份")}</button></div>
    <label className="check"><input type="checkbox" checked={confirm} disabled={busy} onChange={e => setConfirm(e.target.checked)} /><span>{t("确认用备份替换当前应用数据")}</span></label>
    <div className="actions"><button type="button" className="btn" disabled={busy || !confirm} onClick={() => void archive(true)}>{t("选择备份并恢复")}</button></div>
    <h3>{t("导出会话")}</h3><p className="note">{t("导出用户与助手正文为 Markdown。")}</p>
    <button type="button" className="btn" disabled={busy || !threadId} onClick={() => void markdown()}>{t("导出当前会话")}</button>
    {busy ? <p className="note" role="status">{t("正在处理，请等待…")}</p> : null}
    {message ? <p className="note" role="status">{message}</p> : null}
  </div>
}
