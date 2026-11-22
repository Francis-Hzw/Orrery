import { useRef, useState } from "react"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import { SettingsForm, SettingsSummaries, type SettingsSection } from "../settings/SettingsSections"
import { Popover } from "./Popover"
import { ThreadList } from "../threads/ThreadList"
import { CheckpointTimeline } from "../threads/CheckpointTimeline"
import { useRunNonce } from "../../lib/useRunNonce"
import { useSettings } from "../../lib/useSettings"
import type { BootInfo } from "../../lib/boot"

/**
 * The left rail: what to do, where the agent is working, which conversations
 * exist, and where this one has been.
 *
 * Three entry points: start a task, choose the folder it works in, or configure
 * the model that answers. The last two open a popover anchored to the button
 * that was pressed - the panel appears under the control, so the connection
 * between the click and what it changed stays visible, and the rail itself
 * keeps showing the current values rather than swapping them out for a form.
 *
 * It is not a modal: the conversation stays readable and the rail stays
 * readable behind it, and nothing needs to be dismissed before something else
 * can be looked at.
 *
 * `useSettings` is called here, once, and handed to both halves. Two calls
 * would be two fetches of the settings file and the running harness, which is
 * how a summary and its own form could end up naming different vendors.
 */
export function LeftRail({ boot }: { boot: BootInfo }) {
  const chat = useCopilotChatConfiguration()
  const settings = useSettings(boot)
  const runNonce = useRunNonce()
  const [open, setOpen] = useState<SettingsSection | null>(null)
  const workspaceRef = useRef<HTMLButtonElement | null>(null)
  const modelRef = useRef<HTMLButtonElement | null>(null)

  const close = (): void => setOpen(null)

  function toggle(section: SettingsSection) {
    setOpen((current) => (current === section ? null : section))
  }

  // Which button the panel belongs to. Read from the ref during render, which
  // is safe here because both buttons are mounted before either can be clicked.
  const anchor = open === "workspace" ? workspaceRef.current : open === "model" ? modelRef.current : null

  return (
    <nav className="rail rail-left" aria-label="主导航">
      <section className="panel">
        <div className="nav">
          <button
            type="button"
            className="btn btn-primary btn-block"
            onClick={() => {
              close()
              chat?.startNewThread()
            }}
          >
            新任务
          </button>
          <button
            ref={workspaceRef}
            type="button"
            className="nav-item"
            aria-current={open === "workspace"}
            aria-haspopup="dialog"
            aria-expanded={open === "workspace"}
            disabled={!settings.supported}
            title={settings.supported ? undefined : "开发模式下配置来自仓库 .env，不可修改"}
            onClick={() => toggle("workspace")}
          >
            新建工作区
          </button>
          <button
            ref={modelRef}
            type="button"
            className="nav-item"
            aria-current={open === "model"}
            aria-haspopup="dialog"
            aria-expanded={open === "model"}
            disabled={!settings.supported}
            title={settings.supported ? undefined : "开发模式下配置来自仓库 .env，不可修改"}
            onClick={() => toggle("model")}
          >
            设置
          </button>
        </div>
      </section>

      <SettingsSummaries settings={settings} />

      <ThreadList boot={boot} runNonce={runNonce} />

      {chat?.threadId !== undefined ? (
        <CheckpointTimeline boot={boot} threadId={chat.threadId} runNonce={runNonce} />
      ) : null}

      {open !== null && anchor !== null ? (
        <Popover label={open === "workspace" ? "新建工作区" : "设置"} anchor={anchor} onClose={close}>
          <SettingsForm settings={settings} section={open} onClose={close} />
        </Popover>
      ) : null}
    </nav>
  )
}
