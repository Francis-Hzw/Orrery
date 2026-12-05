import { t, useLocale } from "../../lib/i18n"
import { useSubagentPanel } from "./activityStore"
import { counted, seconds } from "../../lib/format"
import { Disclosure } from "../shell/Disclosure"
import type { MoaBranchContent } from "@orrery/shared"

/**
 * The live seat board.
 *
 * The same seats also appear in the transcript, where they belong to the
 * record; this one answers "what is running now" without scrolling. A seat that
 * failed is named as failed rather than dropped, because an aggregator that
 * quietly merged two opinions instead of three is something the user is
 * entitled to see while it happens.
 */
export function SubagentBoard() {
  useLocale()
  const panel = useSubagentPanel()

  return (
    <Disclosure title={t("子代理")} count={panel?.seats.length ?? null} open>
      {panel === null ? (
        <p className="empty">{t("暂无记录")}</p>
      ) : (
        panel.seats.map((seat) => <Seat key={seat.branchId} seat={seat} />)
      )}
    </Disclosure>
  )
}

function Seat({ seat }: { seat: MoaBranchContent }) {
  useLocale()
  const label = seat.role === "aggregator" ? t("汇总") : seat.profileId

  return (
    <div className={seat.status === "failed" ? "seat seat-failed" : "seat"}>
      <span className={`dot dot-${seat.status}`} aria-hidden="true" />
      <span className="seat-name">{label}</span>
      <span className="seat-state">
        {seat.status === "running" && t("输出中 {0}", counted(seat.chars))}
        {seat.status === "done" && `${counted(seat.chars)}${seconds(seat.ms)}`}
        {seat.status === "failed" && t("失败：{0}", seat.error ?? t("未知原因"))}
      </span>
    </div>
  )
}
