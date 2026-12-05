import { t, useLocale, getLocale } from "../../lib/i18n"
import type { ContextStatsResponse } from "@orrery/shared"

const number = (value: number) => value.toLocaleString(getLocale())

function Metric({ label, value, warning = false }: { label: string; value: number; warning?: boolean }) {
  useLocale()
  return <div className={warning ? "metric-card is-warn" : "metric-card"}><dt>{label}</dt><dd>{number(value)}</dd></div>
}

/** Estimated context savings and provider measurements remain separate. */
export function ContextDashboard({ report: { stats, modelUsage } }: { report: ContextStatsResponse }) {
  useLocale()
  return <div className="context-dashboard">
    {(stats.latestViews?.length ?? 0) > 0 ? <section className="dashboard-section" aria-label={t("当前上下文")}>
      <h3 className="dashboard-heading">{t("当前上下文")}<span>{t("最近请求估算")}</span></h3>
      {stats.latestViews!.map((view) => <div className="dashboard-breakdown" key={view.producer}>
        <p className="note">{view.producer === "lead" ? t("主系统") : t("专家 ") + view.producer} · {Math.round(view.afterTokens / view.contextWindowTokens * 100)}{t("% 容量")}{view.overBudget ? t(" · 超过输入预算") : ""}</p>
        <label className="context-budget-label">{t("输入预算占用 ")}{Math.round(view.afterTokens / Math.max(1, view.inputBudgetTokens) * 100)}%
          <meter className="context-budget-meter" min={0} max={Math.max(1, view.inputBudgetTokens)} value={Math.min(view.afterTokens, view.inputBudgetTokens)} aria-label={view.producer + t(" 输入预算占用")} />
        </label>
        <dl className="kv"><dt>{t("整理前 / 后")}</dt><dd className="kv-num">{number(view.beforeTokens)} / {number(view.afterTokens)}</dd>
          <dt>{t("本轮减少")}</dt><dd className="kv-num">{number(view.reductionTokens)}</dd>
          <dt>{t("输入预算")}</dt><dd className="kv-num">{number(view.inputBudgetTokens)}</dd>
          <dt>{t("回答预留")}</dt><dd className="kv-num">{number(view.responseReserveTokens)}</dd></dl>
        {view.durationMs !== undefined || (view.reasons?.length ?? 0) > 0 || (view.items?.length ?? 0) > 0 ? <details className="help-details"><summary>{t("整理详情")}</summary>
          {view.durationMs !== undefined ? <p className="note">{t("耗时 ")}{view.durationMs.toFixed(2)} ms{view.modelKey ? " · " + view.modelKey : ""}{(view.estimateScale ?? 1) > 1 ? t(" · 校准系数 ×") + view.estimateScale!.toFixed(2) : ""}</p> : null}
          {view.reasons?.map((reason) => <p className="note" key={reason}>{reason}</p>)}
          {view.items?.map((item) => <p className="note" key={item.tool + item.action}>{item.tool} · {item.action} {item.count}{t(" 条")}</p>)}
        </details> : null}
        {(() => {
          const recent = (stats.recentViews ?? []).filter((item) => item.producer === view.producer).slice(-12)
          if (recent.length < 2) return null
          return <div className="context-trend" role="img" aria-label={t("最近输入预算占用：") + recent.map((item) => Math.round(item.afterTokens / Math.max(1, item.inputBudgetTokens) * 100) + "%").join("、")}>
            <span className="note">{t("最近 ")}{recent.length}{t(" 次请求")}</span><div className="context-trend-bars">{recent.map((item, index) => <span key={index} title={item.updatedAt + " · " + number(item.afterTokens) + " token"} style={{ height: Math.max(3, Math.min(100, item.afterTokens / Math.max(1, item.inputBudgetTokens) * 100)) + "%" }} />)}</div>
          </div>
        })()}
      </div>)}
      <details className="help-details"><summary>{t("估算口径")}</summary><p className="note">{t("包含系统提示、任务记录与工具定义，另留 10% 余量。容量取自配置，估算会按已报告用量保守校准。")}</p></details>
    </section> : null}
    <section className="dashboard-section" aria-label={t("模型用量")}>
      <h3 className="dashboard-heading">{t("模型用量")}<span>{t("供应商实报")}</span></h3>
      {modelUsage === null ? <p className="empty">{t("用量暂不可用")}</p> : <>
        <p className="dashboard-total"><strong>{number(modelUsage.inputTokens + modelUsage.outputTokens)}</strong><span>{t("已报告 token")}</span></p>
        <dl className="metric-grid"><Metric label={t("输入 token")} value={modelUsage.inputTokens} /><Metric label={t("输出 token")} value={modelUsage.outputTokens} /><Metric label={t("模型回复")} value={modelUsage.calls} /><Metric label={t("未报告用量")} value={modelUsage.unreported} warning={modelUsage.unreported > 0} /></dl>
        {modelUsage.byProducer.length > 1 ? <div className="dashboard-breakdown">{modelUsage.byProducer.map((spend) => <p className="note" key={spend.producer}>{spend.producer === "lead" ? t("主系统") : t("专家 ") + spend.producer}{t(" · 输入 ")}{number(spend.inputTokens)}{t(" / 输出 ")}{number(spend.outputTokens)}{spend.unreported > 0 ? " · " + spend.unreported + t(" 次未报") : ""}</p>)}</div> : null}
      </>}
    </section>
    <section className="dashboard-section" aria-label={t("上下文管理")}>
      {stats.distillQueue && stats.distillQueue.queued + stats.distillQueue.active > 0 ? <p className="note">{t("摘要排队 ")}{stats.distillQueue.queued}{t(" · 正在运行 ")}{stats.distillQueue.active}</p> : null}
      <h3 className="dashboard-heading">{t("上下文管理")}<span>{t("按字符估算")}</span></h3>
      <p className="dashboard-total"><strong>{number(stats.tokensSaved)}</strong><span>{t("估算搬出 token")}</span></p>
      <dl className="kv"><dt>{t("搬出正文")}</dt><dd className="kv-num">{number(stats.offloaded)}</dd><dt>{t("索引条目")}</dt><dd className="kv-num">{number(stats.stored)}</dd><dt>{t("重复读取")}</dt><dd className="kv-num">{number(stats.duplicateObservations)}</dd><dt>{t("取回原文")}</dt><dd className="kv-num">{number(stats.dereferences)}</dd><dt>{t("模型摘要")}</dt><dd className="kv-num">{number(stats.distilled)}</dd><dt>{t("预算跳过")}</dt><dd className="kv-num">{number(stats.distillSkipped)}</dd><dt>{t("盲写")}</dt><dd className={stats.blindWrites > 0 ? "kv-num is-warn" : "kv-num"}>{number(stats.blindWrites)}</dd></dl>
      {stats.distillCalls > 0 ? <div className="dashboard-breakdown"><p className="note">{t("蒸馏 ")}{stats.distillCalls}{t(" 次 · 输入 ")}{number(stats.distillInputTokens)}{t(" / 输出 ")}{number(stats.distillOutputTokens)} token{stats.distillUnreported > 0 ? " · " + stats.distillUnreported + t(" 次未报用量") : ""}</p>{stats.distillBy.length > 1 ? stats.distillBy.map((spend) => <p className="note" key={spend.producer}>{spend.producer === "lead" ? t("主系统") : t("专家 ") + spend.producer}{t(" · 蒸馏 ")}{spend.calls}{t(" 次 · 输入 ")}{number(spend.inputTokens)}{t(" / 输出 ")}{number(spend.outputTokens)}{spend.unreported > 0 ? " · " + spend.unreported + t(" 次未报") : ""}</p>) : null}</div> : null}
      {stats.distillCalls > 0 ? <p className="note">{t("摘要处理中 ")}{number(stats.distillPending ?? 0)}{t(" · 失败 ")}{number(stats.distillFailed ?? 0)}{t(" · 未实报输入估算 ")}{number(stats.distillEstimatedInputTokens ?? 0)} token</p> : null}
      <details className="help-details"><summary>{t("统计口径")}</summary><p className="note">{t("搬出量为存档正文累计估算，本轮减少量已扣除索引。取回与摘要另有开销，不代表账单节省。")}</p></details>
    </section>
  </div>
}
