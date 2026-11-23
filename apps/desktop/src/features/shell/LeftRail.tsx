import { useState } from "react"
import { useCopilotChatConfiguration } from "@copilotkit/react-core/v2"
import { SettingsForm, SettingsSummaries, type SettingsSection } from "../settings/SettingsSections"
import { TeamSection } from "../team/TeamForm"
import { Dialog } from "./Dialog"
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
 * the model that answers. The last two open a small window in the middle of the
 * screen over a dimmed app. The rail keeps showing what is currently in effect
 * while the window edits it, so the value being changed stays on screen rather
 * than being swapped out for a form - and the dimming says the panel wants an
 * answer before the rest of the app continues.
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

  const close = (): void => setOpen(null)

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
              close()
              chat?.startNewThread()
            }}
          >
            新任务
          </button>
          <button
            type="button"
            className="nav-item"
            aria-haspopup="dialog"
            aria-expanded={open === "workspace"}
            disabled={!settings.supported}
            title={settings.supported ? undefined : "开发模式下配置来自仓库 .env，不可修改"}
            onClick={() => toggle("workspace")}
          >
            新建工作区
          </button>
          <button
            type="button"
            className="nav-item"
            aria-haspopup="dialog"
            aria-expanded={open === "team"}
            disabled={!settings.supported}
            title={settings.supported ? undefined : "开发模式下配置来自仓库 .env，不可修改"}
            onClick={() => toggle("team")}
          >
            团队协作
          </button>
          <button
            type="button"
            className="nav-item"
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

      {open !== null ? (
        <Dialog
          label={open === "workspace" ? "新建工作区" : open === "team" ? "团队协作" : "设置"}
          onClose={close}
        >
          {open === "team" ? (
            <TeamSection boot={boot} onClose={close} />
          ) : (
            <SettingsForm settings={settings} section={open} onClose={close} />
          )}
        </Dialog>
      ) : null}
    </nav>
  )
}
