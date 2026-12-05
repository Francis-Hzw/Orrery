import { useEffect, useState } from "react"
import { X } from "lucide-react"
import type { ProviderProtocol, ProviderSummary } from "@orrery/shared"
import { pickFolder } from "../../lib/settings"
import type { SettingsState } from "../../lib/useSettings"
import { WorkspacePicker } from "./WorkspacePicker"

/** Which of the two editable sections is open. */
export type SettingsSection = "workspace" | "model" | "team" | "search" | "runtime" | "data"

/**
 * What each wire dialect is called in the form, naming the request path it
 * implies. The paths are the point: an operator choosing between the two is
 * deciding what to paste into the address field, and `/v1/messages` is appended
 * by the client rather than typed by them.
 */
const PROTOCOL_LABELS: Record<string, string> = {
  openai: "OpenAI 兼容（/chat/completions）",
  anthropic: "Anthropic 兼容（/v1/messages）",
}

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
 * `SettingsForm` opens in a modal window and only ever changes. They take the same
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
          <dd>{providers.model === "" ? "未填" : providers.model}</dd>
          {providers.protocol !== null ? (
            <>
              <dt>协议</dt>
              <dd className={isKnownProtocol(active, providers.protocol) ? undefined : "is-warn"}>
                {providers.protocol}
                {isKnownProtocol(active, providers.protocol) ? "" : "（不认识）"}
              </dd>
            </>
          ) : null}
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

/** The editable half, mounted inside a `Dialog` by whoever opened it. */
export function SettingsForm({
  settings,
  section,
  onClose,
}: {
  settings: SettingsState
  /** The team editor lives in its own component and needs the boot info. */
  section: Exclude<SettingsSection, "team" | "search" | "runtime" | "data">
  onClose: () => void
}) {
  const { view, providers } = settings

  if (view === null || providers === null) {
    return (
      <div className="dialog-body">
        <p className="empty">正在读取…</p>
      </div>
    )
  }

  return section === "workspace" ? (
    <WorkspaceForm
      settings={settings}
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
  settings,
  current,
  busy,
  failure,
  onSave,
  onClose,
}: {
  settings: SettingsState
  current: string
  busy: boolean
  failure: string | null
  onSave: (workspace: string) => Promise<void>
  onClose: () => void
}) {
  const [path, setPath] = useState(current)
  useEffect(() => setPath(current), [current])

  async function choose() {
    const chosen = await pickFolder(current)
    if (chosen !== null) setPath(chosen)
  }

  return (
    <>
      <DialogHead title="选择工作区" onClose={onClose} />

      <div className="dialog-body">
        <WorkspacePicker settings={settings} />
        <p className="note">切换立即生效，并打开新任务。历史会话仍在原工作区执行。</p>
        <div className="workspace-saved-list" aria-label="已保存的工作区">
          {settings.view?.workspaces.map(workspace => <div className="workspace-saved-row" key={workspace}>
            <span title={workspace}>{workspace}{settings.view?.unavailableWorkspaces?.includes(workspace) ? "（失效）" : ""}</span>
            <button type="button" className="btn" disabled={busy || workspace === current} title={workspace === current ? "请先切换到其他工作区" : "仅从列表移除，保留文件和历史会话"} onClick={() => void settings.removeWorkspace(workspace)}>从列表移除</button>
          </div>)}
        </div>
        <p className="note">移除仅清理列表；文件与历史会话保留。当前工作区需先切换后移除。</p>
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
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void choose()}>
            选择文件夹
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !path.trim() || (path.trim() === current && !settings.workspaceBlocked && !settings.workspaceUnavailable)}
            onClick={() => void onSave(path.trim())}
          >
            {busy ? "切换中…" : "添加并切换"}
          </button>
          {/* 取消 stays as a labelled button even though × and Escape do the
              same thing: the draft is component state, so leaving is what
              discards it, and that should be written on a button. */}
          <button type="button" className="btn" data-dialog-close onClick={onClose}>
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
  providers: {
    active: string
    model: string
    toolCallingDeclared: boolean
    protocol: string | null
    providers: ProviderSummary[]
  }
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
  // Seeded from what is in effect when the selected vendor has a switch, and
  // from that vendor's first listed dialect otherwise - so opening the form on a
  // registered vendor and saving it without touching anything cannot write a
  // protocol variable that vendor never reads.
  const [protocol, setProtocol] = useState(
    active?.protocolEnv ? (providers.protocol ?? active.protocols[0] ?? "") : (active?.protocols[0] ?? ""),
  )

  const draft = find(providers.providers, provider)
  const keyStored = draft ? envKeys.includes(draft.keyEnv) : false
  const endpointStored = draft?.baseUrlEnv ? envKeys.includes(draft.baseUrlEnv) : true
  /*
   * The dialect being edited, derived rather than trusted from the state.
   *
   * Two failures to avoid. Switching the vendor dropdown can leave the draft
   * naming a dialect the newly selected vendor does not accept, and a `<select>`
   * whose value matches no option renders empty - which reads as the app having
   * forgotten what was set; so fall back to that vendor's own first dialect,
   * which is what selecting it already means at the harness. But a *reported*
   * value that names nothing keeps its place as its own option instead of being
   * quietly replaced: an operator who typed `gruick` should see `gruick`, the
   * way an unregistered provider name is shown rather than hidden behind
   * whichever vendor happens to be installed.
   */
  const listed = draft?.protocols ?? []
  const declaredUnknown =
    provider === providers.active && providers.protocol !== null && !listed.includes(providers.protocol as ProviderProtocol)
  const protocolValue: string = declaredUnknown
    ? (providers.protocol as string)
    : listed.length > 0
      ? (listed.find((entry) => entry === protocol) ?? listed[0] ?? "")
      : ""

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
    // Same rule one field down: the dialect being *edited* decides what
    // "unchanged" means. For the vendor in effect that is the running value; for
    // any other it is that vendor's own first listed dialect, which is what
    // selecting it would already give you.
    if (draft?.protocolEnv && protocolValue !== (provider === providers.active ? providers.protocol : draft.protocols[0])) {
      envSet[draft.protocolEnv] = protocolValue
    }
    if (toolCalling) envSet.ORRERY_MODEL_TOOL_CALLING = "1"
    else if (providers.toolCallingDeclared) envClear.push("ORRERY_MODEL_TOOL_CALLING")

    await onSave({
      ...(Object.keys(envSet).length > 0 ? { envSet } : {}),
      ...(envClear.length > 0 ? { envClear } : {}),
    })
  }

  return (
    <>
      <DialogHead title="设置" onClose={onClose} />

      <div className="dialog-body">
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
                {entry.label}
                {entry.defaultModel.length > 0 ? `（默认 ${entry.defaultModel}）` : "（模型 id 需自行填写）"}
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

            {draft.protocolEnv && draft.protocols.length > 0 ? (
              <div className="field">
                <label className="field-label" htmlFor="protocol">
                  协议
                </label>
                <select
                  id="protocol"
                  className="field-input"
                  value={protocolValue}
                  onChange={(event) => setProtocol(event.target.value)}
                >
                  {draft.protocols.map((entry) => (
                    <option key={entry} value={entry}>
                      {PROTOCOL_LABELS[entry] ?? entry}
                    </option>
                  ))}
                  {declaredUnknown ? (
                    <option value={providers.protocol as string}>{`${providers.protocol}（不认识）`}</option>
                  ) : null}
                </select>
                <span className="field-env">{draft.protocolEnv}</span>
                {protocolValue === "anthropic" ? (
                  <p className="note">
                    Anthropic 协议下接口地址写到服务的 Anthropic 前缀那一层，结尾不要带 <code>/v1</code>：客户端会自己补
                    <code>/v1/messages</code>，带上了就是实测过的 404。
                  </p>
                ) : null}
              </div>
            ) : null}

            {draft.baseUrlEnv ? (
              <div className="field">
                <label className="field-label" htmlFor="base-url">
                  {draft.endpointRequired ? "接口地址（必填）" : "接口地址（可选）"}
                </label>
                <input
                  id="base-url"
                  className="field-input"
                  type="text"
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder={draft.endpointRequired ? "https://api.example.com/…" : "留空不修改"}
                  spellCheck={false}
                />
                <span className="field-env">{draft.baseUrlEnv}</span>
                {draft.endpointRequired && !endpointStored ? (
                  <p className="warn">这个地址还没有配置过。留空保存的话 harness 不会猜一个默认地址，它会拒绝启动并说明缺哪一项。</p>
                ) : null}
              </div>
            ) : null}
          </>
        ) : (
          <p className="warn">该供应商未注册，无法写 key。</p>
        )}

        <div className="field">
          <label className="field-label" htmlFor="model-id">
            {draft?.endpointRequired ? "模型 id（必填）" : "模型 id"}
          </label>
          <input
            id="model-id"
            className="field-input"
            type="text"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            placeholder={
              draft && draft.defaultModel.length > 0
                ? `默认 ${draft.defaultModel}`
                : draft?.endpointRequired
                  ? "这个 endpoint 上的模型 id"
                  : "模型 id"
            }
            spellCheck={false}
          />
          <span className="field-env">ORRERY_MODEL</span>
          {draft?.endpointRequired && model.trim().length === 0 ? (
            <p className="warn">这个供应商没有兜底的默认模型，空着保存 harness 会拒绝启动并说明原因。</p>
          ) : null}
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
          <button type="button" className="btn" data-dialog-close onClick={onClose}>
            取消
          </button>
        </div>

        {failure ? <p className="warn">{failure}</p> : null}
      </div>
    </>
  )
}

/**
 * The dialog's own title row. Closing has two ways in - this button and
 * Escape or a click on the dimmed area - because a modal that can only be
 * closed by finding its one small × is a modal the user learns to distrust.
 */
function DialogHead({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className="dialog-head">
      <span className="dialog-title">{title}</span>
      <button type="button" className="dialog-close" aria-label={`关闭${title}`} data-dialog-close onClick={onClose}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

function find(list: ProviderSummary[], id: string): ProviderSummary | undefined {
  return list.find((entry) => entry.id === id)
}

/** Whether the reported dialect is one the selected vendor actually accepts. */
function isKnownProtocol(provider: ProviderSummary | undefined, protocol: string | null): boolean {
  return provider !== undefined && protocol !== null && provider.protocols.includes(protocol as ProviderProtocol)
}
