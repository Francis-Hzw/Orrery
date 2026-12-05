import { t, useLocale } from "../../lib/i18n"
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
 * Not seen in a window until S6c: the row was silent in the packaged build for a reason
 * that no unit test could see, because every test asserted on the durable message and only
 * the row passes through `reviewActivityContentSchema`. See `review.test.ts` for the
 * producer-side case that now covers it.
 */
export function ReviewRow({ content }: { content: ReviewActivityContent }): React.ReactElement {
  useLocale()
  const visible = content.findings.filter((finding) => finding.bucket === "still")

  return (
    <div className={`review-row ${content.still > 0 ? "review-row-open" : "review-row-clear"}`} role="status">
      <span className="review-row-title">{t("交付闸门复核 · 第 ")}{content.round}{t(" 轮")}</span>
      <span className="review-row-counts">{t("仍然成立 ")}{content.still}{t(" · 行已改动 ")}{content.changed}{t(" · 读不到 ")}{content.unreadable}
      </span>
      {/*
        The author's side of the same list, next to the machine's: "3 条仍然成立" and
        "1 条已驳回" is a different situation from "3 条无人表态", and collapsing them would
        hide exactly the case the gate exists to surface.
      */}
      <span className="review-row-verdicts">{t("采纳 ")}{content.adopted}{t(" · 驳回 ")}{content.rejected}{t(" · 未表态 ")}{content.unanswered}
        {content.offList > 0 ? t(" · 另有 {0} 条针对清单外的行", content.offList) : ""}
      </span>
      {visible.length > 0 ? (
        <ul className="review-row-list">
          {visible.map((finding) => (
            <li key={`${finding.file}:${finding.line}`}>
              {finding.file}:{finding.line} · {finding.detail}
              {finding.answered ? "" : t(" · 未表态")}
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
