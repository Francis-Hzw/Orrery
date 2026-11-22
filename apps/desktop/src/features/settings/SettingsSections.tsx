import { useState } from "react"
import { X } from "lucide-react"
import type { ProviderSummary } from "@orrery/shared"
import { pickFolder } from "../../lib/settings"
import type { SettingsState } from "../../lib/useSettings"

/** Which of the two editable sections is open. */
export type SettingsSection = "workspace" | "model"

/**
 * The two things the packaged app cannot guess: which folder the agent works
 * in, and who to ask. They are separate sections because they change for
 * different reasons - one per project, one per account - and a single form
 * mixing them means retyping a credential to move to another folder.
 *
 * The credential and the endpoint are write-only. Reading a stored key back
 * into an input puts it in the DOM, in the webview's memory and in the next
 * screenshot, so that someone can see again something they never needed to see
 * twice; an address can carry a key in its query string, which is the same
 * problem in a form nobody worries about.
 *
 * Split in two: `SettingsSummaries` stays in the rail and only ever reports,
 * `SettingsForm` opens in a popover and only ever changes. They take the same
 * `settings` object from their parent rather than each calling `useSettings`,
 * because two fetches of the same pair is how the summary and the form end up
 * disagreeing about which vendor is selected.
 */

/** The rail's read-only half: what is in effect right now. */
export function SettingsSummaries({ settings }: { settings: SettingsState }) {
  if (!settings.supported) {
    return (
      <section className="panel">
        <p className="note">开发模式：配置来自仓库 .env，只读。</p>
      </section>
    )
  }

  if (settings.loading || !settings.view || !settings.providers) {
    return (
      <section className="panel">
        <p className="empty">正在读取…</p>
      </section>
    )
  }

  const { view, providers } = settings
  const active = find(providers.providers, providers.active)

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <span className="panel-title">工作区</span>
        </div>
        <dl className="kv">
          <dt>目录</dt>
          <dd className="kv-path" title={view.workspace}>
            {view.workspace}
          </dd>
        </dl>
      </section>

      <section className="panel">
        <div className="panel-head">
          <span className="panel-title">设置</span>
        </div>
        <dl className="kv">
          <dt>供应商</dt>
          <dd className={active ? undefined : "is-warn"}>{active ? active.label : `${providers.active}（未注册）`}</dd>
          <dt>模型</dt>
          <dd>{providers.model}</dd>
          <dt>工具调用</dt>
          <dd>{providers.toolCallingDeclared ? "已声明" : "未声明"}</dd>
        </dl>
        {active && !view.envKeys.includes(active.keyEnv) ? (
          <p className="warn">该供应商还没有 key。</p>
        ) : null}
      </section>
    </>
  )
}

/** The editable half, mounted inside a `Popover` by whoever opened it. */
export function SettingsForm({
  settings,
  section,
  onClose,
}: {
  settings: SettingsState
  section: SettingsSection
  onClose: () => void
}) {
  const { view, providers } = settings

  if (view === null || providers === null) {
    return (
      <div className="popover-body">
        <p className="empty">正在读取…</p>
      </div>
    )
  }

  return section === "workspace" ? (
    <WorkspaceForm
      current={view.workspace}
      busy={settings.busy}
      failure={settings.failure}
      onSave={async (workspace) => {
        if (await settings.save({ workspace })) onClose()
      }}
      onClose={onClose}
    />
  ) : (
    <ModelForm
      providers={providers}
      active={find(providers.providers, providers.active)}
      envKeys={view.envKeys}
      busy={settings.busy}
      failure={settings.failure}
      onSave={async (patch) => {
        if (await settings.save(patch)) onClose()
      }}
      onClose={onClose}
    />
  )
}

/**
 * Both forms open with the current values in the fields and keep the draft to
 * themselves: closing without saving is the point of 取消, and a draft that
 * leaked into the store would make "cancelled" mean "applied".
 */
function WorkspaceForm({
  current,
  busy,
  failure,
  onSave,
  onClose,
}: {
  current: string
  busy: boolean
  failure: string | null
  onSave: (workspace: string) => Promise<void>
  onClose: () => void
}) {
  const [path, setPath] = useState(current)

  async function choose() {
    const chosen = await pickFolder(current)
    if (chosen !== null) setPath(chosen)
  }

  return (
    <>
      <PopoverHead title="新建工作区" onClose={onClose} />

      <div className="popover-body">
        <div className="field">
          <label className="field-label" htmlFor="workspace-path">
            项目文件夹
          </label>
          <input
            id="workspace-path"
            className="field-input"
            type="text"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            spellCheck={false}
          />
        </div>

        <div className="actions">
          <button type="button" className="btn btn-ghost" onClick={() => void choose()}>
            选择文件夹
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || path.trim() === current}
            onClick={() => void onSave(path.trim())}
          >
            {busy ? "保存中…" : "保存并重启"}
          </button>
          {/* 取消 stays as a labelled button even though × and Escape do the
              same thing: the draft is component state, so leaving is what
              discards it, and that should be written on a button. */}
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
        </div>

        {failure ? <p className="warn">{failure}</p> : null}
      </div>
    </>
  )
}

function ModelForm({
  providers,
  active,
  envKeys,
  busy,
  failure,
  onSave,
  onClose,
}: {
  providers: { active: string; model: string; toolCallingDeclared: boolean; providers: ProviderSummary[] }
  active: ProviderSummary | undefined
  envKeys: string[]
  busy: boolean
  failure: string | null
  onSave: (patch: { envSet?: Record<string, string>; envClear?: string[] }) => Promise<void>
  onClose: () => void
}) {
  const [provider, setProvider] = useState(providers.active)
  const [apiKey, setApiKey] = useState("")
  const [baseUrl, setBaseUrl] = useState("")
  const [model, setModel] = useState(providers.model)
  const [toolCalling, setToolCalling] = useState(providers.toolCallingDeclared)

  const draft = find(providers.providers, provider)
  const keyStored = draft ? envKeys.includes(draft.keyEnv) : false

  async function submit() {
    const envSet: Record<string, string> = {}
    const envClear: string[] = []

    if (provider !== providers.active) envSet.ORRERY_PROVIDER = provider
    if (apiKey.length > 0 && draft) envSet[draft.keyEnv] = apiKey
    // Compared against the *selected* vendor's default, not against whatever is
    // in effect now. Comparing against the current value silently dropped a
    // model id that happened to equal the previous vendor's default: the field
    // looked set and the gateway came back on its own default instead.
    if (model.trim().length > 0 && model.trim() !== (draft?.defaultModel ?? "")) envSet.ORRERY_MODEL = model.trim()
    if (baseUrl.trim().length > 0 && draft?.baseUrlEnv) envSet[draft.baseUrlEnv] = baseUrl.trim()
    if (toolCalling) envSet.ORRERY_MODEL_TOOL_CALLING = "1"
    else if (providers.toolCallingDeclared) envClear.push("ORRERY_MODEL_TOOL_CALLING")

    await onSave({
      ...(Object.keys(envSet).length > 0 ? { envSet } : {}),
      ...(envClear.length > 0 ? { envClear } : {}),
    })
  }

  return (
    <>
      <PopoverHead title="设置" onClose={onClose} />

      <div className="popover-body">
        <div className="field">
          <label className="field-label" htmlFor="provider">
            供应商
          </label>
          <select
            id="provider"
            className="field-input"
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
        </div>

        {draft ? (
          <>
            <div className="field">
              <label className="field-label" htmlFor="api-key">
                {`${draft.label} API key`}
              </label>
              <input
                id="api-key"
                className="field-input"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={keyStored ? "留空不修改" : "粘贴 key"}
                spellCheck={false}
                autoComplete="off"
              />
              <span className="field-env">{draft.keyEnv}</span>
            </div>

            {draft.baseUrlEnv ? (
              <div className="field">
                <label className="field-label" htmlFor="base-url">
                  接口地址（可选）
                </label>
                <input
                  id="base-url"
                  className="field-input"
                  type="text"
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder="留空不修改"
                  spellCheck={false}
                />
                <span className="field-env">{draft.baseUrlEnv}</span>
              </div>
            ) : null}
          </>
        ) : (
          <p className="warn">该供应商未注册，无法写 key。</p>
        )}

        <div className="field">
          <label className="field-label" htmlFor="model-id">
            模型 id
          </label>
          <input
            id="model-id"
            className="field-input"
            type="text"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            placeholder={draft ? `默认 ${draft.defaultModel}` : "模型 id"}
            spellCheck={false}
          />
          <span className="field-env">ORRERY_MODEL</span>
        </div>

        <label className="check">
          <input type="checkbox" checked={toolCalling} onChange={(event) => setToolCalling(event.target.checked)} />
          <span>该接口支持工具调用</span>
        </label>

        <p className="note">保存会重启 harness。</p>

        <div className="actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
            {busy ? "保存并重启…" : "保存并重启"}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
        </div>

        {failure ? <p className="warn">{failure}</p> : null}
      </div>
    </>
  )
}

/**
 * The popover's own title row. Closing has two ways in - this button and
 * Escape or any click outside - because a floating panel that can only be
 * closed by finding its one small × is a panel the user learns to distrust.
 */
function PopoverHead({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className="popover-head">
      <span className="popover-title">{title}</span>
      <button type="button" className="popover-close" aria-label={`关闭${title}`} onClick={onClose}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

function find(list: ProviderSummary[], id: string): ProviderSummary | undefined {
  return list.find((entry) => entry.id === id)
}
