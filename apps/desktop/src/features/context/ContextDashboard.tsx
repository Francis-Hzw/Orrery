import type { ContextStatsResponse } from "@orrery/shared"

const number = (value: number) => value.toLocaleString("zh-CN")

function Metric({ label, value, warning = false }: { label: string; value: number; warning?: boolean }) {
  return <div className={warning ? "metric-card is-warn" : "metric-card"}><dt>{label}</dt><dd>{number(value)}</dd></div>
}

/** Estimated context savings and provider measurements remain separate. */
export function ContextDashboard({ report: { stats, modelUsage } }: { report: ContextStatsResponse }) {
  return <div className="context-dashboard">
    {(stats.latestViews?.length ?? 0) > 0 ? <section className="dashboard-section" aria-label="当前上下文">
      <h3 className="dashboard-heading">当前上下文<span>最近请求估算</span></h3>
      {stats.latestViews!.map((view) => <div className="dashboard-breakdown" key={view.producer}>
        <p className="note">{view.producer === "lead" ? "主系统" : "专家 " + view.producer} · {Math.round(view.afterTokens / view.contextWindowTokens * 100)}% 容量{view.overBudget ? " · 超过输入预算" : ""}</p>
        <label className="context-budget-label">输入预算占用 {Math.round(view.afterTokens / Math.max(1, view.inputBudgetTokens) * 100)}%
          <meter className="context-budget-meter" min={0} max={Math.max(1, view.inputBudgetTokens)} value={Math.min(view.afterTokens, view.inputBudgetTokens)} aria-label={view.producer + " 输入预算占用"} />
        </label>
        <dl className="kv"><dt>整理前 / 后</dt><dd className="kv-num">{number(view.beforeTokens)} / {number(view.afterTokens)}</dd>
          <dt>本轮减少</dt><dd className="kv-num">{number(view.reductionTokens)}</dd>
          <dt>输入预算</dt><dd className="kv-num">{number(view.inputBudgetTokens)}</dd>
          <dt>回答预留</dt><dd className="kv-num">{number(view.responseReserveTokens)}</dd></dl>
        {view.durationMs !== undefined ? <p className="note">整理耗时 {view.durationMs.toFixed(2)} ms{view.modelKey ? " · " + view.modelKey : ""}{(view.estimateScale ?? 1) > 1 ? " · 校准系数 ×" + view.estimateScale!.toFixed(2) : ""}</p> : null}
        {view.reasons?.map((reason) => <p className="note" key={reason}>{reason}</p>)}
        {(view.items?.length ?? 0) > 0 ? <details><summary className="note">查看保留与搬出原因</summary>{view.items!.map((item) => <p className="note" key={item.tool + item.action}>{item.tool} · {item.action} {item.count} 条</p>)}</details> : null}
        {(() => {
          const recent = (stats.recentViews ?? []).filter((item) => item.producer === view.producer).slice(-12)
          if (recent.length < 2) return null
          return <div className="context-trend" role="img" aria-label={"最近输入预算占用：" + recent.map((item) => Math.round(item.afterTokens / Math.max(1, item.inputBudgetTokens) * 100) + "%").join("、")}>
            <span className="note">最近 {recent.length} 次请求</span><div className="context-trend-bars">{recent.map((item, index) => <span key={index} title={item.updatedAt + " · " + number(item.afterTokens) + " token"} style={{ height: Math.max(3, Math.min(100, item.afterTokens / Math.max(1, item.inputBudgetTokens) * 100)) + "%" }} />)}</div>
          </div>
        })()}
      </div>)}
      <p className="note">包含系统提示、任务记录与工具定义；另留 10% 估算余量。容量来自配置，未自动识别模型；估算可根据已报告用量保守校准。</p>
    </section> : null}
    <section className="dashboard-section" aria-label="模型用量">
      <h3 className="dashboard-heading">模型用量<span>供应商实报</span></h3>
      {modelUsage === null ? <p className="empty">持久化用量记录暂不可用</p> : <>
        <p className="dashboard-total"><strong>{number(modelUsage.inputTokens + modelUsage.outputTokens)}</strong><span>已报告 token</span></p>
        <dl className="metric-grid"><Metric label="输入 token" value={modelUsage.inputTokens} /><Metric label="输出 token" value={modelUsage.outputTokens} /><Metric label="模型回复" value={modelUsage.calls} /><Metric label="未报告用量" value={modelUsage.unreported} warning={modelUsage.unreported > 0} /></dl>
        {modelUsage.calls === 0 ? <p className="note">尚无模型回复记录</p> : null}
        {modelUsage.byProducer.length > 1 ? <div className="dashboard-breakdown">{modelUsage.byProducer.map((spend) => <p className="note" key={spend.producer}>{spend.producer === "lead" ? "主系统" : "专家 " + spend.producer} · 输入 {number(spend.inputTokens)} / 输出 {number(spend.outputTokens)}{spend.unreported > 0 ? " · " + spend.unreported + " 次未报" : ""}</p>)}</div> : null}
      </>}
    </section>
    <section className="dashboard-section" aria-label="上下文管理">
      {stats.distillQueue ? <p className="note">摘要排队 {stats.distillQueue.queued} · 正在运行 {stats.distillQueue.active}</p> : null}
      <h3 className="dashboard-heading">上下文管理<span>按字符估算</span></h3>
      <p className="dashboard-total"><strong>{number(stats.tokensSaved)}</strong><span>估算搬出 token</span></p>
      <dl className="kv"><dt>搬出正文</dt><dd className="kv-num">{number(stats.offloaded)}</dd><dt>索引条目</dt><dd className="kv-num">{number(stats.stored)}</dd><dt>重复读取</dt><dd className="kv-num">{number(stats.duplicateObservations)}</dd><dt>取回原文</dt><dd className="kv-num">{number(stats.dereferences)}</dd><dt>模型摘要</dt><dd className="kv-num">{number(stats.distilled)}</dd><dt>预算跳过</dt><dd className="kv-num">{number(stats.distillSkipped)}</dd><dt>盲写</dt><dd className={stats.blindWrites > 0 ? "kv-num is-warn" : "kv-num"}>{number(stats.blindWrites)}</dd></dl>
      {stats.distillCalls > 0 ? <div className="dashboard-breakdown"><p className="note">蒸馏 {stats.distillCalls} 次 · 输入 {number(stats.distillInputTokens)} / 输出 {number(stats.distillOutputTokens)} token{stats.distillUnreported > 0 ? " · " + stats.distillUnreported + " 次未报用量" : ""}</p>{stats.distillBy.length > 1 ? stats.distillBy.map((spend) => <p className="note" key={spend.producer}>{spend.producer === "lead" ? "主系统" : "专家 " + spend.producer} · 蒸馏 {spend.calls} 次 · 输入 {number(spend.inputTokens)} / 输出 {number(spend.outputTokens)}{spend.unreported > 0 ? " · " + spend.unreported + " 次未报" : ""}</p>) : null}</div> : null}
      {stats.distillCalls > 0 ? <p className="note">摘要处理中 {number(stats.distillPending ?? 0)} · 失败 {number(stats.distillFailed ?? 0)} · 未实报输入估算 {number(stats.distillEstimatedInputTokens ?? 0)} token</p> : null}
      <p className="note">搬出量是存档正文累计大小；本轮减少量已扣除索引占用。取回和摘要会产生额外开销，不能据此直接推算账单节省。</p>
    </section>
  </div>
}
