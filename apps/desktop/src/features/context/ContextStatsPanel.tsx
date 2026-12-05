import { t, useLocale } from "../../lib/i18n"
import { TaskUsage } from "../threads/TaskUsage"
import { useEffect, useState } from "react"
import type { ContextStatsResponse } from "@orrery/shared"
import { fetchContextStats } from "../../lib/threads"
import { Disclosure } from "../shell/Disclosure"
import { ContextDashboard } from "./ContextDashboard"
import type { BootInfo } from "../../lib/boot"

export function ContextStatsPanel({ boot, threadId, runNonce }: { boot: BootInfo; threadId: string; runNonce: number }) {
  useLocale()
  const [report, setReport] = useState<ContextStatsResponse | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setFailure(null)
    fetchContextStats(boot, threadId, controller.signal).then(
      (value) => { if (!controller.signal.aborted) { setReport(value); setLoading(false) } },
      (reason: unknown) => { if (!controller.signal.aborted) { setFailure(reason instanceof Error ? reason.message : String(reason)); setLoading(false) } },
    )
    return () => controller.abort()
  }, [boot, threadId, runNonce, reload])
  const current = report?.stats.threadId === threadId ? report : null
  useEffect(() => {
    const queue = current?.stats.distillQueue
    if (!queue || queue.active + queue.queued === 0) return
    const timer = setTimeout(() => setReload((value) => value + 1), 1500)
    return () => clearTimeout(timer)
  }, [current])
  return (
    <><TaskUsage boot={boot} threadId={threadId} runNonce={runNonce} /><Disclosure title={t("用量概览")} onRefresh={() => setReload((value) => value + 1)} open>
      {loading && current === null ? <p className="empty" role="status">{t("正在读取统计…")}</p> : null}
      {failure ? <p className="warn" role="alert">{failure}{current ? t("（保留上次数据）") : ""}</p> : null}
      {current ? <div aria-busy={loading}><ContextDashboard report={current} />{loading ? <p className="note" role="status">{t("正在刷新…")}</p> : null}</div> : null}
    </Disclosure></>
  )
}
