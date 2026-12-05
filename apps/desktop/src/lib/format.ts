import { t, getLocale } from "./i18n"
/** A clock for today, a date for anything older: a raw ISO stamp is unreadable in a list. */
export function when(iso: string): string {
  if (iso.length === 0) return ""

  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ""

  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" })
    : at.toLocaleDateString(getLocale(), { month: "2-digit", day: "2-digit" })
}

/**
 * Characters the harness actually counted for one MoA seat. Shared because the
 * transcript row and the seat board show the same number, and two formatters
 * would be two ways for it to start looking different.
 */
export function counted(chars: number): string {
  return chars >= 1000 ? t("{0}k 字", (chars / 1000).toFixed(1)) : t("{0} 字", chars)
}

export function seconds(ms: number | undefined): string {
  return ms === undefined ? "" : ` · ${(ms / 1000).toFixed(1)}s`
}
