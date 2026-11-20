import { SubagentBoard } from "../moa/SubagentBoard"
import { ContextStatsPanel } from "../context/ContextStatsPanel"
import { useRunNonce } from "../../lib/useRunNonce"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import type { BootInfo } from "../../lib/boot"

/**
 * The right rail answers the two questions the transcript is bad at: what is
 * running now, and what the context manager did about it.
 *
 * Both are mirrors of state the harness already reports - the seat rows are the
 * same activity events the conversation shows inline, and the numbers come from
 * the store's own counts. Nothing here is measured twice, because a second
 * measurement is a second answer.
 */
export function RightRail({ boot }: { boot: BootInfo }) {
  const chat = useCopilotChatConfiguration()
  const runNonce = useRunNonce()

  return (
    <aside className="rail rail-right" aria-label="运行状态">
      <SubagentBoard />

      {chat?.threadId !== undefined ? <ContextStatsPanel boot={boot} threadId={chat.threadId} runNonce={runNonce} /> : null}
    </aside>
  )
}
