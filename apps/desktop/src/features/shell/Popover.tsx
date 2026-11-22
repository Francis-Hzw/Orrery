import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

/**
 * A small floating panel anchored to the control that opened it.
 *
 * It is a popover, not a modal: nothing outside it is blocked, and the rest of
 * the app stays usable while it is open. A modal would take the conversation
 * off screen to change a folder path, and the thing being edited is always
 * visible behind it here.
 *
 * Portalled to `document.body` because the rail it opens from is a scrolling
 * column (`overflow: auto`) - an absolutely positioned child of that column
 * would be clipped by it, and the form is wider than the 220px rail can hold.
 *
 * Three behaviours, each one because the alternative is a trap:
 *
 * - **Escape and any click outside close it.** A control that opens a floating
 *   panel has to offer more than one way out of it.
 * - **A click on the control that opened it is left to the control.** Otherwise
 *   the outside-close fires first, the toggle sees a closed panel and opens it
 *   again - the button appears not to work.
 * - **Focus goes in on open and returns to the trigger on close.** The popover
 *   is a dialog; a keyboard user should not have to tab backwards through the
 *   whole rail to reach it, or lose their place after leaving it.
 */
export function Popover({
  label,
  anchor,
  onClose,
  children,
}: {
  label: string
  anchor: HTMLElement | null
  onClose: () => void
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [box, setBox] = useState<{ left: number; top: number; width: number } | null>(null)

  useEffect(() => {
    if (anchor === null) return

    const place = (): void => {
      const rect = anchor.getBoundingClientRect()
      // Wide enough for a Windows path, narrow enough to stay inside the
      // window at the app's 900px minimum.
      const width = Math.min(380, Math.max(240, window.innerWidth - 24))
      const left = Math.min(Math.max(12, rect.left), Math.max(12, window.innerWidth - width - 12))

      setBox({ left, top: Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - 40)), width })
    }

    place()
    // Recomputed on scroll as well as resize: the rail scrolls, and a popover
    // pinned to a stale rect drifts off the control that opened it.
    window.addEventListener("resize", place)
    window.addEventListener("scroll", place, true)

    return () => {
      window.removeEventListener("resize", place)
      window.removeEventListener("scroll", place, true)
    }
  }, [anchor])

  useEffect(() => {
    const previous = document.activeElement

    /*
     * The node does not exist on this first pass - the position is measured in
     * an effect, so the portal renders one commit later. Reading `ref.current`
     * here would be null forever, and the panel would open without focus inside
     * it while the code still claimed otherwise. Focus is therefore taken by a
     * callback ref when the node attaches, and these handlers read the ref at
     * call time.
     */
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose()
    }

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (ref.current?.contains(target)) return
      // The trigger keeps its own click: it is the other way to close this.
      if (anchor?.contains(target)) return

      onClose()
    }

    document.addEventListener("keydown", onKey)
    document.addEventListener("pointerdown", onPointerDown, true)

    return () => {
      document.removeEventListener("keydown", onKey)
      document.removeEventListener("pointerdown", onPointerDown, true)

      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [anchor, onClose])

  // Focus lands here as soon as the panel exists, so Escape and Tab work
  // without the user having to click into it first.
  const attach = (node: HTMLDivElement | null): void => {
    ref.current = node
    node?.focus()
  }

  if (box === null) return null

  return createPortal(
    <div
      ref={attach}
      className="popover"
      style={{ left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px` }}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
    >
      {children}
    </div>,
    document.body,
  )
}
