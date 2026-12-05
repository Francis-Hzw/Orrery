import { t, useLocale } from "../../lib/i18n"
import type { ReactNode } from "react"
import { ChevronRight } from "lucide-react"

/**
 * One disclosure for every list in the rails.
 *
 * The refresh control lives in the summary rather than floating inside the
 * body, because it acts on the whole section - and a button that sits below the
 * thing it refreshes, inside a scrollable column, reads as belonging to
 * whatever happens to be next to it.
 *
 * `open` is passed as a plain attribute on purpose: React leaves it alone once
 * mounted, so the person using the app decides what stays collapsed and that
 * choice survives a data refresh.
 */
export function Disclosure({
  title,
  count,
  onRefresh,
  open,
  children,
}: {
  title: string
  count?: number | null
  onRefresh?: () => void
  open?: boolean
  children: ReactNode
}) {
  useLocale()
  return (
    <details className="disclosure" {...(open === undefined ? {} : { open })}>
      <summary>
        <span className="caret" aria-hidden="true">
          <ChevronRight size={12} />
        </span>
        {title}
        {count !== undefined && count !== null ? <span className="disclosure-count">{count}</span> : null}
        {onRefresh ? (
          <button
            type="button"
            className="disclosure-refresh"
            onClick={(event) => {
              // Without both of these the click would also toggle the section,
              // so refreshing would look like it sometimes collapsed the list.
              event.preventDefault()
              event.stopPropagation()
              onRefresh()
            }}
          >{t("刷新")}</button>
        ) : null}
      </summary>

      <div className="disclosure-body">{children}</div>
    </details>
  )
}
