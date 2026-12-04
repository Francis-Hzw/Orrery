import { FolderOpen, Settings2, Users, X } from "lucide-react"
import { SettingsForm, SettingsSummaries, type SettingsSection } from "../settings/SettingsSections"
import { TeamSection } from "../team/TeamForm"
import { Dialog } from "./Dialog"
import { Tabs } from "./Tabs"
import type { SettingsState } from "../../lib/useSettings"
import type { BootInfo } from "../../lib/boot"

export function SettingsDialog({ boot, settings, section, onChange, onClose }: {
  boot: BootInfo; settings: SettingsState; section: SettingsSection
  onChange: (section: SettingsSection) => void; onClose: () => void
}) {
  const close = onClose
  return (
    <Dialog label="工作台设置" onClose={close} className="settings-dialog">
      <header className="settings-dialog-head">
        <div><p className="section-eyebrow">Orrery</p><h2>工作台设置</h2></div>
        <button type="button" className="icon-button" aria-label="关闭设置" onClick={close}><X size={18} /></button>
      </header>
      <Tabs label="设置分类" value={section} onChange={onChange} options={[
        { id: "workspace", label: "工作区", icon: <FolderOpen size={15} /> },
        { id: "model", label: "模型", icon: <Settings2 size={15} /> },
        { id: "team", label: "协作", icon: <Users size={15} /> },
      ]}>
        {(id) => !settings.supported ? (
          <div className="dialog-body"><SettingsSummaries settings={settings} /></div>
        ) : settings.failure && (!settings.view || !settings.providers) ? (
          <div className="dialog-body"><p className="warn" role="alert">{settings.failure}</p><button className="btn" type="button" onClick={settings.reload}>重新读取配置</button></div>
        ) : id === "team" ? (
          <TeamSection boot={boot} onClose={close} />
        ) : <SettingsForm key={id} settings={settings} section={id} onClose={close} />}
      </Tabs>
    </Dialog>
  )
}
