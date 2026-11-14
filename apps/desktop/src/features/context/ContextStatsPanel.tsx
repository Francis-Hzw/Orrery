import { useEffect, useState } from "react"
import type { ContextStats } from "@orrery/shared"
import { fetchContextStats } from "../../lib/threads"
import type { BootInfo } from "../../lib/boot"

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; stats: ContextStats }

/**
 * What the external context manager did for the conversation on screen.
 *
 * The panel exists because the trade is otherwise invisible: the whole point of
 * moving bulk out of the window is that nothing appears to happen. Two numbers
 * are kept apart rather than netted into one "saved" figure, because a manager
 * that offloads four thousand tokens and then fetches three of them back has not
 * saved three thousand, and the second number is the one that says whether the
 * first was worth taking.
 */
export function ContextStatsPanel({
  boot,
  threadId,
  runNonce,
}: {
  boot: BootInfo
  threadId: string
  /** Re-reads when a run ends: every number here is something that run wrote. */
  runNonce: number
}) {
  const [state, setState] = useState<State>({ kind: "loading" })
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    // Same rule as the timeline: keep the last real numbers on screen while a
    // refresh is in flight, so an automatic re-read does not read as the panel
    // emptying itself.
    setState((current) => (current.kind === "ready" && current.stats.threadId === threadId ? current : { kind: "loading" }))

    fetchContextStats(boot, threadId, controller.signal).then(
      (stats) => setState({ kind: "ready", stats }),
      (reason: unknown) => {
        // An aborted fetch is the component going away, not a failure to report.
        if (controller.signal.aborted) return
        setState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) })
      },
    )

    return () => controller.abort()
  }, [boot, threadId, runNonce, reload])

  if (state.kind === "loading") {
    return (
      <section className="context-panel">
        <Header onReload={() => setReload((value) => value + 1)} />
        <p className="thread-note">正在读取本会话的上下文统计…</p>
      </section>
    )
  }

  if (state.kind === "error") {
    return (
      <section className="context-panel">
        <Header onReload={() => setReload((value) => value + 1)} />
        <p className="thread-error">{state.message}</p>
      </section>
    )
  }

  const { stats } = state
  const untouched =
    stats.offloaded === 0 && stats.stored === 0 && stats.duplicateObservations === 0 && stats.dereferences === 0

  return (
    <section className="context-panel">
      <Header onReload={() => setReload((value) => value + 1)} />

      <p className="context-headline">
        窗口里少放了约 <strong>{stats.tokensSaved.toLocaleString("zh-CN")}</strong> token
      </p>
      {/* Estimated, and said so: nothing in this stack returns a real per-message
          token count, so a number presented as exact would be read as one. */}
      <p className="thread-note">token 数按字符估算，不是模型返回的真实计数。</p>

      {untouched ? (
        <p className="thread-note">
          这个会话还没有正文越过搬出窗口的阈值。数字为零不代表省了什么，只代表没到那个大小。
        </p>
      ) : (
        <ul className="context-rows">
          <Row label="搬出窗口的正文" value={stats.offloaded} />
          <Row label="索引里现存条目" value={stats.stored} />
          <Row label="重复读取（已给指针）" value={stats.duplicateObservations} />
          <Row label="重开句柄取回原文" value={stats.dereferences} hint="搬出的代价，不从节省里扣" />
          <Row label="模型写过的摘要" value={stats.distilled} hint="每条一次模型调用" />
          <Row label="盲写（无在手视图）" value={stats.blindWrites} flag={stats.blindWrites > 0} />
        </ul>
      )}
    </section>
  )
}

function Header({ onReload }: { onReload: () => void }) {
  return (
    <header className="context-panel-head">
      <span className="context-panel-title">上下文</span>
      <button type="button" onClick={onReload}>
        刷新
      </button>
    </header>
  )
}

function Row({ label, value, hint, flag }: { label: string; value: number; hint?: string; flag?: boolean }) {
  return (
    <li className={flag ? "context-row context-row-flag" : "context-row"}>
      <span className="context-row-label">{label}</span>
      <span className="context-row-value">{value.toLocaleString("zh-CN")}</span>
      {hint ? <span className="context-row-hint">{hint}</span> : null}
    </li>
  )
}
