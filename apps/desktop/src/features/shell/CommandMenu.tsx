import { t, useLocale } from "../../lib/i18n"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Search, X } from "lucide-react"
import { Dialog } from "./Dialog"
import type { WorkspaceCommand } from "./commands"

export function CommandMenu({ commands, position, onClose, onExecute }: {
  commands: WorkspaceCommand[]; position?: { x: number; y: number }; onClose: () => void; onExecute: (id: string) => void
}) {
  useLocale()
  const [query, setQuery] = useState("")
  const ref = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const previous = useRef(document.activeElement)
  const context = position !== undefined
  const visible = commands.filter(command => command.id !== "commands" && (command.label + command.group + command.shortcut).toLowerCase().includes(query.toLowerCase()))
  const select = (id: string) => { onClose(); window.setTimeout(() => onExecute(id), 0) }
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    if (position) {
      const viewport = window.visualViewport
      element.style.left = Math.max(4, Math.min(position.x, (viewport?.width ?? innerWidth) - element.offsetWidth - 4)) + "px"
      element.style.top = Math.max(4, Math.min(position.y, (viewport?.height ?? innerHeight) - element.offsetHeight - 4)) + "px"
    }
    if (context) element.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus()
  }, [context, position?.x, position?.y])
  useEffect(() => {
    if (!context) return
    const close = (event: PointerEvent) => { if (event.target instanceof Node && !ref.current?.contains(event.target)) onClose() }
    const dismiss = () => onClose()
    document.addEventListener("pointerdown", close, true)
    window.addEventListener("blur", dismiss)
    window.addEventListener("resize", dismiss)
    return () => {
      document.removeEventListener("pointerdown", close, true); window.removeEventListener("blur", dismiss); window.removeEventListener("resize", dismiss)
      if (document.hasFocus() && previous.current instanceof HTMLElement && previous.current.isConnected) previous.current.focus({ preventScroll: true })
    }
  }, [context, onClose])
  const body = <div ref={ref} className={context ? "command-menu context-command-menu" : "command-menu"} role={context ? "menu" : undefined} aria-label={context ? t("工作台命令") : undefined}
    onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return }
      if (context && event.key === "Tab") { event.preventDefault(); onClose(); return }
      if (event.key === "Enter" && event.target === search.current && !event.nativeEvent.isComposing) { const first = visible.find(command => !command.disabled); if (first) { event.preventDefault(); select(first.id) }; return }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
      if (event.target === search.current && ["Home", "End"].includes(event.key)) return
      event.preventDefault()
      const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>(".command-item:not(:disabled)") ?? [])
      const current = items.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : event.key === "ArrowDown" ? (current + 1) % items.length : (current <= 0 ? items.length : current) - 1
      items[next]?.focus()
    }}>
    {!context ? <header className="command-search"><Search size={16} aria-hidden="true" /><input ref={search} aria-label={t("查找工作台命令")} placeholder={t("输入命令名称…")} value={query} onChange={event => setQuery(event.target.value)} /><button type="button" className="icon-button" aria-label={t("关闭命令面板")} onClick={onClose}><X size={16} /></button></header> : null}
    <div className="command-list" role={context ? "none" : undefined}>{visible.map((command, index) => <div key={command.id} role={context ? "none" : undefined}>
      {visible[index - 1]?.group !== command.group ? <div className="command-group" role={context ? "presentation" : undefined}>{command.group}</div> : null}
      <button type="button" className="command-item" tabIndex={context ? -1 : 0} role={context ? command.checked !== undefined ? "menuitemcheckbox" : "menuitem" : undefined} aria-checked={context ? command.checked : undefined} disabled={command.disabled} onClick={() => select(command.id)}>
        <span className="command-icon" aria-hidden="true">{command.icon}</span><span>{command.label}</span>{command.checked !== undefined ? <span className="command-check" aria-hidden="true">{command.checked ? "✓" : ""}</span> : null}{command.shortcut ? <kbd>{command.shortcut}</kbd> : null}
      </button>
    </div>)}{visible.length === 0 ? <p className="empty" role="status">{t("没有匹配命令")}</p> : null}</div>
    {!context ? <footer className="command-footer">{t("↑ ↓ 选择 · Enter 执行 · Esc 关闭")}</footer> : null}
  </div>
  return context ? createPortal(body, document.body) : <Dialog label={t("命令面板")} onClose={onClose} className="command-dialog" initialFocus="input">{body}</Dialog>
}
