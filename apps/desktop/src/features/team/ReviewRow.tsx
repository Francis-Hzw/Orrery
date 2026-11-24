import type { ReactActivityMessageRenderer } from "@copilotkit/react-core/v2"
import { REVIEW_ACTIVITY, reviewActivityContentSchema, type ReviewActivityContent } from "@orrery/shared"

/**
 * The delivery gate's second look, after the author had its turn.
 *
 * Three numbers, not a verdict: "仍然成立" is something the harness read back off the
 * disk, while "引用行已改动" means only that this check can no longer see the line - the
 * two are coloured apart here precisely because reading them as one claim ("the review
 * passed") would be a lie this component would be telling on the harness's behalf.
 *
 * Not yet seen in a real window: the approval and board surfaces are disabled in dev
 * mode, so this row is written-but-unverified until S6c runs the packaged build over CDP.
 */
export function ReviewRow({ content }: { content: ReviewActivityContent }): React.ReactElement {
  const visible = content.findings.filter((finding) => finding.bucket === "still")

  return (
    <div className={`review-row ${content.still > 0 ? "review-row-open" : "review-row-clear"}`} role="status">
      <span className="review-row-title">交付闸门复核 · 第 {content.round} 轮</span>
      <span className="review-row-counts">
        仍然成立 {content.still} · 行已改动 {content.changed} · 读不到 {content.unreadable}
      </span>
      {visible.length > 0 ? (
        <ul className="review-row-list">
          {visible.map((finding) => (
            <li key={`${finding.file}:${finding.line}`}>
              {finding.file}:{finding.line} · {finding.detail}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export const reviewRenderer: ReactActivityMessageRenderer<ReviewActivityContent> = {
  activityType: REVIEW_ACTIVITY,
  content: reviewActivityContentSchema,
  render: ReviewRow,
}
