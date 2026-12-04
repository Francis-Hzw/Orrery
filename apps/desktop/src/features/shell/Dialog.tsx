import { useEffect, useRef, useState } from "react"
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
 * it when it leaves. `inert` on the root does the rest: Tab cannot walk out of
 * the dialog, so no hand-rolled focus trap is needed - and no trap that drifts
 * out of sync with what the dialog actually contains.
 */
export function Dialog({ label, onClose, children, className = "", placement = "center" }: {
  label: string; onClose: () => void; children: React.ReactNode; className?: string; placement?: "center" | "left" | "right"
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const root = document.getElementById("root")

    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose()
    }

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      // Only the dimmed backdrop closes it. The trigger sits behind that
      // backdrop and is inert while this is open, so it cannot also fire and
      // re-open what the click just closed.
      if (target instanceof HTMLElement && target.dataset.backdrop === "true") onClose()
    }

    document.addEventListener("keydown", onKey)
    document.addEventListener("pointerdown", onPointerDown, true)

    return () => {
      document.removeEventListener("keydown", onKey)
      document.removeEventListener("pointerdown", onPointerDown, true)
      root?.removeAttribute("inert")
    }
  }, [onClose])

  // The previous focus target is captured before anything moves, and restored
  // after `inert` is gone - focusing a control inside an inert subtree does
  // nothing, which would leave the keyboard user with no cursor at all.
  useEffect(() => {
    const previous = document.activeElement
    document.getElementById("root")?.setAttribute("inert", "")
    setReady(true)

    return () => {
      document.getElementById("root")?.removeAttribute("inert")

      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  useEffect(() => {
    if (ready) ref.current?.focus()
  }, [ready])

  return createPortal(
    <div className={"backdrop backdrop-" + placement} data-backdrop="true">
      <div ref={ref} className={"dialog " + className} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        {children}
      </div>
    </div>,
    document.body,
  )
}
