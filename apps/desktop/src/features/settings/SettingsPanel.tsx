import { useEffect, useState } from "react"
import { canConfigure, getSettings, pickFolder, saveSettings, type SettingsView } from "../../lib/settings"

type State =
  | { kind: "unsupported" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; view: SettingsView }

/**
 * The two things the packaged app cannot guess: which project the agent works
 * on, and who to ask.
 *
 * Before this, both lived in a JSON file that only someone who had read the
 * source knew about, which made the installed application usable by exactly one
 * person. The key is write-only on purpose - the panel can set it and forget it
 * but never shows it - and saving restarts the sidecar, because the workspace
 * and the credential enter its environment at spawn and the graph keeps the
 * model it was built with for the life of the process.
 */
export function SettingsPanel() {
  const [state, setState] = useState<State>({ kind: canConfigure() ? "loading" : "unsupported" })
  const [editing, setEditing] = useState(false)
  const [workspace, setWorkspace] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => {
    if (!canConfigure()) return

    getSettings().then(
      (view) => {
        setState({ kind: "ready", view })
        setWorkspace(view.workspace)
        // A first run opens the form rather than showing a status the user has
        // to click into: there is nothing else in the app that works yet.
        if (!view.configured) setEditing(true)
      },
      (reason: unknown) =>
        setState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) }),
    )
  }, [])

  if (state.kind === "unsupported") {
    return (
      <section className="settings-panel">
        <p className="thread-note">
          浏览器开发模式下配置来自仓库的 .env，这里读不到也写不了。
        </p>
      </section>
    )
  }

  if (state.kind === "loading") {
    return (
      <section className="settings-panel">
        <p className="thread-note">正在读取配置…</p>
      </section>
    )
  }

  if (state.kind === "error") {
    return (
      <section className="settings-panel">
        <p className="thread-error">配置读取失败：{state.message}</p>
      </section>
    )
  }

  const { view } = state

  /**
   * The draft always starts from what is actually configured. Without this, a
   * cancelled typo stays in the field and the next save - of anything - sends it
   * along, which is how "清除 key" turned into a refused write: the abandoned
   * path was still in the box.
   */
  function openForm() {
    setWorkspace(view.workspace)
    setApiKey("")
    setFailure(null)
    setEditing(true)
  }

  function closeForm() {
    setWorkspace(view.workspace)
    setApiKey("")
    setFailure(null)
    setEditing(false)
  }

  async function chooseFolder() {
    setFailure(null)
    try {
      const chosen = await pickFolder(view.workspace)
      if (chosen !== null) setWorkspace(chosen)
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason))
    }
  }

  /** `undefined` means "leave that alone"; an empty key means "forget it". */
  async function save(forgetKey: boolean) {
    setBusy(true)
    setFailure(null)

    try {
      await saveSettings({
        ...(workspace !== view.workspace ? { workspace } : {}),
        ...(forgetKey ? { apiKey: "" } : apiKey.length > 0 ? { apiKey } : {}),
      })
      // Nothing to clean up afterwards: the restart reloads this page, and the
      // reloaded panel reads the state the save produced.
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason))
      setBusy(false)
    }
  }

  return (
    <section className="settings-panel">
      <div className="settings-panel-head">
        <span className="settings-panel-title">配置</span>
        {!editing ? (
          <button type="button" onClick={openForm}>
            修改
          </button>
        ) : null}
      </div>

      {!editing ? (
        <>
          <p className="settings-line">
            <span className="settings-label">项目</span>
            <span className="settings-value" title={view.workspace}>
              {view.workspace}
            </span>
          </p>
          <p className={view.hasKey ? "settings-line" : "settings-line settings-line-warn"}>
            <span className="settings-label">模型 key</span>
            <span className="settings-value">{view.hasKey ? "已配置" : "未配置"}</span>
          </p>
        </>
      ) : (
        <>
          <label className="settings-field">
            <span className="settings-label">项目文件夹</span>
            <input
              type="text"
              value={workspace}
              onChange={(event) => setWorkspace(event.target.value)}
              placeholder="D:\\code\\my-project"
              spellCheck={false}
            />
          </label>

          <div className="settings-actions">
            <button type="button" onClick={() => void chooseFolder()}>
              选择文件夹
            </button>
          </div>

          <label className="settings-field">
            <span className="settings-label">DeepSeek API key</span>
            <input
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={view.hasKey ? "留空表示不修改" : "粘贴 key"}
              spellCheck={false}
              autoComplete="off"
            />
          </label>

          {/* Said out loud because it is otherwise a surprise: the restart is how
              the settings reach the process that uses them. */}
          <p className="thread-note">保存会重启 harness，聊天窗会重置；已记录的会话仍在，点开即可继续。</p>

          <div className="settings-actions">
            <button
              type="button"
              className="settings-save"
              disabled={busy}
              onClick={() => void save(false)}
            >
              {busy ? "保存并重启…" : "保存并重启"}
            </button>
            {view.hasKey ? (
              <button type="button" disabled={busy} onClick={() => void save(true)}>
                清除 key
              </button>
            ) : null}
            <button type="button" disabled={busy} onClick={closeForm}>
              取消
            </button>
          </div>
        </>
      )}

      {failure ? <p className="thread-error">{failure}</p> : null}
    </section>
  )
}
