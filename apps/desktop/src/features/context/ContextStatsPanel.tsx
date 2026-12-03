import { useEffect, useState } from "react"
import type { ContextStats, ContextStatsResponse } from "@orrery/shared"
import { fetchContextStats } from "../../lib/threads"
import { Disclosure } from "../shell/Disclosure"
import type { BootInfo } from "../../lib/boot"

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; report: ContextStatsResponse }

/** Conversation-level usage and context-manager dashboard for the right rail. */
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
    setState((current) =>
      current.kind === "ready" && current.report.stats.threadId === threadId ? current : { kind: "loading" },
    )

    fetchContextStats(boot, threadId, controller.signal).then(
      (report) => setState({ kind: "ready", report }),
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) })
      },
    )

    return () => controller.abort()
  }, [boot, threadId, runNonce, reload])

  return (
    <Disclosure title="上下文仪表盘" onRefresh={() => setReload((value) => value + 1)} open>
      {state.kind === "loading" ? <p className="empty">读取中…</p> : null}
      {state.kind === "error" ? <p className="warn">{state.message}</p> : null}
      {state.kind === "ready" ? <Dashboard stats={state.report.stats} modelUsage={state.report.modelUsage} /> : null}
    </Disclosure>
  )
}

function Dashboard({
  stats,
  modelUsage,
}: {
  stats: ContextStats
  modelUsage: ContextStatsResponse["modelUsage"]
}) {
  return (
    <>
      <section className="dashboard-section" aria-label="模型用量">
        <h3 className="dashboard-heading">模型用量</h3>
        {modelUsage === null ? (
          <p className="note">持久化用量记录暂不可用</p>
        ) : modelUsage.calls === 0 ? (
          <p className="note">尚无模型回复记录</p>
        ) : (
          <>
            <p className="dashboard-total">
              <strong>{(modelUsage.inputTokens + modelUsage.outputTokens).toLocaleString("zh-CN")}</strong>
              <span>已报告 token</span>
            </p>
            <dl className="kv">
              <dt>输入 token</dt>
              <dd className="kv-num">{modelUsage.inputTokens.toLocaleString("zh-CN")}</dd>
              <dt>输出 token</dt>
              <dd className="kv-num">{modelUsage.outputTokens.toLocaleString("zh-CN")}</dd>
              <dt>模型回复</dt>
              <dd className="kv-num">{modelUsage.calls.toLocaleString("zh-CN")}</dd>
              <dt>未报告用量</dt>
              <dd className={modelUsage.unreported > 0 ? "kv-num is-warn" : "kv-num"}>
                {modelUsage.unreported.toLocaleString("zh-CN")}
              </dd>
            </dl>
            {modelUsage.byProducer.length > 1 ? (
              <div className="dashboard-breakdown">
                {modelUsage.byProducer.map((spend) => (
                  <p className="note" key={spend.producer}>
                    {spend.producer === "lead" ? "主系统" : "专家 " + spend.producer} · 输入 {spend.inputTokens.toLocaleString("zh-CN")} / 输出 {spend.outputTokens.toLocaleString("zh-CN")}
                    {spend.unreported > 0 ? " · " + spend.unreported + " 次未报" : ""}
                  </p>
                ))}
              </div>
            ) : null}
          </>
        )}
      </section>

      <section className="dashboard-section" aria-label="上下文管理">
        <h3 className="dashboard-heading">上下文管理</h3>
        <p className="dashboard-total">
          <strong>{stats.tokensSaved.toLocaleString("zh-CN")}</strong>
          <span>估算搬出 token</span>
        </p>
        <p className="note">按字符估算；与模型实报用量分开展示</p>
        <dl className="kv">
          <dt>搬出正文</dt>
          <dd className="kv-num">{stats.offloaded.toLocaleString("zh-CN")}</dd>
          <dt>索引条目</dt>
          <dd className="kv-num">{stats.stored.toLocaleString("zh-CN")}</dd>
          <dt>重复读取</dt>
          <dd className="kv-num">{stats.duplicateObservations.toLocaleString("zh-CN")}</dd>
          <dt>取回原文</dt>
          <dd className="kv-num">{stats.dereferences.toLocaleString("zh-CN")}</dd>
          <dt>模型摘要</dt>
          <dd className="kv-num">{stats.distilled.toLocaleString("zh-CN")}</dd>
          <dt>盲写</dt>
          <dd className={stats.blindWrites > 0 ? "kv-num is-warn" : "kv-num"}>
            {stats.blindWrites.toLocaleString("zh-CN")}
          </dd>
        </dl>
        {stats.distillCalls > 0 ? (
          <div className="dashboard-breakdown">
            <p className="note">
              蒸馏 {stats.distillCalls} 次 · 输入 {stats.distillInputTokens.toLocaleString("zh-CN")} / 输出 {stats.distillOutputTokens.toLocaleString("zh-CN")} token
              {stats.distillUnreported > 0 ? " · " + stats.distillUnreported + " 次未报用量" : ""}
            </p>
            {stats.distillBy.length > 1
              ? stats.distillBy.map((spend) => (
                  <p className="note" key={spend.producer}>
                    {spend.producer === "lead" ? "主系统" : "专家 " + spend.producer} 蒸馏 · 输入 {spend.inputTokens.toLocaleString("zh-CN")}
                    {spend.unreported > 0 ? " · " + spend.unreported + " 次未报" : ""}
                  </p>
                ))
              : null}
          </div>
        ) : null}
      </section>
    </>
  )
}
