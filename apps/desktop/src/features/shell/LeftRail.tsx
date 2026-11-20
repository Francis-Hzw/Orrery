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
 * Three entry points, straight off the template: start a task, choose the
 * folder it works in, or configure the model that answers. The two
 * configuration forms open right where their summary panels sit, so the switch
 * between "looking at the current value" and "changing it" is one click and
 * never a jump across the column.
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
            className="btn btn-primary btn-block"
            onClick={() => {
              setOpen(null)
              chat?.startNewThread()
            }}
          >
            新任务
          </button>
          <button type="button" className="nav-item" aria-current={open === "workspace"} onClick={() => toggle("workspace")}>
            新建工作区
          </button>
          <button type="button" className="nav-item" aria-current={open === "model"} onClick={() => toggle("model")}>
            设置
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
