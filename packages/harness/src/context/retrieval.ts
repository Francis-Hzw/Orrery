import type { ConclusionRecord } from "./store"

type IndexedBody = { body: string; text: string; envelope?: Record<string, unknown>; starts: number[] }
const indexed = new Map<string, IndexedBody>()
let cachedChars = 0

function indexBody(record: ConclusionRecord): IndexedBody {
  const key = JSON.stringify([record.threadId, record.id, record.tool])
  const cached = indexed.get(key)
  if (cached?.body === record.body) { indexed.delete(key); indexed.set(key, cached); return cached }
  if (cached) { cachedChars -= cached.body.length; indexed.delete(key) }
  let envelope: Record<string, unknown> | undefined
  if (record.tool === "read_file") {
    try {
      const parsed = JSON.parse(record.body)
      if (typeof parsed?.content === "string" && typeof parsed.fromLine === "number") envelope = parsed
    } catch { /* Plain-text entries remain readable. */ }
  }
  const text = envelope ? String(envelope.content) : record.body
  const starts = [0]
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) starts.push(at + 1)
  const value = { body: record.body, text, envelope, starts }
  if (record.body.length <= 2_000_000) {
    while (indexed.size >= 8 || cachedChars + record.body.length > 4_000_000) {
      const oldest = indexed.keys().next().value
      if (oldest === undefined) break
      cachedChars -= indexed.get(oldest)!.body.length
      indexed.delete(oldest)
    }
    indexed.set(key, value); cachedChars += record.body.length
  }
  return value
}

export function clearRetrievalCache(threadId?: string): void {
  for (const [key, value] of indexed) {
    if (threadId !== undefined && JSON.parse(key)[0] !== threadId) continue
    cachedChars -= value.body.length; indexed.delete(key)
  }
}

export interface RetrievalOptions {
  offset?: number
  limit?: number
  maxChars?: number
  /** Character cursor in the stored text, for continuing a very long line. */
  cursor?: number
}

export function readStoredSlice(record: ConclusionRecord, options: RetrievalOptions) {
  const { text, envelope, starts } = indexBody(record)
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 4000)
  const maxChars = Math.min(Math.max(options.maxChars ?? 12000, 1), 24000)
  const offset = Math.min(options.offset ?? 0, starts.length)
  const lineStart = starts[offset] ?? text.length
  const start = Math.min(options.cursor ?? lineStart, text.length)
  let low = 0, high = starts.length
  while (low + 1 < high) { const middle = (low + high) >>> 1; if (starts[middle]! <= start) low = middle; else high = middle }
  const lineIndex = options.cursor === undefined ? offset : low
  let end = start
  for (let line = 0; line < limit && end < text.length; line += 1) {
    const newline = text.indexOf("\n", end)
    end = newline < 0 ? text.length : newline + 1
  }
  end = Math.min(end, start + maxChars)
  // Avoid cutting a surrogate pair; a one-character request still makes progress.
  if (end < text.length && end > start && /[\uD800-\uDBFF]/.test(text[end - 1]!)) {
    end = end - start === 1 ? Math.min(text.length, end + 1) : end - 1
  }
  const content = text.slice(start, end)
  const partial = start > 0 || end < text.length
  const fromLine = Number(envelope?.fromLine ?? 1) + lineIndex
  const toLine = fromLine + Math.max(0, content.replace(/\n$/, "").split("\n").length - 1)
  return {
    // Preserve the original envelope byte-for-byte for a full recovery.
    body: !partial ? record.body : envelope ? JSON.stringify({
      ...envelope, content, fromLine, toLine, truncated: true,
    }) : content,
    partial,
    range: { fromLine, toLine, charStart: start, charEnd: end, totalChars: text.length },
    nextCursor: end < text.length ? end : undefined,
  }
}
