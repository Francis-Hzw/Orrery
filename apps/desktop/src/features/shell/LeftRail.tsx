import { t, useLocale } from "../../lib/i18n"
import { useWorkspaceCommands } from "./commands"
import { ChevronRight, PanelLeftClose, Plus, Settings2, Users } from "lucide-react"
import { WorkspacePicker } from "../settings/WorkspacePicker"
import { ThreadList } from "../threads/ThreadList"
import { useRunNonce } from "../../lib/useRunNonce"
import type { SettingsState } from "../../lib/useSettings"
import type { SettingsSection } from "../settings/SettingsSections"
import type { BootInfo } from "../../lib/boot"

export function LeftRail({ boot, settings, onOpenSettings, onNavigate, onCollapse }: {
  boot: BootInfo; settings: SettingsState; onOpenSettings: (section: SettingsSection) => void; onNavigate?: () => void; onCollapse?: () => void
}) {
  useLocale()
  const commands = useWorkspaceCommands()
  const newTask = commands?.commands.find(command => command.id === "new")
  const runNonce = useRunNonce()
  const workspace = settings.view?.workspace
  return (
    <nav className="rail rail-left" aria-label={t("主导航")}>
      {onCollapse ? <div className="navigation-heading"><span className="section-eyebrow">{t("会话导航")}</span><button type="button" className="icon-button" title={t("收起会话导航 (Ctrl+B)")} aria-label={t("收起会话导航")} aria-expanded={true} aria-controls="workspace-navigation" onClick={onCollapse}><PanelLeftClose size={17} aria-hidden="true" /></button></div> : null}
      <div className="navigation-top">
        {settings.supported ? <WorkspacePicker settings={settings} /> : <button type="button" className="workspace-switch" onClick={() => onOpenSettings("workspace")}>{t("本地工作区 · 配置只读")}</button>}
        <button type="button" className="btn btn-primary new-task" disabled={newTask?.disabled} title={t("新任务 (Ctrl+Shift+N)")} onClick={() => { commands?.execute("new"); onNavigate?.() }}>
          <Plus size={15} aria-hidden="true" />{t("新任务")}<kbd>Ctrl+Shift+N</kbd>
        </button>
      </div>
      <div className="navigation-history"><ThreadList boot={boot} runNonce={runNonce} currentWorkspace={workspace} settings={settings} onNavigate={onNavigate} /></div>
      <div className="navigation-bottom">
        <button type="button" className="nav-item" onClick={() => onOpenSettings("team")} aria-haspopup="dialog"><Users size={16} aria-hidden="true" />{t("团队协作")}<ChevronRight size={13} aria-hidden="true" /></button>
        <button type="button" className="nav-item" onClick={() => onOpenSettings("model")} aria-haspopup="dialog"><Settings2 size={16} aria-hidden="true" />{t("工作台设置")}<ChevronRight size={13} aria-hidden="true" /></button>
      </div>
    </nav>
  )
}
