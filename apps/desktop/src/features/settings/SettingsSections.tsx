import { useEffect, useState } from "react"
import type { ProviderSummary } from "@orrery/shared"
import { pickFolder } from "../../lib/settings"
import { useSettings } from "../../lib/useSettings"
import type { BootInfo } from "../../lib/boot"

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
 */
export function SettingsSections({ boot, open, onOpen }: { boot: BootInfo; open: SettingsSection | null; onOpen: (section: SettingsSection | null) => void }) {
  const settings = useSettings(boot)

  if (!settings.supported) {
    return (
      <section className="panel">
        <p className="note">浏览器开发模式下这些配置来自仓库的 .env，这里读不到也写不了。</p>
      </section>
    )
  }

  if (settings.loading || !settings.view || !settings.providers) {
    return (
      <section className="panel">
        <p className="empty">正在读取配置…</p>
      </section>
    )
  }

  const { view, providers } = settings
  const active = find(providers.providers, providers.active)

  return (
    <>
      {open === "workspace" ? (
        <WorkspaceSection
          current={view.workspace}
          busy={settings.busy}
          failure={settings.failure}
          onSave={async (workspace) => {
            const ok = await settings.save({ workspace })
            if (ok) onOpen(null)
          }}
          onCancel={() => onOpen(null)}
        />
      ) : (
        <section className="panel">
          <div className="panel-head">
            <span className="panel-title">工作区</span>
            <button type="button" className="btn btn-ghost" onClick={() => onOpen("workspace")}>
              更改
            </button>
          </div>
          <dl className="kv">
            <dt>当前目录</dt>
            <dd className="kv-path" title={view.workspace}>
              {view.workspace}
            </dd>
          </dl>
        </section>
      )}

      {open === "model" ? (
        <ModelSection
          providers={providers}
          active={active}
          envKeys={view.envKeys}
          busy={settings.busy}
          failure={settings.failure}
          onSave={async (patch) => {
            const ok = await settings.save(patch)
            if (ok) onOpen(null)
          }}
          onCancel={() => onOpen(null)}
        />
      ) : (
        <section className="panel">
          <div className="panel-head">
            <span className="panel-title">模型</span>
            <button type="button" className="btn btn-ghost" onClick={() => onOpen("model")}>
              更改
            </button>
          </div>
          <dl className="kv">
            <dt>供应商</dt>
            <dd className={active ? undefined : "is-warn"}>{active ? active.label : `${providers.active}（未注册）`}</dd>
            <dt>模型</dt>
            <dd>{providers.model}</dd>
            <dt>接口</dt>
            <dd>{providers.toolCallingDeclared ? "已声明支持工具调用" : "按适配器发布的能力"}</dd>
          </dl>
          {active && !view.envKeys.includes(active.keyEnv) ? (
            <p className="warn">这个供应商还没有 key，agent 不会回答。</p>
          ) : null}
        </section>
      )}
    </>
  )
}

function WorkspaceSection({
  current,
  busy,
  failure,
  onSave,
  onCancel,
}: {
  current: string
  busy: boolean
  failure: string | null
  onSave: (workspace: string) => Promise<void>
  onCancel: () => void
}) {
  const [path, setPath] = useState(current)

  async function choose() {
    const chosen = await pickFolder(current)
    if (chosen !== null) setPath(chosen)
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <span className="panel-title">工作区</span>
      </div>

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
        <button type="button" className="btn" onClick={onCancel}>
          取消
        </button>
      </div>

      {failure ? <p className="warn">{failure}</p> : null}
    </section>
  )
}

function ModelSection({
  providers,
  active,
  envKeys,
  busy,
  failure,
  onSave,
  onCancel,
}: {
  providers: { active: string; model: string; toolCallingDeclared: boolean; providers: ProviderSummary[] }
  active: ProviderSummary | undefined
  envKeys: string[]
  busy: boolean
  failure: string | null
  onSave: (patch: { envSet?: Record<string, string>; envClear?: string[] }) => Promise<void>
  onCancel: () => void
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
    <section className="panel">
      <div className="panel-head">
        <span className="panel-title">管理模型</span>
      </div>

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
              placeholder={keyStored ? "已保存，留空表示不修改" : "粘贴 key"}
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
                placeholder="留空表示不修改；网关常需指定"
                spellCheck={false}
              />
              <span className="field-env">{draft.baseUrlEnv}</span>
            </div>
          ) : null}
        </>
      ) : (
        <p className="warn">这个供应商名没有注册，key 无处可写；请改回列表里的一个。</p>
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
        <span>该接口支持工具调用（适配器不认识的模型需要勾上）</span>
      </label>

      <p className="note">保存会重启 harness，聊天窗会重置；已记录的会话仍在，点开即可继续。</p>

      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
          {busy ? "保存并重启…" : "保存并重启"}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          取消
        </button>
      </div>

      {failure ? <p className="warn">{failure}</p> : null}
    </section>
  )
}

function find(list: ProviderSummary[], id: string): ProviderSummary | undefined {
  return list.find((entry) => entry.id === id)
}
