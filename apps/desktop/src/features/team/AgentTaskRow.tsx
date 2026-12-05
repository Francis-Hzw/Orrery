import { t, useLocale } from "../../lib/i18n"
import type { ReactActivityMessageRenderer } from "@copilotkit/react-core/v2"
import { AGENT_TASK_ACTIVITY, agentTaskContentSchema, type AgentTaskContent } from "@orrery/shared"
import { counted } from "../../lib/format"

/**
 * One row per delegation, updated in place while the expert works.
 *
 * The character count is the harness's own tally of what it received, not an
 * estimate and not the model's claim about itself - which is the only reason it is
 * worth a column. A failed expert stays on the row with its reason instead of
 * vanishing: "the second opinion is missing" is a fact about the answer the user is
 * about to read, and silence would look exactly like agreement.
 */
export function AgentTaskRow({ content }: { content: AgentTaskContent }): React.ReactElement {
  useLocale()
  return (
    <div className={`agent-task agent-task-${content.status}`} role="status">
      <span className="agent-task-dot" aria-hidden="true" />
      <span className="agent-task-name">{content.label}</span>
      <span className="agent-task-state">
        {content.status === "running" && t("工作中 {0}", counted(content.chars))}
        {content.status === "done" && counted(content.chars)}
        {content.status === "failed" && t("失败：{0}", content.error ?? t("未知原因"))}
      </span>
    </div>
  )
}

/**
 * Registered on the provider as `renderActivityMessages`, beside the MoA row.
 *
 * Same rule as that one: the content schema is the one the harness validated
 * before emitting, so a drifted report is dropped at the source rather than
 * reaching here as an object this component would have to guess about.
 */
export const agentTaskRenderer: ReactActivityMessageRenderer<AgentTaskContent> = {
  activityType: AGENT_TASK_ACTIVITY,
  content: agentTaskContentSchema,
  render: AgentTaskRow,
}
