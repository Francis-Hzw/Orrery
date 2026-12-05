import { t, useLocale } from "../../lib/i18n"
import { useEffect, useState, type ReactNode } from "react"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { Copy, Minus, Orbit, Square, X } from "lucide-react"
import { inTauri } from "../../lib/boot"

/** Keep native controls in the same header on the workspace and startup screens. */
export function AppHeader({ children }: { children?: ReactNode }) {
  useLocale()
  const desktop = inTauri() && navigator.userAgent.includes("Windows")
  return <header className="app-header" data-desktop={desktop} data-tauri-drag-region={desktop ? "deep" : undefined}>
    <div className="brand"><Orbit size={18} strokeWidth={1.4} aria-hidden="true" /><span className="app-title">Orrery</span></div>
    {children}
    {desktop ? <WindowControls /> : null}
  </header>
}

function WindowControls() {
  useLocale()
  const [maximized, setMaximized] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => {
    const window = getCurrentWindow()
    let active = true
    const sync = () => {
      void window.isMaximized().then((value) => { if (active) setMaximized(value) }).catch(console.error)
    }
    const listener = window.onResized(sync)
    sync()
    return () => {
      active = false
      void listener.then((unlisten) => unlisten()).catch(console.error)
    }
  }, [])

  const act = (action: "minimize" | "toggleMaximize" | "close") => {
    setFailure(null)
    void getCurrentWindow()[action]().catch((error: unknown) => {
      console.error("Window control failed", error)
      setFailure(t("窗口操作失败，请重试；也可按 Alt+F4 关闭应用。"))
    })
  }

  return <div className="window-controls" data-tauri-drag-region="false" role="group" aria-label={t("窗口控制")}>
    <button type="button" className="window-button" title={t("最小化")} aria-label={t("最小化窗口")} onClick={() => act("minimize")}><Minus size={15} aria-hidden="true" /></button>
    <button type="button" className="window-button" title={maximized ? t("还原") : t("最大化")} aria-label={maximized ? t("还原窗口") : t("最大化窗口")} onClick={() => act("toggleMaximize")}>{maximized ? <Copy size={13} aria-hidden="true" /> : <Square size={13} aria-hidden="true" />}</button>
    <button type="button" className="window-button window-close" title={t("关闭")} aria-label={t("关闭窗口")} onClick={() => act("close")}><X size={17} aria-hidden="true" /></button>
    {failure ? <span className="window-control-error" role="alert">{failure}</span> : null}
  </div>
}
