import type { ConclusionRecord } from "./store"

/** Bounded evidence for an index entry, not a claim to have summarised an entire long file. */
export function sampleForDistillation(record: ConclusionRecord): { text: string; partial: boolean } {
  let source = record.body
  let scope = ""
  let sourcePartial = false
  try {
    const value = JSON.parse(record.body)
    if (record.tool === "read_file" && typeof value?.content === "string") {
      source = value.content
      sourcePartial = value.truncated === true || Number(value.fromLine ?? 1) > 1
      scope = "文件读取范围：" + (value.fromLine ?? 1) + "–" + (value.toLine ?? "未知") +
        "；源结果是否为片段：" + (sourcePartial ? "是" : "否") + "。\n"
    } else if (typeof value?.stdout === "string" || typeof value?.stderr === "string") {
      source = "stdout:\n" + (value.stdout ?? "") + "\nstderr:\n" + (value.stderr ?? "")
      sourcePartial = value.truncated === true
      if (sourcePartial) scope = "命令输出已截断；仅概括以下可见输出，不推断未展示部分。\n"
    }
  } catch { /* Plain output is sampled directly. */ }
  if (source.length + scope.length <= 6000) return { text: scope + source, partial: sourcePartial }

  const spans: Array<[number, number]> = [[0, 1800], [source.length - 1800, source.length]]
  const interesting = /error|exception|failed|throw\b|export\s|function\s|class\s|错误|失败/gi
  for (const match of source.matchAll(interesting)) {
    const start = Math.max(0, match.index - 180)
    const end = Math.min(source.length, start + 750)
    if (spans.some(([a, b]) => start < b && end > a)) continue
    spans.push([start, end])
    if (spans.length >= 4) break
  }
  if (spans.length === 2) {
    const middle = Math.floor(source.length / 2)
    spans.push([middle, middle + 750])
  }
  spans.sort((a, b) => a[0] - b[0])
  const text = scope + "覆盖范围：节选；原文共 " + source.length + " 字符。仅概括以下片段，不推断未展示部分。\n" +
    spans.map(([a, b]) => "--- 原文字符 " + a + "–" + b + " ---\n" + source.slice(a, b)).join("\n")
  return { text: text.slice(0, 6000), partial: true }
}
