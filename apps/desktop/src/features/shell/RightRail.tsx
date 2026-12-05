import { t, useLocale } from "../../lib/i18n"
import { ChartNoAxesCombined, Clock3, PanelRightClose, Users } from "lucide-react"
import { SubagentBoard } from "../moa/SubagentBoard"
import { ContextStatsPanel } from "../context/ContextStatsPanel"
import { CheckpointTimeline } from "../threads/CheckpointTimeline"
import { ChangeReview } from "../threads/ChangeReview"
import { useRunNonce } from "../../lib/useRunNonce"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import { Tabs } from "./Tabs"
import type { BootInfo } from "../../lib/boot"

export type InspectorTab = "dashboard" | "team" | "timeline" | "changes"

export function RightRail({ boot, tab, onTabChange, onCollapse }: { boot: BootInfo; tab: InspectorTab; onTabChange: (tab: InspectorTab) => void; onCollapse?: () => void }) {
  useLocale()
  const chat = useCopilotChatConfiguration()
  const runNonce = useRunNonce()
  const threadId = chat?.threadId
  return (
    <aside className="rail rail-right" aria-label={t("任务检查器")}>
      <div className="inspector-heading"><span className="section-eyebrow">{t("任务检查器")}</span><span className="note">{threadId ? t("当前会话") : t("等待新任务")}</span>{onCollapse ? <button type="button" className="icon-button" title={t("收起任务检查器 (Ctrl+Shift+B)")} aria-label={t("收起任务检查器")} aria-expanded={true} aria-controls="workspace-inspector" onClick={onCollapse}><PanelRightClose size={17} aria-hidden="true" /></button> : null}</div>
      <Tabs label={t("任务信息")} value={tab} onChange={onTabChange} options={[
        { id: "dashboard", label: t("仪表盘"), icon: <ChartNoAxesCombined size={14} /> },
        { id: "changes", label: t("改动") },
        { id: "timeline", label: t("时间线"), icon: <Clock3 size={14} /> },
        { id: "team", label: t("协作"), icon: <Users size={14} /> },
      ]}>
        {(id) => id === "team" ? <SubagentBoard /> : threadId ? id === "dashboard" ? (
          <ContextStatsPanel key={threadId} boot={boot} threadId={threadId} runNonce={runNonce} />
        ) : id === "changes" ? <ChangeReview key={threadId} boot={boot} threadId={threadId} runNonce={runNonce} /> : <CheckpointTimeline key={threadId} boot={boot} threadId={threadId} runNonce={runNonce} /> : (
          <div className="inspector-empty"><span className="empty-orbit" aria-hidden="true">{id === "dashboard" ? <ChartNoAxesCombined size={24} /> : <Clock3 size={24} />}</span>
            <strong>{id === "dashboard" ? t("暂无用量") : id === "changes" ? t("暂无改动") : t("暂无检查点")}</strong>
          </div>
        )}
      </Tabs>
    </aside>
  )
}
