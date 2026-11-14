import type { ReactActivityMessageRenderer } from "@copilotkit/react-core/v2"
import { MOA_BRANCH_ACTIVITY, moaBranchContentSchema, type MoaBranchContent } from "@orrery/shared"

/**
 * One row per MoA seat, updated in place as that branch streams.
 *
 * The numbers shown are characters the harness actually counted, and a seat that
 * failed is named as failed rather than disappearing: an aggregator that quietly
 * merged two opinions instead of three is a difference the user is entitled to
 * see while it happens, not only in the result.
 */
export function BranchActivityRow({ content }: { content: MoaBranchContent }): React.ReactElement {
  const label = content.role === "aggregator" ? "汇总" : content.profileId

  return (
    <div className={`moa-branch moa-branch-${content.status}`}>
      <span className="moa-branch-dot" aria-hidden="true" />
      <span className="moa-branch-name">{label}</span>
      <span className="moa-branch-state">
        {content.status === "running" && `输出中 ${counted(content.chars)}`}
        {content.status === "done" && `${counted(content.chars)}${seconds(content.ms)}`}
        {content.status === "failed" && `失败：${content.error ?? "未知原因"}`}
      </span>
    </div>
  )
}

function counted(chars: number): string {
  return chars >= 1000 ? `${(chars / 1000).toFixed(1)}k 字` : `${chars} 字`
}

function seconds(ms: number | undefined): string {
  return ms === undefined ? "" : ` · ${(ms / 1000).toFixed(1)}s`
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
