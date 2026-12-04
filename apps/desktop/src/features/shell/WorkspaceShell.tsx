import { useCallback, useRef, useState } from "react"
import { CopilotChat } from "@copilotkit/react-core/v2"
import { FolderOpen, Maximize2, Minimize2, PanelLeft, PanelLeftOpen, PanelRight, PanelRightOpen, Settings2, X } from "lucide-react"
import { AppHeader } from "./AppHeader"
import { ApprovalHost } from "../approvals/ApprovalHost"
import { OrreryChatView } from "../chat/Conversation"
import { LeftRail } from "./LeftRail"
import { RightRail, type InspectorTab } from "./RightRail"
import { SettingsDialog } from "./SettingsDialog"
import { Dialog } from "./Dialog"
import { useSettings } from "../../lib/useSettings"
import { useMediaQuery } from "../../lib/useMediaQuery"
import type { SettingsSection } from "../settings/SettingsSections"
import type { BootInfo } from "../../lib/boot"

export function WorkspaceShell({ boot }: { boot: BootInfo }) {
  const settings = useSettings(boot)
  const compact = useMediaQuery("(max-width: 1180px)")
  const mobile = useMediaQuery("(max-width: 780px)")
  const [navigation, setNavigation] = useState(true)
  const [inspector, setInspector] = useState(true)
  const navigationToggle = useRef<HTMLButtonElement>(null)
  const inspectorToggle = useRef<HTMLButtonElement>(null)
  const [navigationDrawer, setNavigationDrawer] = useState(false)
  const [inspectorDrawer, setInspectorDrawer] = useState(false)
  const [focused, setFocused] = useState(false)
  const [tab, setTab] = useState<InspectorTab>("dashboard")
  const [section, setSection] = useState<SettingsSection | null>(null)
  const closeSettings = useCallback(() => setSection(null), [])
  const closeNavigation = useCallback(() => setNavigationDrawer(false), [])
  const closeInspector = useCallback(() => setInspectorDrawer(false), [])
  const openSettings = useCallback((value: SettingsSection) => { setNavigationDrawer(false); setSection(value) }, [])
  const workspace = settings.view?.workspace
  const workspaceName = workspace?.split(/[\\/]/).filter(Boolean).pop() || "本地工作区"
  const model = settings.loading ? "读取模型…" : settings.providers?.model || (settings.supported ? "尚未配置模型" : "开发模式")
  const showNavigation = !focused && navigation && !mobile
  const showInspector = !focused && inspector && !compact
  const navigationExpanded = mobile ? navigationDrawer : showNavigation
  const inspectorExpanded = compact ? inspectorDrawer : showInspector
  const toggleNavigation = () => {
    navigationToggle.current?.focus()
    setFocused(false)
    if (mobile) setNavigationDrawer((value) => !value)
    else setNavigation((value) => focused || !value)
  }
  const toggleInspector = () => {
    inspectorToggle.current?.focus()
    setFocused(false)
    if (compact) setInspectorDrawer((value) => !value)
    else setInspector((value) => focused || !value)
  }

  return (
    <div className="app-shell dark">
      <AppHeader>
        <div className="header-workspace" title={workspace}><FolderOpen size={14} aria-hidden="true" /><span>{workspaceName}</span></div>
        <div className="header-actions" data-tauri-drag-region="false">
          <button type="button" className="model-indicator" onClick={() => openSettings("model")} title={model} aria-label={"模型设置：" + model}><span className="dot" aria-hidden="true" /><span>{model}</span></button>
          <span className="header-divider" aria-hidden="true" />
          <button ref={navigationToggle} type="button" className="icon-button" title={navigationExpanded ? "收起会话导航" : "展开会话导航"} aria-label={navigationExpanded ? "收起会话导航" : "展开会话导航"} aria-expanded={navigationExpanded} aria-controls={mobile ? undefined : "workspace-navigation"}
            onClick={toggleNavigation}><PanelLeft size={17} aria-hidden="true" /></button>
          <button type="button" className="icon-button" title={focused ? "恢复工作台" : "专注对话"} aria-label={focused ? "恢复工作台" : "专注对话"} aria-pressed={focused}
            onClick={() => setFocused((value) => !value)}>{focused ? <Minimize2 size={17} /> : <Maximize2 size={17} />}</button>
          <button ref={inspectorToggle} type="button" className="icon-button" title={inspectorExpanded ? "收起任务面板" : "展开任务面板"} aria-label={inspectorExpanded ? "收起任务面板" : "展开任务面板"} aria-expanded={inspectorExpanded} aria-controls={compact ? undefined : "workspace-inspector"}
            onClick={toggleInspector}><PanelRight size={17} aria-hidden="true" /></button>
          <button type="button" className="icon-button" title="工作台设置" aria-label="工作台设置" aria-haspopup="dialog" onClick={() => openSettings("model")}><Settings2 size={17} /></button>
        </div>
      </AppHeader>
      <div className="app-body" data-navigation={showNavigation} data-inspector={showInspector} data-navigation-available={!focused && !mobile} data-inspector-available={!focused && !compact}>
        <div className="navigation-slot">
          <div id="workspace-navigation" className="rail-content" inert={!showNavigation} aria-hidden={!showNavigation}>{!mobile ? <LeftRail boot={boot} settings={settings} onOpenSettings={openSettings} onCollapse={toggleNavigation} /> : null}</div>
          {!focused && !mobile && !navigation ? <button type="button" className="rail-restore" title="展开会话导航" aria-label="展开会话导航" aria-expanded={false} aria-controls="workspace-navigation" onClick={toggleNavigation}><PanelLeftOpen size={18} aria-hidden="true" /><span>会话导航</span></button> : null}
        </div>
        <main className="stage" aria-label="任务对话"><CopilotChat chatView={OrreryChatView} labels={{ chatConnectingLabel: "正在连接会话…" }} /><ApprovalHost /></main>
        <div className="inspector-slot">
          <div id="workspace-inspector" className="rail-content" inert={!showInspector} aria-hidden={!showInspector}>{!compact ? <RightRail boot={boot} tab={tab} onTabChange={setTab} onCollapse={toggleInspector} /> : null}</div>
          {!focused && !compact && !inspector ? <button type="button" className="rail-restore" title="展开任务面板" aria-label="展开任务面板" aria-expanded={false} aria-controls="workspace-inspector" onClick={toggleInspector}><PanelRightOpen size={18} aria-hidden="true" /><span>任务面板</span></button> : null}
        </div>
      </div>
      {mobile && navigationDrawer ? <Dialog label="会话导航" placement="left" onClose={closeNavigation} className="navigation-dialog">
        <header className="drawer-head"><strong>会话导航</strong><button type="button" className="icon-button" aria-label="关闭会话导航" data-dialog-close onClick={closeNavigation}><X size={18} /></button></header>
        <LeftRail boot={boot} settings={settings} onOpenSettings={openSettings} onNavigate={closeNavigation} />
      </Dialog> : null}
      {compact && inspectorDrawer ? <Dialog label="任务面板" placement="right" onClose={closeInspector} className="inspector-dialog">
        <header className="drawer-head"><strong>任务面板</strong><button type="button" className="icon-button" aria-label="关闭任务面板" data-dialog-close onClick={closeInspector}><X size={18} /></button></header>
        <RightRail boot={boot} tab={tab} onTabChange={setTab} />
      </Dialog> : null}
      {section !== null ? <SettingsDialog boot={boot} settings={settings} section={section} onChange={setSection} onClose={closeSettings} /> : null}
    </div>
  )
}
