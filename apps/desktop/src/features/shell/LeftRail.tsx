import { useState } from "react"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import { SettingsSections, type SettingsSection } from "../settings/SettingsSections"
import { ThreadList } from "../threads/ThreadList"
import { CheckpointTimeline } from "../threads/CheckpointTimeline"
import { useRunNonce } from "../../lib/useRunNonce"
import type { BootInfo } from "../../lib/boot"

/**
 * The left rail: what to do, where the agent is working, which conversations
 * exist, and where this one has been.
 *
 * `新任务` is an action; the other two are views of state that is always
 * present, shown collapsed until asked. Keeping them in one column is the
 * proximity rule applied honestly - the workspace, the conversations in it and
 * the history of the current one are the same question from three distances.
 */
export function LeftRail({ boot }: { boot: BootInfo }) {
  const chat = useCopilotChatConfiguration()
  const runNonce = useRunNonce()
  const [open, setOpen] = useState<SettingsSection | null>(null)

  function toggle(section: SettingsSection) {
    setOpen((current) => (current === section ? null : section))
  }

  return (
    <nav className="rail rail-left" aria-label="主导航">
      <section className="panel">
        <div className="nav">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setOpen(null)
              chat?.startNewThread()
            }}
          >
            新任务
          </button>
          <button type="button" className="nav-item" aria-current={open === "workspace"} onClick={() => toggle("workspace")}>
            工作区
          </button>
          <button type="button" className="nav-item" aria-current={open === "model"} onClick={() => toggle("model")}>
            管理模型
          </button>
        </div>
      </section>

      <SettingsSections boot={boot} open={open} onOpen={setOpen} />

      <ThreadList boot={boot} runNonce={runNonce} />

      {chat?.threadId !== undefined ? (
        <CheckpointTimeline boot={boot} threadId={chat.threadId} runNonce={runNonce} />
      ) : null}
    </nav>
  )
}
