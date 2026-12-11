import { t, useLocale } from "../../lib/i18n"
import { useCallback, useEffect, useRef, useState } from "react"
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react"
import { CopilotChat, useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import { ChartNoAxesCombined, Clock3, FileDiff, FolderOpen, Keyboard, Maximize2, Minimize2, PanelLeft, PanelLeftOpen, PanelRight, PanelRightOpen, Plus, Search, Settings2, Square, Users, X, Puzzle } from "lucide-react"
import { usePlugins } from '../plugins/PluginProvider'
import { PluginPanel } from '../plugins/PluginPanel'
import { useComposerDraft } from '../chat/ComposerDraft'
import { api } from '../../lib/api'
import { pluginsChanged } from '../../lib/plugins'
import { AppHeader } from "./AppHeader"
import { ApprovalHost } from "../approvals/ApprovalHost"
import { OrreryChatView } from "../chat/Conversation"
import { LeftRail } from "./LeftRail"
import { RightRail, type InspectorTab } from "./RightRail"
import { SettingsDialog } from "./SettingsDialog"
import { Dialog } from "./Dialog"
import { RunningTasksDialog } from "./RunningTasksDialog"
import { useRunningTasks } from "../../lib/useRunningTasks"
import { CommandMenu } from "./CommandMenu"
import { commandForKey, WorkspaceCommands, type WorkspaceCommand } from "./commands"
import { useSettings } from "../../lib/useSettings"
import { useMediaQuery } from "../../lib/useMediaQuery"
import type { SettingsSection } from "../settings/SettingsSections"
import type { BootInfo } from "../../lib/boot"

export function WorkspaceShell({ boot, onBootChanged }: { boot: BootInfo; onBootChanged: (boot: BootInfo) => void }) {
  useLocale()
  const chat = useCopilotChatConfiguration()
  const settings = useSettings(boot, () => chat?.startNewThread(), onBootChanged)
  const tasks = useRunningTasks(boot)
  const [tasksOpen, setTasksOpen] = useState(false)
  const closeTasks = useCallback(() => setTasksOpen(false), [])
  const workspaceBlocked = settings.workspaceBlocked || settings.workspaceUnavailable
  const compact = useMediaQuery("(max-width: 1079px)")
  const mobile = useMediaQuery("(max-width: 759px)")
  const [navigation, setNavigation] = useState(true)
  const [inspector, setInspector] = useState(true)
  const navigationToggle = useRef<HTMLButtonElement>(null)
  const inspectorToggle = useRef<HTMLButtonElement>(null)
  const [navigationDrawer, setNavigationDrawer] = useState(false)
  const [inspectorDrawer, setInspectorDrawer] = useState(false)
  const [focused, setFocused] = useState(false)
  const [tab, setTab] = useState<InspectorTab>("dashboard")
  const [section, setSection] = useState<SettingsSection | null>(null)
  const [menu, setMenu] = useState<null | { x: number; y: number } | "palette">(null)
  const [running, setRunning] = useState(false)
  const stop = useRef<(() => void) | undefined>(undefined)
  const setRunState = useCallback((value: boolean, action?: () => void) => { setRunning(value); stop.current = action }, [])
  const closeMenu = useCallback(() => setMenu(null), [])
  const closeSettings = useCallback(() => setSection(null), [])
  const closeNavigation = useCallback(() => setNavigationDrawer(false), [])
  const closeInspector = useCallback(() => setInspectorDrawer(false), [])
  const openSettings = useCallback((value: SettingsSection) => { setNavigationDrawer(false); setInspectorDrawer(false); setSection(value) }, [])
  const workspace = settings.view?.workspace
  const { catalog } = usePlugins()
  const { choose } = useComposerDraft()
  const [pluginPanel, setPluginPanel] = useState<{ pluginId: string; id: string } | null>(null)
  const [pluginFailure, setPluginFailure] = useState(false)
  const closePluginPanel = useCallback(() => setPluginPanel(null), [])
  useEffect(() => {
    if (pluginPanel && !catalog.panels.some(panel => panel.pluginId === pluginPanel.pluginId && panel.id === pluginPanel.id)) setPluginPanel(null)
  }, [catalog, pluginPanel])
  const prepareDraft = (text: string) => { choose(text); setPluginPanel(null); setMenu(null) }
  const selectPluginTheme = async (theme: string) => {
    setPluginFailure(false)
    try { await api(boot, '/extensions', { type: 'select-theme', theme }); pluginsChanged() }
    catch { setPluginFailure(true) }
  }
  const workspaceName = workspace?.split(/[\\/]/).filter(Boolean).pop() || t("本地工作区")
  const model = settings.loading ? t("读取模型…") : settings.providers?.model || (settings.supported ? t("尚未配置模型") : t("开发模式"))
  const showNavigation = !focused && navigation && !mobile
  const showInspector = !focused && inspector && !compact
  const navigationExpanded = mobile ? navigationDrawer : showNavigation
  const inspectorExpanded = compact ? inspectorDrawer : showInspector
  const toggleNavigation = () => {
    navigationToggle.current?.focus({ preventScroll: true })
    setFocused(false)
    if (mobile) setNavigationDrawer(value => !value)
    else setNavigation(value => focused || !value)
  }
  const toggleInspector = () => {
    inspectorToggle.current?.focus({ preventScroll: true })
    setFocused(false)
    if (compact) setInspectorDrawer(value => !value)
    else setInspector(value => focused || !value)
  }
  const revealInspector = (value: InspectorTab) => {
    setFocused(false); setTab(value); setInspector(true)
    if (compact) setInspectorDrawer(true)
  }
  const focusComposer = () => document.querySelector<HTMLTextAreaElement>(".chat-input")?.focus({ preventScroll: true })
  const focusPane = (direction: number) => {
    const panes = ['#workspace-navigation button', '.chat-input', '#workspace-inspector [role="tab"][aria-selected="true"]']
      .map(selector => document.querySelector<HTMLElement>(selector))
      .filter((element): element is HTMLElement => Boolean(element && !element.closest('[inert]') && element.getClientRects().length))
    const current = document.activeElement?.closest('#workspace-navigation, #workspace-stage, #workspace-inspector')
    const index = panes.findIndex(element => current?.contains(element))
    const next = index < 0 ? (direction > 0 ? 0 : panes.length - 1) : (index + direction + panes.length) % panes.length
    panes[next]?.focus({ preventScroll: true })
  }
  const searchThreads = () => {
    setFocused(false); setNavigation(true)
    if (mobile) setNavigationDrawer(true)
    window.setTimeout(() => {
      const input = document.querySelector<HTMLInputElement>('.thread-search input')
      const disclosure = input?.closest("details")
      if (disclosure) disclosure.open = true
      input?.focus({ preventScroll: true })
    }, 0)
  }
  const commands: WorkspaceCommand[] = [
    { id: "new", label: t("新任务"), group: t("任务"), shortcut: "Ctrl+Shift+N", icon: <Plus size={15} />, disabled: running || settings.busy || workspaceBlocked, run: () => { chat?.startNewThread(); setNavigationDrawer(false); window.setTimeout(focusComposer, 0) } },
    { id: "search", label: t("搜索会话"), group: t("任务"), shortcut: "Ctrl+Shift+F", icon: <Search size={15} />, run: searchThreads },
    { id: "compose", label: t("聚焦输入框"), group: t("任务"), shortcut: "Ctrl+L", icon: <Keyboard size={15} />, run: focusComposer },
    { id: "stop", label: t("停止当前任务"), group: t("任务"), shortcut: "Ctrl+Shift+.", icon: <Square size={13} />, disabled: !running, run: () => stop.current?.() },
    { id: "running-tasks", label: t("所有工作区的运行任务"), group: t("任务"), shortcut: "Ctrl+Shift+J", icon: <Clock3 size={15} />, run: () => { setNavigationDrawer(false); setInspectorDrawer(false); setTasksOpen(true) } },
    { id: "navigation", label: t("会话导航"), group: t("视图"), shortcut: "Ctrl+B", icon: <PanelLeft size={15} />, checked: navigationExpanded, run: toggleNavigation },
    { id: "inspector", label: t("任务检查器"), group: t("视图"), shortcut: "Ctrl+Shift+B", icon: <PanelRight size={15} />, checked: inspectorExpanded, run: toggleInspector },
    { id: "focus", label: focused ? t("退出专注模式") : t("专注模式"), group: t("视图"), icon: focused ? <Minimize2 size={15} /> : <Maximize2 size={15} />, checked: focused, run: () => setFocused(value => !value) },
    { id: "next-pane", label: t("下一个区域"), group: t("视图"), shortcut: "F6", run: () => focusPane(1) },
    { id: "previous-pane", label: t("上一个区域"), group: t("视图"), shortcut: "Shift+F6", run: () => focusPane(-1) },
    { id: "dashboard", label: t("用量与上下文"), group: t("检查"), shortcut: "Ctrl+Alt+1", icon: <ChartNoAxesCombined size={15} />, run: () => revealInspector("dashboard") },
    { id: "changes", label: t("改动审阅"), group: t("检查"), shortcut: "Ctrl+Alt+2", icon: <FileDiff size={15} />, run: () => revealInspector("changes") },
    { id: "timeline", label: t("执行时间线"), group: t("检查"), shortcut: "Ctrl+Alt+3", icon: <Clock3 size={15} />, run: () => revealInspector("timeline") },
    { id: "team", label: t("协作状态"), group: t("检查"), shortcut: "Ctrl+Alt+4", icon: <Users size={15} />, run: () => revealInspector("team") },
    { id: "settings", label: t("工作台设置"), group: t("工作台"), shortcut: "Ctrl+,", icon: <Settings2 size={15} />, run: () => openSettings("model") },
    { id: "workspace", label: t("选择工作区"), group: t("工作台"), icon: <FolderOpen size={15} />, run: () => openSettings("workspace") },
    { id: "commands", label: t("所有命令"), group: t("工作台"), shortcut: "Ctrl+Shift+P", icon: <Keyboard size={15} />, run: () => setMenu("palette") },
    { id: 'plugins', label: t('插件管理'), group: t('工作台'), icon: <Puzzle size={15} />, run: () => openSettings('plugins') },
    ...catalog.panels.map(panel => ({ id: 'plugin-panel/' + panel.pluginId + '/' + panel.id, label: panel.title, group: t('插件'), icon: <Puzzle size={15} />, run: () => setPluginPanel({ pluginId: panel.pluginId, id: panel.id }) })),
    ...catalog.commands.map(command => ({ id: 'plugin-command/' + command.pluginId + '/' + command.id, label: command.title, group: t('插件'), icon: <Puzzle size={15} />, run: () => {
      const action = command.action
      if (action.type === 'open-panel') setPluginPanel({ pluginId: command.pluginId, id: action.panel })
      else if (action.type === 'compose') prepareDraft(action.text)
      else void selectPluginTheme(command.pluginId + '/' + action.theme)
    } })),
  ]
  const execute = (id: string) => { const command = commands.find(item => item.id === id); if (command && !command.disabled) command.run() }
  const commandRef = useRef(execute)
  commandRef.current = execute
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.getModifierState("AltGraph") || document.querySelector('[aria-modal="true"], [role="menu"]')) return
      const id = commandForKey(event)
      if (!id) return
      event.preventDefault(); commandRef.current(id)
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [])
  const context = (event: ReactMouseEvent | ReactKeyboardEvent) => {
    if (event.target instanceof Element && event.target.closest('input, textarea, select, a, pre, code, [contenteditable="true"], .conv-bubble')) return
    if (window.getSelection()?.toString()) return
    event.preventDefault()
    const rect = (event.target as Element).getBoundingClientRect()
    setMenu("clientX" in event && event.clientX > 0 ? { x: event.clientX, y: event.clientY } : { x: rect.left + 12, y: rect.top + 24 })
  }
  const commandState = { commands, execute, setRunState, workspaceBusy: settings.busy || workspaceBlocked }
  return <WorkspaceCommands.Provider value={commandState}>
    <div className="app-shell desktop-workbench dark" onContextMenu={context} onKeyDown={event => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) context(event) }}>
      <a className="skip-link" href="#workspace-stage" onClick={event => { event.preventDefault(); focusComposer() }}>{t("跳到任务输入")}</a>
      <AppHeader><div className="header-workspace" title={workspace}><FolderOpen size={13} aria-hidden="true" /><span>{workspaceName}</span></div><span className="header-caption">{t("任务工作台")}</span></AppHeader>
      <div className="workbench-toolbar" role="toolbar" aria-label={t("工作台命令")} onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"))
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        if (index < 0) return
        event.preventDefault()
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + items.length) % items.length
        items[next]?.focus()
      }}>
        <button className="toolbar-button toolbar-primary" type="button" disabled={running || settings.busy || workspaceBlocked} onClick={() => execute("new")} title={t("新任务 (Ctrl+Shift+N)")}><Plus size={15} aria-hidden="true" />{t("新任务")}</button>
        <button className="toolbar-button" type="button" onClick={() => execute("search")} title={t("搜索会话 (Ctrl+Shift+F)")}><Search size={15} aria-hidden="true" /><span>{t("搜索")}</span></button>
        <span className="toolbar-divider" />
        <button ref={navigationToggle} type="button" className="toolbar-button" title={t("会话导航 (Ctrl+B)")} aria-label={navigationExpanded ? t("收起会话导航") : t("展开会话导航")} aria-expanded={navigationExpanded} aria-controls={mobile ? undefined : "workspace-navigation"} onClick={() => execute("navigation")}><PanelLeft size={15} aria-hidden="true" /><span>{t("会话")}</span></button>
        <button ref={inspectorToggle} type="button" className="toolbar-button" title={t("任务检查器 (Ctrl+Shift+B)")} aria-label={inspectorExpanded ? t("收起任务检查器") : t("展开任务检查器")} aria-expanded={inspectorExpanded} aria-controls={compact ? undefined : "workspace-inspector"} onClick={() => execute("inspector")}><PanelRight size={15} aria-hidden="true" /><span>{t("检查器")}</span></button>
        <button type="button" className="toolbar-button toolbar-icon" title={focused ? t("退出专注模式") : t("专注模式")} aria-label={focused ? t("退出专注模式") : t("专注模式")} aria-pressed={focused} onClick={() => execute("focus")}>{focused ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>
        <span className="toolbar-divider" />
        <button type="button" className="toolbar-button toolbar-stop" disabled={!running} title={t("停止当前任务 (Ctrl+Shift+.)")} onClick={() => execute("stop")}><Square size={12} aria-hidden="true" /><span>{t("停止")}</span></button>
        <button type="button" className="toolbar-button" title={tasks.failure ? t("任务状态读取失败，打开后重试") : t("查看所有工作区的运行任务")} aria-label={t("所有工作区的运行任务{0}", tasks.failure ? t("，状态未知") : t("，{0} 个", tasks.tasks.length))} onClick={() => execute("running-tasks")}><Clock3 size={14} aria-hidden="true" /><span>{t("任务")}</span><b>{tasks.failure ? "?" : tasks.tasks.length || ""}</b></button>
        <div className="toolbar-spacer" />
        <button type="button" className="toolbar-button" title={t('插件管理')} onClick={() => execute('plugins')}><Puzzle size={15} /><span>{t('插件')}</span></button>
        <button type="button" className="model-indicator" onClick={() => execute("settings")} title={t("模型设置：") + model}><span className="dot" aria-hidden="true" /><span>{model}</span></button>
        <button type="button" className="toolbar-button" title={t("所有命令 (Ctrl+Shift+P)")} onClick={() => execute("commands")}><Keyboard size={15} aria-hidden="true" /><span>{t("命令")}</span></button>
        <button type="button" className="toolbar-button toolbar-icon" title={t("工作台设置 (Ctrl+,)")} aria-label={t("工作台设置")} onClick={() => execute("settings")}><Settings2 size={15} /></button>
      </div>
      <div className="app-body" data-navigation={showNavigation} data-inspector={showInspector} data-navigation-available={!focused && !mobile} data-inspector-available={!focused && !compact}>
        <div className="navigation-slot">
          <div id="workspace-navigation" className="rail-content" inert={!showNavigation} aria-hidden={!showNavigation}>{!mobile ? <LeftRail boot={boot} settings={settings} onOpenSettings={openSettings} onCollapse={toggleNavigation} /> : null}</div>
          {!focused && !mobile && !navigation ? <button type="button" className="rail-restore" title={t("展开会话导航 (Ctrl+B)")} aria-label={t("展开会话导航")} aria-expanded={false} aria-controls="workspace-navigation" onClick={toggleNavigation}><PanelLeftOpen size={17} aria-hidden="true" /><span>{t("会话")}</span></button> : null}
        </div>
        <main id="workspace-stage" className="stage" aria-label={t("任务对话")} tabIndex={-1}><CopilotChat chatView={OrreryChatView} labels={{ chatConnectingLabel: t("正在连接会话…") }} /><ApprovalHost /></main>
        <div className="inspector-slot">
          <div id="workspace-inspector" className="rail-content" inert={!showInspector} aria-hidden={!showInspector}>{!compact ? <RightRail boot={boot} tab={tab} onTabChange={setTab} onCollapse={toggleInspector} /> : null}</div>
          {!focused && !compact && !inspector ? <button type="button" className="rail-restore" title={t("展开任务检查器 (Ctrl+Shift+B)")} aria-label={t("展开任务检查器")} aria-expanded={false} aria-controls="workspace-inspector" onClick={toggleInspector}><PanelRightOpen size={17} aria-hidden="true" /><span>{t("检查器")}</span></button> : null}
        </div>
      </div>
      <footer className="workbench-status" aria-label={t("工作台状态")}><span className={"status-indicator" + (running ? " is-running" : "")}><span className="dot" aria-hidden="true" />{running ? t("任务运行中") : t("就绪")}</span><span className="status-workspace" title={workspace}>{workspaceName}</span><span>{settings.supported ? t("本机存储") : t("开发模式")}</span><button type="button" onClick={() => execute("compose")}>{t("输入 ")}<kbd>Ctrl+L</kbd></button><button type="button" onClick={() => execute("commands")}>{t("命令 ")}<kbd>Ctrl+Shift+P</kbd></button></footer>
      {mobile && navigationDrawer ? <Dialog label={t("会话导航")} placement="left" onClose={closeNavigation} className="navigation-dialog"><header className="drawer-head"><strong>{t("会话导航")}</strong><button type="button" className="icon-button" aria-label={t("关闭会话导航")} data-dialog-close onClick={closeNavigation}><X size={18} /></button></header><LeftRail boot={boot} settings={settings} onOpenSettings={openSettings} onNavigate={closeNavigation} /></Dialog> : null}
      {compact && inspectorDrawer ? <Dialog label={t("任务检查器")} placement="right" onClose={closeInspector} className="inspector-dialog"><header className="drawer-head"><strong>{t("任务检查器")}</strong><button type="button" className="icon-button" aria-label={t("关闭任务检查器")} data-dialog-close onClick={closeInspector}><X size={18} /></button></header><RightRail boot={boot} tab={tab} onTabChange={setTab} /></Dialog> : null}
      {tasksOpen ? <RunningTasksDialog state={tasks} onClose={closeTasks} onOpen={async task => {
        if (settings.busy) throw new Error(t("工作区设置正在更新，请稍后打开会话"))
        if (settings.supported && task.workspace && task.workspace !== workspace) {
          if (!await settings.save({ workspace: task.workspace })) throw new Error(t("工作区无法切换。仍可在此停止任务，或在工作区设置中修复目录。"))
        }
        chat?.setActiveThreadId(task.threadId); closeTasks()
      }} /> : null}
      {section !== null ? <SettingsDialog boot={boot} settings={settings} section={section} onChange={setSection} onClose={closeSettings} /> : null}
      {pluginFailure ? <div className="plugin-operation-error" role="alert">{t('主题切换失败，请先停止任务并重试。')}<button className="btn" type="button" onClick={() => setPluginFailure(false)}>{t('关闭')}</button></div> : null}
      {pluginPanel ? <PluginPanel key={pluginPanel.pluginId + '/' + pluginPanel.id} boot={boot} pluginId={pluginPanel.pluginId} panelId={pluginPanel.id} onClose={closePluginPanel} onCompose={prepareDraft} /> : null}
      {menu !== null ? <CommandMenu commands={commands} position={menu === "palette" ? undefined : menu} onClose={closeMenu} onExecute={execute} /> : null}
    </div>
  </WorkspaceCommands.Provider>
}
