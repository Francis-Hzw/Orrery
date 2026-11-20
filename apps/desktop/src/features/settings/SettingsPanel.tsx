import { useEffect, useState } from "react"
import type { ProviderListResponse, ProviderSummary } from "@orrery/shared"
import {
  canConfigure,
  fetchProviders,
  getSettings,
  pickFolder,
  saveSettings,
  type SettingsView,
} from "../../lib/settings"
import type { BootInfo } from "../../lib/boot"

type State =
  | { kind: "unsupported" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; view: SettingsView; providers: ProviderListResponse }

/**
 * The three things the packaged app cannot guess: which project the agent works
 * on, who to ask, and the credential for that vendor.
 *
 * Before this, all three lived in a JSON file that only someone who had read
 * the source knew about. The credential is write-only on purpose - the panel can
 * set it and forget it but never shows it - and saving restarts the sidecar,
 * because these enter its environment at spawn and the graph keeps the model it
 * was built with for the life of the process.
 *
 * The provider list comes from the running sidecar rather than from anything in
 * this file, so the panel can only ever offer a vendor the harness knows how to
 * build, and can only ever write the credential under the name that vendor
 * actually reads.
 */
export function SettingsPanel({ boot }: { boot: BootInfo }) {
  const [state, setState] = useState<State>({ kind: canConfigure() ? "loading" : "unsupported" })
  const [editing, setEditing] = useState(false)
  const [workspace, setWorkspace] = useState("")
  const [provider, setProvider] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [model, setModel] = useState("")
  const [baseUrl, setBaseUrl] = useState("")
  const [toolCalling, setToolCalling] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => {
    if (!canConfigure()) return

    const controller = new AbortController()

    Promise.all([getSettings(), fetchProviders(boot, controller.signal)]).then(
      ([view, providers]) => {
        setState({ kind: "ready", view, providers })
        setWorkspace(view.workspace)
        setProvider(providers.active)
        setModel(providers.model)
        setToolCalling(providers.toolCallingDeclared)
        // A first run opens the form rather than showing a status the user has
        // to click into: there is nothing else in the app that works yet.
        if (!view.configured) setEditing(true)
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) })
      },
    )

    return () => controller.abort()
  }, [boot])

  if (state.kind === "unsupported") {
    return (
      <section className="settings-panel">
        <p className="thread-note">浏览器开发模式下配置来自仓库的 .env，这里读不到也写不了。</p>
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

  const { view, providers } = state
  const active = pick(providers.providers, providers.active)
  const draft = pick(providers.providers, provider)

  /**
   * The draft always starts from what is actually configured. Without this, a
   * cancelled typo stays in the field and the next save - of anything - sends it
   * along, which is how "清除 key" once turned into a refused write.
   */
  function openForm() {
    setWorkspace(view.workspace)
    setProvider(providers.active)
    setApiKey("")
    setModel(providers.model)
    setBaseUrl("")
    setToolCalling(providers.toolCallingDeclared)
    setFailure(null)
    setEditing(true)
  }

  function closeForm() {
    setWorkspace(view.workspace)
    setProvider(providers.active)
    setApiKey("")
    setModel(providers.model)
    setBaseUrl("")
    setToolCalling(providers.toolCallingDeclared)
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

  async function save(forgetKey: boolean) {
    setBusy(true)
    setFailure(null)

    const envSet: Record<string, string> = {}
    const envClear: string[] = []

    if (provider !== providers.active) envSet.ORRERY_PROVIDER = provider
    if (!forgetKey && apiKey.length > 0 && draft) envSet[draft.keyEnv] = apiKey
    // Compared against the *selected* vendor's default, not against whatever is
    // in effect right now. Comparing against the current value silently dropped
    // a model id that happened to equal the previous provider's default - the
    // field looked set, and the gateway came back on its own default instead.
    if (model.trim().length > 0 && model.trim() !== (draft?.defaultModel ?? "")) envSet.ORRERY_MODEL = model.trim()
    if (baseUrl.trim().length > 0 && draft?.baseUrlEnv) envSet[draft.baseUrlEnv] = baseUrl.trim()
    if (toolCalling) envSet.ORRERY_MODEL_TOOL_CALLING = "1"
    else if (providers.toolCallingDeclared) envClear.push("ORRERY_MODEL_TOOL_CALLING")

    try {
      await saveSettings({
        ...(workspace !== view.workspace ? { workspace } : {}),
        ...(Object.keys(envSet).length > 0 ? { envSet } : {}),
        ...(forgetKey && draft ? { envClear: [...envClear, draft.keyEnv] } : envClear.length > 0 ? { envClear } : {}),
      })
      // Nothing to clean up afterwards: the restart reloads this page, and the
      // reloaded panel reads the state the save produced.
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : String(reason))
      setBusy(false)
    }
  }

  const switchingToKeyless =
    editing && draft !== undefined && draft.keyEnv !== active?.keyEnv && !view.envKeys.includes(draft.keyEnv) && apiKey.length === 0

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

      {/* A name that is configured but not registered is a typo in a file, and
          the app will not answer until it is fixed. Saying which one, rather
          than falling back to an installed vendor, is the whole difference
          between a confusing outage and a short one. */}
      {!active ? (
        <p className="thread-error">
          当前配置的模型供应商「{providers.active}」没有注册，agent 不会回答。可用的有：
          {providers.providers.map((entry) => entry.id).join("、")}。
        </p>
      ) : null}

      {!editing ? (
        <>
          <p className="settings-line">
            <span className="settings-label">项目</span>
            <span className="settings-value" title={view.workspace}>
              {view.workspace}
            </span>
          </p>
          <p className={active ? "settings-line" : "settings-line settings-line-warn"}>
            <span className="settings-label">供应商</span>
            <span className="settings-value">{active ? active.label : `${providers.active}（未注册）`}</span>
          </p>

          {/* Only when the selected vendor exists. Asked of a name nothing
              registers, "模型 key 未配置" would be a half truth: a key is
              stored, under a vendor that is not the one in effect. The warning
              above already says which problem this is. */}
          {active ? (
            <p className={view.envKeys.includes(active.keyEnv) ? "settings-line" : "settings-line settings-line-warn"}>
              <span className="settings-label">模型 key</span>
              <span className="settings-value">{view.envKeys.includes(active.keyEnv) ? "已配置" : "未配置"}</span>
            </p>
          ) : null}

          <p className="settings-line">
            <span className="settings-label">模型</span>
            <span className="settings-value">{providers.model}</span>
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
            <span className="settings-label">模型供应商</span>
            <select
              className="settings-select"
              value={provider}
              onChange={(event) => {
                setProvider(event.target.value)
                setApiKey("")
              }}
            >
              {providers.providers.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.label}（默认 {entry.defaultModel}）
                </option>
              ))}
              {!draft ? <option value={provider}>{`${provider}（未注册）`}</option> : null}
            </select>
          </label>

          {draft ? (
            <label className="settings-field">
              <span className="settings-label">{`${draft.label} API key`}</span>
              <input
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={view.envKeys.includes(draft.keyEnv) ? "留空表示不修改" : "粘贴 key"}
                spellCheck={false}
                autoComplete="off"
              />
              <span className="settings-env">{draft.keyEnv}</span>
            </label>
          ) : (
            <p className="thread-error">这个供应商名没有注册，key 无处可写；请改回列表里的一个。</p>
          )}

          {draft?.baseUrlEnv ? (
            <label className="settings-field">
              <span className="settings-label">接口地址（可选）</span>
              <input
                type="text"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder="留空表示不修改；网关常需指定"
                spellCheck={false}
              />
              <span className="settings-env">{draft.baseUrlEnv}</span>
            </label>
          ) : null}

          <label className="settings-field">
            <span className="settings-label">模型 id</span>
            <input
              type="text"
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder={draft ? `默认 ${draft.defaultModel}` : "模型 id"}
              spellCheck={false}
            />
            <span className="settings-env">ORRERY_MODEL</span>
          </label>

          {/* A gateway hosting a model the SDK has no profile for is refused by
              default, and this is the one line that says otherwise. Unchecking
              it clears the declaration rather than writing 0, so the harness
              goes back to refusing instead of reading a stray value. */}
          <label className="settings-check">
            <input
              type="checkbox"
              checked={toolCalling}
              onChange={(event) => setToolCalling(event.target.checked)}
            />
            <span>该接口支持工具调用（适配器不认识的模型需要勾上）</span>
          </label>

          {switchingToKeyless ? (
            <p className="thread-note">这个供应商还没有 key；只保存供应商的话，agent 会一直等到你填上它。</p>
          ) : null}

          {/* Said out loud because it is otherwise a surprise: the restart is how
              the settings reach the process that uses them. */}
          <p className="thread-note">保存会重启 harness，聊天窗会重置；已记录的会话仍在，点开即可继续。</p>
          <p className="thread-note">切换供应商不会删掉另一家的 key；要清掉请用「清除 key」。</p>

          <div className="settings-actions">
            <button type="button" className="settings-save" disabled={busy} onClick={() => void save(false)}>
              {busy ? "保存并重启…" : "保存并重启"}
            </button>
            {draft && view.envKeys.includes(draft.keyEnv) ? (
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

function pick(list: ProviderSummary[], id: string): ProviderSummary | undefined {
  return list.find((entry) => entry.id === id)
}
