import { t, useLocale } from "../../lib/i18n"
import { useEffect } from "react"
import type { ReactActivityMessageRenderer } from "@copilotkit/react-core/v2"
import { MOA_BRANCH_ACTIVITY, moaBranchContentSchema, type MoaBranchContent } from "@orrery/shared"
import { counted, seconds } from "../../lib/format"
import { recordBranch } from "./activityStore"

/**
 * One row per MoA seat, updated in place as that branch streams.
 *
 * The numbers shown are characters the harness actually counted, and a seat that
 * failed is named as failed rather than disappearing: an aggregator that quietly
 * merged two opinions instead of three is a difference the user is entitled to
 * see while it happens, not only in the result.
 *
 * The same report is mirrored into the seat board on the right. That is a
 * duplicate of the *value*, never of the decision about how to say it - both
 * surfaces call the same formatters, so they cannot drift.
 */
export function BranchActivityRow({ content }: { content: MoaBranchContent }): React.ReactElement {
  useLocale()
  const label = content.role === "aggregator" ? t("汇总") : content.profileId

  useEffect(() => {
    recordBranch(content)
  }, [content])

  return (
    <div className={`moa-branch moa-branch-${content.status}`}>
      <span className="moa-branch-dot" aria-hidden="true" />
      <span className="moa-branch-name">{label}</span>
      <span className="moa-branch-state">
        {content.status === "running" && t("输出中 {0}", counted(content.chars))}
        {content.status === "done" && `${counted(content.chars)}${seconds(content.ms)}`}
        {content.status === "failed" && t("失败：{0}", content.error ?? t("未知原因"))}
      </span>
    </div>
  )
}

/**
 * Registered on the provider as `renderActivityMessages`. The content schema is
 * the same one the harness validates against before emitting, so a report that
 * drifted is dropped at the source instead of arriving here as a half-shaped
 * object the renderer would have to guess at.
 */
export const moaBranchRenderer: ReactActivityMessageRenderer<MoaBranchContent> = {
  activityType: MOA_BRANCH_ACTIVITY,
  content: moaBranchContentSchema,
  render: BranchActivityRow,
}
