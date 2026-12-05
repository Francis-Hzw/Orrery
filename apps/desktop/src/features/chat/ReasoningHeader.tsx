import { t, useLocale } from "../../lib/i18n"
import { ChevronRight } from "lucide-react"

/**
 * The header of the model's working-out block.
 *
 * Only the header is replaced. CopilotKit's reasoning block already does the
 * two things worth having - it stays open while the model is thinking and
 * folds itself away when the answer arrives, and it keeps the fold where the
 * user left it if they touched it - so this is passed in as partial props on
 * its `header` slot rather than as a new component, and none of that behaviour
 * is re-implemented here.
 *
 * Two things the default header says that this one does not:
 *
 * - "Thought for 12 seconds" is hardcoded English on a Chinese screen.
 * - The seconds are measured from when *that component* first renders, so a
 *   conversation replayed from the checkpoint would open at zero and report
 *   "Thought for 0s" for thinking that actually took eight seconds. A duration
 *   this app did not measure is not a number it gets to print, so the restored
 *   block simply says what it is.
 */
export function ReasoningHeader({
  isOpen,
  isStreaming,
  hasContent,
  onClick,
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  isOpen?: boolean
  isStreaming?: boolean
  hasContent?: boolean
}) {
  useLocale()
  return (
    <button
      type="button"
      className="reasoning-head"
      aria-expanded={Boolean(isOpen)}
      // Absent content has no header to press: the block appears with its first
      // sentence rather than as an empty fold.
      disabled={!hasContent}
      onClick={onClick}
    >
      {isStreaming ? <span className="dot dot-running" aria-hidden="true" /> : null}
      <span className="reasoning-label">{isStreaming ? t("思考中") : t("思考过程")}</span>
      <span className="caret" aria-hidden="true">
        <ChevronRight size={12} />
      </span>
    </button>
  )
}
