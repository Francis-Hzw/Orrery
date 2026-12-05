import { useWorkspaceCommands } from "./commands"
import { ChevronRight, FolderOpen, PanelLeftClose, Plus, Settings2, Users } from "lucide-react"
import { ThreadList } from "../threads/ThreadList"
import { useRunNonce } from "../../lib/useRunNonce"
import type { SettingsState } from "../../lib/useSettings"
import type { SettingsSection } from "../settings/SettingsSections"
import type { BootInfo } from "../../lib/boot"

export function LeftRail({ boot, settings, onOpenSettings, onNavigate, onCollapse }: {
  boot: BootInfo; settings: SettingsState; onOpenSettings: (section: SettingsSection) => void; onNavigate?: () => void; onCollapse?: () => void
}) {
  const commands = useWorkspaceCommands()
  const newTask = commands?.commands.find(command => command.id === "new")
  const runNonce = useRunNonce()
  const workspace = settings.view?.workspace
  const name = workspace?.split(/[\\/]/).filter(Boolean).pop() || "本地工作区"
  return (
    <nav className="rail rail-left" aria-label="主导航">
      {onCollapse ? <div className="navigation-heading"><span className="section-eyebrow">会话导航</span><button type="button" className="icon-button" title="收起会话导航 (Ctrl+B)" aria-label="收起会话导航" aria-expanded={true} aria-controls="workspace-navigation" onClick={onCollapse}><PanelLeftClose size={17} aria-hidden="true" /></button></div> : null}
      <div className="navigation-top">
        <button type="button" className="workspace-switch" title={workspace} onClick={() => onOpenSettings("workspace")} aria-haspopup="dialog">
          <span className="workspace-avatar"><FolderOpen size={18} aria-hidden="true" /></span>
          <span><span className="workspace-caption">当前工作区</span><strong>{name}</strong></span>
          <ChevronRight size={14} aria-hidden="true" />
        </button>
        <button type="button" className="btn btn-primary new-task" disabled={newTask?.disabled} title="新任务 (Ctrl+Shift+N)" onClick={() => { commands?.execute("new"); onNavigate?.() }}>
          <Plus size={15} aria-hidden="true" />新任务<kbd>Ctrl+Shift+N</kbd>
        </button>
      </div>
      <div className="navigation-history"><ThreadList boot={boot} runNonce={runNonce} onNavigate={onNavigate} /></div>
      <div className="navigation-bottom">
        <button type="button" className="nav-item" onClick={() => onOpenSettings("team")} aria-haspopup="dialog"><Users size={16} aria-hidden="true" />团队协作<ChevronRight size={13} aria-hidden="true" /></button>
        <button type="button" className="nav-item" onClick={() => onOpenSettings("model")} aria-haspopup="dialog"><Settings2 size={16} aria-hidden="true" />工作台设置<ChevronRight size={13} aria-hidden="true" /></button>
        <p className="navigation-footnote">{settings.supported ? "记录保存在本机" : "开发模式 · 配置只读"}</p>
      </div>
    </nav>
  )
}
