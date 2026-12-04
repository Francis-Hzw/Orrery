import { useEffect, useState } from "react"
import { SEARCH_PROVIDERS, validSearchEndpoint, type SearchProvider, type SearchSettingsStatus } from "@orrery/shared"
import { fetchSearchSettings } from "../../lib/settings"
import type { BootInfo } from "../../lib/boot"
import type { SettingsState } from "../../lib/useSettings"

export function SearchSettings({ boot, settings, onClose }: { boot: BootInfo; settings: SettingsState; onClose: () => void }) {
  const [status, setStatus] = useState<SearchSettingsStatus | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setFailure(null)
    void fetchSearchSettings(boot, controller.signal).then((loaded) => { if (!controller.signal.aborted) setStatus(loaded) }, () => {
      if (!controller.signal.aborted) setFailure("无法读取搜索配置，请重试。")
    })
    return () => controller.abort()
  }, [boot, tick])
  if (failure) return <div className="dialog-body"><p className="warn" role="alert">{failure}</p><button className="btn" type="button" onClick={() => setTick(tick + 1)}>重新读取</button></div>
  if (!status || !settings.view) return <div className="dialog-body"><p className="empty">正在读取…</p></div>
  return <SearchForm status={status} settings={settings} onClose={onClose} />
}

function SearchForm({ status, settings, onClose }: { status: SearchSettingsStatus; settings: SettingsState; onClose: () => void }) {
  const [enabled, setEnabled] = useState(status.enabled)
  const [provider, setProvider] = useState<SearchProvider>(status.provider ?? "tavily")
  const [apiKey, setApiKey] = useState("")
  const [endpoint, setEndpoint] = useState("")
  const [clearKey, setClearKey] = useState(false)
  const [resetEndpoint, setResetEndpoint] = useState(false)
  const profile = SEARCH_PROVIDERS.find((entry) => entry.id === provider)!
  const storedKey = settings.view?.envKeys.includes(profile.keyEnv) ?? false
  const storedEndpoint = settings.view?.envKeys.includes(profile.endpointEnv) ?? false
  const hasKey = apiKey.trim().length > 0 || (storedKey && !clearKey)
  const invalidEndpoint = endpoint.trim().length > 0 && !validSearchEndpoint(endpoint.trim())
  const invalidKey = /[\r\n]/.test(apiKey)
  const invalid = invalidEndpoint || invalidKey || (enabled && !hasKey)

  async function submit() {
    if (invalid || settings.busy) return
    const envSet: Record<string, string> = { ORRERY_SEARCH_ENABLED: enabled ? "1" : "0", ORRERY_SEARCH_PROVIDER: provider }
    const envClear: string[] = []
    if (clearKey) envClear.push(profile.keyEnv)
    else if (apiKey.trim()) envSet[profile.keyEnv] = apiKey.trim()
    if (resetEndpoint) envClear.push(profile.endpointEnv)
    else if (endpoint.trim()) envSet[profile.endpointEnv] = endpoint.trim()
    if (await settings.save({ envSet, envClear })) onClose()
  }

  return <form onSubmit={(event) => { event.preventDefault(); void submit() }} className="dialog-body">
    <p className="note">为智能体提供网页搜索与来源摘要。请自行申请搜索服务的 API Key，费用与额度由该服务管理。
      当前状态：{!status.enabled ? "未启用" : status.configured ? "已启用" : "配置未完成"}。</p>
    {status.enabled && status.error ? <p className="warn" role="status">{status.error}</p> : null}
    <fieldset disabled={settings.busy} className="search-settings-fields" aria-label="搜索服务配置">
      <label className="check"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /><span>启用联网搜索</span></label>
      <div className="field">
        <label className="field-label" htmlFor="search-provider">搜索服务</label>
        <select id="search-provider" className="field-input" value={provider} onChange={(event) => {
          setProvider(event.target.value as SearchProvider); setApiKey(""); setEndpoint(""); setClearKey(false); setResetEndpoint(false)
        }}>{SEARCH_PROVIDERS.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</select>
      </div>
      <div className="field">
        <label className="field-label" htmlFor="search-api-key">{profile.label} API Key</label>
        <input id="search-api-key" className="field-input" type="password" value={apiKey} disabled={clearKey} autoComplete="off" spellCheck={false}
          placeholder={storedKey ? "已保存，留空不修改" : "粘贴 API Key"} onChange={(event) => setApiKey(event.target.value)} />
        {storedKey ? <label className="check"><input type="checkbox" checked={clearKey} onChange={(event) => { setClearKey(event.target.checked); setApiKey("") }} /><span>清除该服务已保存的 API Key</span></label> : null}
        {enabled && !hasKey ? <p className="warn" role="alert">启用前请填写 API Key；清除 Key 时请先关闭联网搜索。</p> : null}
        {invalidKey ? <p className="warn" role="alert">API Key 不能包含换行。</p> : null}
      </div>
      <div className="field">
        <label className="field-label" htmlFor="search-endpoint">自定义接口地址（可选，完整搜索 URL）</label>
        <input id="search-endpoint" className="field-input" type="text" value={endpoint} disabled={resetEndpoint} spellCheck={false}
          autoComplete="off" placeholder={storedEndpoint ? "已保存自定义地址，留空不修改" : profile.defaultEndpoint} onChange={(event) => setEndpoint(event.target.value)} />
        <p className="note">默认接口：{profile.defaultEndpoint}。代理须使用相同服务协议；只支持 HTTPS，本机代理可用 HTTP。地址不能带凭据、查询参数或片段。</p>
        {storedEndpoint ? <label className="check"><input type="checkbox" checked={resetEndpoint} onChange={(event) => { setResetEndpoint(event.target.checked); setEndpoint("") }} /><span>恢复默认接口地址</span></label> : null}
        {invalidEndpoint ? <p className="warn" role="alert">接口地址格式无效，请检查上面的地址要求。</p> : null}
      </div>
    </fieldset>
    <p className="note">每次搜索按联网权限审批后执行，查询会发送至所选服务。API Key 仅写入本机设置文件，不回显；由当前 Windows 账户的 DPAPI 加密保存。保存后应用会重启服务。</p>
    <div className="actions">
      <button type="submit" className="btn btn-primary" disabled={settings.busy || invalid}>{settings.busy ? "保存并重启…" : "保存并重启"}</button>
      <button type="button" className="btn" data-dialog-close onClick={onClose}>取消</button>
    </div>
    {settings.failure ? <p className="warn" role="alert">{settings.failure}</p> : null}
  </form>
}
