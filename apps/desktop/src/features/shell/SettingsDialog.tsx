import { t, useLocale } from "../../lib/i18n"
import { RuntimeSettings } from "../settings/RuntimeSettings"
import { DataSettings } from "../settings/DataSettings"
import { FolderOpen, Languages, Search, Settings2, Users, X } from "lucide-react"
import { AppearanceSettings } from '../settings/AppearanceSettings'
import { ExtensionsSettings } from '../settings/ExtensionsSettings'
import { PluginsSettings } from '../settings/PluginsSettings'
import { SearchSettings } from "../settings/SearchSettings"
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
  useLocale()
  const close = onClose
  return (
    <Dialog label={t("工作台设置")} onClose={close} className="settings-dialog">
      <header className="settings-dialog-head">
        <div><p className="section-eyebrow">Orrery</p><h2>{t("工作台设置")}</h2></div>
        <button type="button" className="icon-button" aria-label={t("关闭设置")} data-dialog-close onClick={close}><X size={18} /></button>
      </header>
      <Tabs label={t("设置分类")} orientation="vertical" value={section} onChange={onChange} options={[
        { id: "workspace", label: t("工作区"), icon: <FolderOpen size={15} /> },
        { id: "model", label: t("模型"), icon: <Settings2 size={15} /> },
        { id: "search", label: t("联网搜索"), icon: <Search size={15} /> },
        { id: "extensions", label: t("扩展") },
        { id: "plugins", label: t("插件") },
        { id: "runtime", label: t("运行") },
        { id: "data", label: t("数据") },
        { id: "team", label: t("协作"), icon: <Users size={15} /> },
        { id: "appearance", label: t("外观"), icon: <Languages size={15} /> },
      ]}>
        {(id) => id === 'plugins' ? <PluginsSettings boot={boot} workspace={settings.view?.workspace} /> : id === 'extensions' ? <ExtensionsSettings boot={boot} workspace={settings.view?.workspace} /> : id === 'appearance' ? <AppearanceSettings /> : !settings.supported ? (
          <div className="dialog-body"><SettingsSummaries settings={settings} /></div>
        ) : settings.failure && (!settings.view || !settings.providers) ? (
          <div className="dialog-body"><p className="warn" role="alert">{settings.failure}</p><button className="btn" type="button" onClick={settings.reload}>{t("重新读取配置")}</button></div>
        ) : id === "runtime" ? (<RuntimeSettings boot={boot} settings={settings} onClose={close} />) : id === "data" ? (<DataSettings boot={boot} />) : id === "team" ? (
          <TeamSection boot={boot} onClose={close} />
        ) : id === "search" ? (
          <SearchSettings boot={boot} settings={settings} onClose={close} />
        ) : <SettingsForm key={id} settings={settings} section={id} onClose={close} />}
      </Tabs>
    </Dialog>
  )
}
