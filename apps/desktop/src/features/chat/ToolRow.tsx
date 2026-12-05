import { t, useLocale } from "../../lib/i18n"
import { ToolCallStatus } from "@copilotkit/react-core/v2"
import type { ReactToolCallRenderer } from "@copilotkit/react-core/v2"

/**
 * What the agent did, as one line inside the answer's card.
 *
 * The prototype replaced CopilotKit's assistant bubble, and that bubble is what
 * normally draws tool calls - so the replacement silently drew none, leaving an
 * empty card where the agent had just read a file. This is the other half of
 * that: `Conversation.tsx` mounts CopilotKit's tool-call view inside our bubble,
 * and this is what it draws per call.
 *
 * The result is shown rather than summarised, and the harness's own markers are
 * quoted rather than translated into a status word. `DENIED`, `REFUSED`, `ERROR`
 * and `NEEDS_APPROVAL` are four different things that happened to four different
 * decisions, and flattening them into "完成" would tell someone their "no" was a
 * success - the one thing this app's risk model exists to avoid.
 */
const MARKERS = ["NEEDS_APPROVAL", "DENIED", "REFUSED", "ERROR"] as const

export const toolRowRenderer: ReactToolCallRenderer<Record<string, unknown>> = {
  /**
   * Every tool, because the harness's tools are its own set and all of them
   * want the same one line.
   *
   * `group: false` is stated rather than left out: grouping would hand the
   * layout back to CopilotKit's own group card, and this line is meant to sit
   * flat inside our bubble, one per call, in the order they ran.
   */
  name: "*",
  group: false,
  render: ToolRow,
}

function ToolRow({
  name,
  args,
  status,
  result,
}: {
  name: string
  args: Record<string, unknown>
  status: ToolCallStatus
  result?: string
}) {
  useLocale()
  const marker = status === ToolCallStatus.Complete ? markerOf(result ?? "") : null
  const running = status !== ToolCallStatus.Complete
  const full = argsText(args)
  const reason = firstLine(result ?? "")

  return (
    <div className={`tool-row${marker ? " tool-row-blocked" : ""}`}>
      <span className={`dot ${running ? "dot-running" : marker ? "dot-failed" : "dot-done"}`} aria-hidden="true" />
      <span className="tool-name">{name}</span>
      {full.length > 0 ? (
        <span className="tool-args" title={full}>
          {clamp(full, 90)}
        </span>
      ) : null}
      <span className="tool-state">{running ? (status === ToolCallStatus.InProgress ? t("接收参数中") : t("执行中")) : (marker ?? t("完成"))}</span>
      {marker ? (
        <span className="tool-reason" title={reason}>
          {clamp(reason, 120)}
        </span>
      ) : null}
    </div>
  )
}

/** The leading word, only when it is one of the harness's own markers. */
function markerOf(result: string): string | null {
  const head = result.trimStart().split(/[\s:：]/, 1)[0] ?? ""
  return (MARKERS as readonly string[]).includes(head) ? head : null
}

/** The arguments as one line: `path=a.ts content=hi`. Not clamped - the caller
 *  shows the clamp and keeps this in `title`, so the whole thing stays readable
 *  on hover rather than being cut twice. */
function argsText(args: Record<string, unknown>): string {
  return Object.entries(args ?? {})
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(" ")
    .replace(/\s+/g, " ")
}

function clamp(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** The result's first line, unclamped: the marker sentences are one line, and
 *  the caller clamps the visible copy while `title` keeps this. */
function firstLine(text: string): string {
  return text.split("\n").find((entry) => entry.trim().length > 0)?.trim() ?? ""
}
