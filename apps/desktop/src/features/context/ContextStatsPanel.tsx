import { useEffect, useState } from "react"
import type { ContextStats } from "@orrery/shared"
import { fetchContextStats } from "../../lib/threads"
import { Disclosure } from "../shell/Disclosure"
import type { BootInfo } from "../../lib/boot"

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; stats: ContextStats }

/**
 * What the external context manager did for the conversation on screen.
 *
 * The panel exists because the trade is otherwise invisible: the whole point of
 * moving bulk out of the window is that nothing appears to happen. The saving
 * and the cost are kept as separate rows rather than netted into one figure,
 * because a manager that moved four thousand tokens out and then fetched three
 * thousand back has not saved four thousand - and only the second row says so.
 *
 * The copy is short on purpose. This column is 220px wide; a sentence with a
 * subordinate clause becomes twelve ragged lines and stops being a status.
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
    // Keep the last real numbers on screen while a refresh is in flight, so an
    // automatic re-read does not look like the panel emptying itself.
    setState((current) =>
      current.kind === "ready" && current.stats.threadId === threadId ? current : { kind: "loading" },
    )

    fetchContextStats(boot, threadId, controller.signal).then(
      (stats) => setState({ kind: "ready", stats }),
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) })
      },
    )

    return () => controller.abort()
  }, [boot, threadId, runNonce, reload])

  return (
    <Disclosure title="上下文" onRefresh={() => setReload((value) => value + 1)} open>
      {state.kind === "loading" ? <p className="empty">正在读取…</p> : null}

      {state.kind === "error" ? <p className="warn">{state.message}</p> : null}

      {state.kind === "ready" ? <Stats stats={state.stats} /> : null}
    </Disclosure>
  )
}

function Stats({ stats }: { stats: ContextStats }) {
  const untouched =
    stats.offloaded === 0 && stats.stored === 0 && stats.duplicateObservations === 0 && stats.dereferences === 0

  if (untouched) {
    return (
      <>
        <p className="stat-headline">
          窗口里少放了 <strong>0</strong> token
        </p>
        <p className="note">
          {/* Not "nothing was big enough to move out". Zeros also happen when every
              large body is still the newest view of its file, and protection keeps
              it verbatim - a different fact, and one this panel cannot tell apart
              from the first. A status that explains a cause it cannot see is worse
              than a status that reports the number. */}
          这个会话还没有把正文搬出过窗口。
        </p>
      </>
    )
  }

  return (
    <>
      <p className="stat-headline">
        窗口里少放了约 <strong>{stats.tokensSaved.toLocaleString("zh-CN")}</strong> token
      </p>
      <p className="note">按字符估算，不是模型返回的计数。</p>

      <dl className="kv">
        <dt>搬出正文</dt>
        <dd className="kv-num">{stats.offloaded.toLocaleString("zh-CN")}</dd>

        <dt>索引条目</dt>
        <dd className="kv-num">{stats.stored.toLocaleString("zh-CN")}</dd>

        <dt>重复读取</dt>
        <dd className="kv-num">{stats.duplicateObservations.toLocaleString("zh-CN")}</dd>

        {/* The cost side, never netted into the headline. */}
        <dt>取回原文</dt>
        <dd className="kv-num">{stats.dereferences.toLocaleString("zh-CN")}</dd>

        <dt>模型摘要</dt>
        <dd className="kv-num">{stats.distilled.toLocaleString("zh-CN")}</dd>

        <dt>盲写</dt>
        <dd className={stats.blindWrites > 0 ? "kv-num is-warn" : "kv-num"}>{stats.blindWrites.toLocaleString("zh-CN")}</dd>
      </dl>

      <p className="note">取回与摘要都算代价，不从节省里扣。</p>
    </>
  )
}
