import { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

/**
 * A small window in the middle of the screen, over a dimmed app.
 *
 * It is a modal: while it is open the rest of the application is `inert`, so
 * nothing behind it can be clicked or tabbed into. That is what the dimming
 * means - the panel is asking for a decision, and a half-finished form
 * shouldn't be competing with a conversation you can still scroll through.
 *
 * Portalled to `document.body` for two reasons: the rail it opens from is a
 * scrolling column that would clip it, and the app root is made `inert` while
 * it is open - a dialog inside an inert subtree would be unreachable.
 *
 * What closes it: the ×, 取消, Escape, and a click on the dimmed area. Four
 * ways out because a modal you can only leave by finding one small button is a
 * modal people learn to distrust.
 *
 * Focus goes in when the window appears and returns to the control that opened
 * it when it leaves. `inert` excludes the workspace; Tab explicitly wraps
 * across the currently visible controls so focus cannot escape to WebView chrome.
 */
export function Dialog({ label, onClose, children, className = "", placement = "center", initialFocus }: {
  label: string; onClose: () => void; children: React.ReactNode; className?: string; placement?: "center" | "left" | "right"; initialFocus?: string
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [ready, setReady] = useState(false)
  const [closing, setClosing] = useState(false)
  const requestClose = useCallback(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) onClose()
    else setClosing(true)
  }, [onClose])

  // Keep focus containment until the exit finishes; the timer also works when
  // a background window does not dispatch animation events.
  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(onClose, 180)
    return () => window.clearTimeout(timer)
  }, [closing, onClose])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if (event.key === "Escape") { event.preventDefault(); requestClose() }
      if (event.key === "Tab") {
        const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], iframe, summary, [tabindex]:not([tabindex="-1"])') ?? [])
          .filter(item => item.tabIndex >= 0 && item.getClientRects().length > 0 && !item.closest('[hidden], [inert]'))
        const first = items[0], last = items[items.length - 1]
        if (!first) { event.preventDefault(); ref.current?.focus(); return }
        if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && (document.activeElement === last || document.activeElement === ref.current)) { event.preventDefault(); first.focus() }
      }
    }

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      // Only the dimmed backdrop closes it. The trigger sits behind that
      // backdrop and is inert while this is open, so it cannot also fire and
      // re-open what the click just closed.
      if (target instanceof HTMLElement && target.dataset.backdrop === "true") requestClose()
    }

    document.addEventListener("keydown", onKey)
    document.addEventListener("pointerdown", onPointerDown, true)

    return () => {
      document.removeEventListener("keydown", onKey)
      document.removeEventListener("pointerdown", onPointerDown, true)
    }
  }, [requestClose])

  // The previous focus target is captured before anything moves, and restored
  // after `inert` is gone - focusing a control inside an inert subtree does
  // nothing, which would leave the keyboard user with no cursor at all.
  useEffect(() => {
    const previous = document.activeElement
    document.getElementById("root")?.setAttribute("inert", "")
    setReady(true)

    return () => {
      document.getElementById("root")?.removeAttribute("inert")

      if (document.hasFocus() && previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  useEffect(() => {
    // Setting the old subtree inert can temporarily clear WebView focus. DOM
    // focus initializes the modal without activating or raising its native window.
    if (ready) (initialFocus ? ref.current?.querySelector<HTMLElement>(initialFocus) ?? ref.current : ref.current)?.focus({ preventScroll: true })
  }, [ready, initialFocus])

  return createPortal(
    <div className={"backdrop backdrop-" + placement} data-backdrop="true" data-closing={closing}
      onClickCapture={(event) => {
        // Route close/cancel controls through the same exit as Escape/backdrop.
        const target = event.target instanceof Element ? event.target.closest("[data-dialog-close]") : null
        if (target) { event.preventDefault(); event.stopPropagation(); requestClose() }
      }}>
      <div ref={ref} className={"dialog " + className} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        {children}
      </div>
    </div>,
    document.body,
  )
}
