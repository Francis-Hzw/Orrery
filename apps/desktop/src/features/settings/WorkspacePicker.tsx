import { t, useLocale } from "../../lib/i18n"
import { useId, useState } from "react"
import { FolderPlus } from "lucide-react"
import { pickFolder } from "../../lib/settings"
import type { SettingsState } from "../../lib/useSettings"

/** Native selection keeps arrow keys, type-ahead and focus behavior familiar. */
export function WorkspacePicker({ settings }: { settings: SettingsState }) {
  useLocale()
  const id = useId()
  const [picking, setPicking] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const current = settings.view?.workspace ?? ""
  const paths = settings.view?.workspaces ?? (current ? [current] : [])
  const busy = settings.busy || settings.loading || picking || !settings.view
  const name = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path

  async function add() {
    setPicking(true); setFailure(null)
    try {
      const chosen = await pickFolder(current)
      if (chosen && chosen !== current) await settings.save({ workspace: chosen })
    } catch (error) { setFailure(error instanceof Error ? error.message : String(error)) }
    finally { setPicking(false) }
  }

  return <div className="workspace-picker">
    <label className="workspace-caption" htmlFor={id}>{t("工作区")}{settings.busy ? t(" · 切换中…") : ""}</label>
    <div className="workspace-picker-controls">
      <select id={id} className="field-input" value={current} disabled={busy} title={current}
        onChange={event => { setFailure(null); void settings.save({ workspace: event.target.value }) }}>
        {paths.length ? paths.map(path => <option key={path} value={path}>{settings.view?.unavailableWorkspaces?.includes(path) ? t("[失效] ") : ""}{name(path)} — {path}</option>) : <option value="">{t("读取工作区…")}</option>}
      </select>
      <button type="button" className="icon-button" disabled={busy} title={t("添加文件夹并切换")} aria-label={t("添加文件夹并切换")} onClick={() => void add()}><FolderPlus size={16} aria-hidden="true" /></button>
    </div>
    {failure || settings.failure ? <p className="warn" role="alert">{failure ?? settings.failure}</p> : null}
    {settings.workspaceUnavailable ? <p className="warn" role="status">{t("目录无法访问，请选择其他工作区。")}</p> : null}
    {settings.failure || settings.workspaceBlocked || settings.workspaceUnavailable ? <button type="button" className="btn" disabled={settings.busy || picking} onClick={() => void settings.recover()}>{t("重新连接并核对工作区")}</button> : null}
  </div>
}
