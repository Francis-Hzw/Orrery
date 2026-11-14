/** A clock for today, a date for anything older: a raw ISO stamp is unreadable in a list. */
export function when(iso: string): string {
  if (iso.length === 0) return ""

  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ""

  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : at.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })
}
