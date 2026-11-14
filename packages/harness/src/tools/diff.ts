/**
 * A line diff small enough to read before saying yes.
 *
 * This is not a patch format and does not aim to be one: nothing applies it. It
 * exists so an approval card can show which lines change rather than a whole
 * file, and so a tool result can confirm the edit landed where the model thought
 * it did. Common leading and trailing lines are dropped first, which makes the
 * realistic case - one small change in a large file - cheap instead of quadratic.
 */

/** Beyond this many LCS cells the table is not worth building for a preview. */
const MAX_CELLS = 4_000_000
const MAX_LINE_CHARS = 160

export interface DiffOptions {
  /** Unchanged lines kept around each change. */
  context?: number
  /** Cap on printed lines; the rest is summarised rather than truncated silently. */
  maxLines?: number
}

type Op = { kind: " " | "-" | "+"; text: string }

export function unifiedDiff(before: string, after: string, options: DiffOptions = {}): string {
  const context = options.context ?? 3
  const maxLines = options.maxLines ?? 120

  if (before === after) return "(no change)"

  const a = before.split("\n")
  const b = after.split("\n")

  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1

  let tail = 0
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1
  }

  const oldMiddle = a.slice(head, a.length - tail)
  const newMiddle = b.slice(head, b.length - tail)

  const removed = oldMiddle.length
  const added = newMiddle.length

  if (removed * added > MAX_CELLS) {
    return `(${removed} 行被替换为 ${added} 行，差异过大无法逐行比对；文件 ${a.length} 行 → ${b.length} 行)`
  }

  const body: string[] = []
  let printed = 0
  let cut = false

  const push = (prefix: string, text: string): boolean => {
    if (printed >= maxLines) {
      cut = true
      return false
    }
    printed += 1
    body.push(prefix + clip(text))
    return true
  }

  for (let index = Math.max(0, head - context); index < head; index += 1) {
    if (!push(" ", a[index] ?? "")) break
  }

  for (const op of lineOps(oldMiddle, newMiddle)) {
    if (!push(op.kind, op.text)) break
  }

  if (!cut) {
    for (let index = a.length - tail; index < a.length - tail + Math.min(context, tail); index += 1) {
      if (!push(" ", a[index] ?? "")) break
    }
  }

  const header = `@@ 第 ${head + 1} 行起：-${removed} +${added} @@`

  return [
    header,
    ...body,
    ...(cut ? [`…（差异过长，只显示前 ${maxLines} 行；文件 ${a.length} 行 → ${b.length} 行）`] : []),
  ].join("\n")
}

/** Shortest-common-subsequence line ops over the differing middle. */
function lineOps(a: string[], b: string[]): Op[] {
  const width = b.length + 1
  const table = new Int32Array((a.length + 1) * width)

  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0)
    }
  }

  const ops: Op[] = []
  let i = 0
  let j = 0

  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: " ", text: a[i] ?? "" })
      i += 1
      j += 1
    } else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) {
      ops.push({ kind: "-", text: a[i] ?? "" })
      i += 1
    } else {
      ops.push({ kind: "+", text: b[j] ?? "" })
      j += 1
    }
  }

  while (i < a.length) {
    ops.push({ kind: "-", text: a[i] ?? "" })
    i += 1
  }
  while (j < b.length) {
    ops.push({ kind: "+", text: b[j] ?? "" })
    j += 1
  }

  return ops
}

/** One diff line has to stay readable in a narrow card, and a minified bundle is one line. */
function clip(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line
}
