import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { ExtensionList, McpServerConfig, McpToolInfo } from '@orrery/shared'
import { api } from '../../lib/api'
import { inTauri, type BootInfo } from '../../lib/boot'
import { pickFolder } from '../../lib/settings'
import { t, useLocale } from '../../lib/i18n'
import { PLUGINS_CHANGED } from '../../lib/plugins'

export function ExtensionsSettings({ boot, workspace }: { boot: BootInfo; workspace?: string }) {
  useLocale()
  const [list, setList] = useState<ExtensionList | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [path, setPath] = useState('')
  const [adding, setAdding] = useState(false)
  const [tested, setTested] = useState<{ id: string; tools: McpToolInfo[] } | null>(null)
  const [remove, setRemove] = useState<{ type: 'remove-skill' | 'remove-mcp'; id: string; name: string } | null>(null)
  const request = useRef<AbortController | null>(null)
  const mounted = useRef(true)

  async function refresh(signal?: AbortSignal) {
    const result = await api<ExtensionList>(boot, '/extensions', undefined, signal)
    if (!signal?.aborted && mounted.current) setList(result)
  }

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    request.current = controller
    setBusy(true); setList(null); setFailure(''); setTested(null); setRemove(null)
    void refresh(controller.signal).catch(() => {
      if (!controller.signal.aborted) setFailure(t('无法读取扩展列表，请重试。'))
    }).finally(() => {
      if (!controller.signal.aborted) { request.current = null; setBusy(false) }
    })
    return () => { mounted.current = false; request.current?.abort(); request.current = null }
  }, [boot.url, boot.token, workspace])

  useEffect(() => {
    const controller = new AbortController()
    const changed = () => { void refresh(controller.signal).catch(() => {}) }
    window.addEventListener(PLUGINS_CHANGED, changed)
    return () => { controller.abort(); window.removeEventListener(PLUGINS_CHANGED, changed) }
  }, [boot.url, boot.token, workspace])

  async function run(action?: unknown, testId?: string): Promise<boolean> {
    if (request.current) return false
    const controller = new AbortController()
    request.current = controller
    setBusy(true); setFailure('')
    const timeout = window.setTimeout(() => controller.abort(), 30_000)
    try {
      if (testId) {
        const result = await api<{ tools: McpToolInfo[] }>(boot, '/extensions/mcp/' + encodeURIComponent(testId) + '/test', {}, controller.signal)
        if (mounted.current) setTested({ id: testId, tools: result.tools })
        await refresh(controller.signal)
      } else if (action) {
        const result = await api<ExtensionList>(boot, '/extensions', action, controller.signal)
        if (mounted.current && !controller.signal.aborted) { setList(result); setTested(null); setRemove(null) }
      } else await refresh(controller.signal)
      return true
    } catch {
      if (mounted.current) {
        setFailure(testId ? t('连接失败或超时。请检查命令、地址和环境变量，并先停止运行中的任务。') : t('操作失败。请检查配置、目录权限，并先停止运行中的任务。'))
        if (testId) { setTested(null); void refresh().catch(() => {}) }
      }
      return false
    } finally {
      window.clearTimeout(timeout)
      if (request.current === controller) { request.current = null; if (mounted.current) setBusy(false) }
    }
  }

  const disabled = busy || !list?.configAvailable
  return <div className="dialog-body extensions-settings" aria-busy={busy}>
    <div className="panel-head"><h3>{t('扩展')}</h3><button className="btn" type="button" disabled={busy} onClick={() => void run()}>{t('刷新')}</button></div>
    {failure ? <p className="warn" role="alert">{failure}</p> : null}
    {list && !list.configAvailable ? <p className="warn" role="alert">{t('扩展配置无法读取。请修复应用数据目录中的 extensions.json 后重启。')}</p> : null}
    {!list && busy ? <p className="empty">{t('正在读取…')}</p> : null}
    <section aria-labelledby="skills-heading">
      <h3 id="skills-heading">Skills <span className="note">{list?.skills.length ?? 0}</span></h3>
      {list?.skills.length === 0 ? <p className="empty">{t('尚未添加 Skill')}</p> : null}
      <ul className="extension-list">
        {list?.skills.map(skill => <li key={skill.id} className="extension-row">
          <div className="extension-info"><strong>{skill.name}</strong> <span className="note">{skill.pluginId ? t('插件：{0}', skill.pluginId) : skill.source === 'workspace' ? t('工作区') : t('已添加')}</span>
            {skill.description ? <p>{skill.description}</p> : null}
            <p className="note extension-path">{skill.path}</p>
            {!skill.available ? <p className="warn">{t('SKILL.md 缺失或格式无效')}</p> : null}
          </div>
          <div className="extension-actions">
            <label className="check"><input type="checkbox" checked={skill.enabled} disabled={disabled || Boolean(skill.pluginId)} onChange={event => void run({ type: 'toggle-skill', id: skill.id, enabled: event.target.checked })} /><span>{t('启用')}<span className="sr-only"> {skill.name}</span></span></label>
            {skill.source === 'installed' ? <button className="btn" type="button" disabled={disabled} onClick={() => setRemove({ type: 'remove-skill', id: skill.id, name: skill.name })}>{t('移除')}<span className="sr-only"> {skill.name}</span></button> : null}
          </div>
        </li>)}
      </ul>
      <form onSubmit={event => { event.preventDefault(); void run({ type: 'add-skill', path: path.trim() }).then(ok => { if (ok) setPath('') }) }}>
        <label className="field-label" htmlFor="skill-path">{t('Skill 文件夹')}</label>
        <div className="extension-add"><input id="skill-path" className="field-input" value={path} onChange={event => setPath(event.target.value)} required spellCheck={false} disabled={disabled} />
          {inTauri() ? <button className="btn" type="button" disabled={disabled} onClick={() => void pickFolder().then(value => { if (value && mounted.current) setPath(value) }).catch(() => setFailure(t('无法打开文件夹选择器。')))}>{t('浏览')}</button> : null}
          <button className="btn" disabled={disabled || !path.trim()}>{t('添加')}</button>
        </div>
        <p className="note">{t('选择包含 SKILL.md 的目录；工作区 .agents/skills 中的技能自动发现。')}</p>
      </form>
    </section>
    <section aria-labelledby="mcp-heading">
      <div className="panel-head"><h3 id="mcp-heading">MCP <span className="note">{list?.mcpServers.length ?? 0}</span></h3><button className="btn" type="button" disabled={disabled} onClick={() => setAdding(!adding)}>{adding ? t('取消') : t('添加 MCP')}</button></div>
      {list?.mcpServers.length === 0 ? <p className="empty">{t('尚未添加 MCP 服务')}</p> : null}
      <ul className="extension-list">
        {list?.mcpServers.map(server => <li className="extension-row" key={server.id}>
          <div className="extension-info"><strong>{server.name}</strong><p className="note">{server.transport === 'stdio' ? 'stdio' : 'Streamable HTTP'} · {server.status === 'connected' ? t('已连接 · {0} 个工具', server.toolCount) : server.status === 'error' ? t('连接失败') : t('未连接')}</p>
            {server.pluginId ? <p className="note">{t('插件：{0}', server.pluginId)}</p> : null}
            {tested?.id === server.id ? <details open><summary>{t('可用工具（{0}）', tested.tools.length)}</summary><ul>{tested.tools.map(tool => <li key={tool.name}><code>{tool.name}</code>{tool.description ? <p>{tool.description}</p> : null}</li>)}</ul></details> : null}
          </div>
          <div className="extension-actions">
            <label className="check"><input type="checkbox" checked={server.enabled} disabled={disabled || Boolean(server.pluginId)} onChange={event => void run({ type: 'toggle-mcp', id: server.id, enabled: event.target.checked })} /><span>{t('启用')}<span className="sr-only"> {server.name}</span></span></label>
            <button type="button" className="btn" disabled={disabled || !server.enabled} onClick={() => void run(undefined, server.id)}>{t('测试连接')}<span className="sr-only"> {server.name}</span></button>
            {!server.pluginId ? <button type="button" className="btn" disabled={disabled} onClick={() => setRemove({ type: 'remove-mcp', id: server.id, name: server.name })}>{t('移除')}<span className="sr-only"> {server.name}</span></button> : null}
          </div>
        </li>)}
      </ul>
      {adding ? <McpForm disabled={disabled} onSave={async server => { if (await run({ type: 'save-mcp', server })) setAdding(false) }} /> : null}
    </section>
    {remove ? <div className="extension-confirm" role="group" aria-label={t('确认移除')}><p>{t('移除 {0}？仅取消登记，保留本地文件。', remove.name)}</p><div className="actions"><button className="btn" type="button" disabled={disabled} onClick={() => void run({ type: remove.type, id: remove.id })}>{t('确认移除')}</button><button className="btn" type="button" disabled={busy} onClick={() => setRemove(null)}>{t('取消')}</button></div></div> : null}
  </div>
}

function McpForm({ disabled, onSave }: { disabled: boolean; onSave: (server: McpServerConfig) => Promise<void> }) {
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio')
  const [failure, setFailure] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setFailure('')
    const values = new FormData(event.currentTarget)
    const text = (key: string) => String(values.get(key) ?? '')
    let refs: Record<string, string>
    try {
      const value: unknown = JSON.parse(text('refs').trim() || '{}')
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(entry => typeof entry !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry))) throw new Error()
      refs = value as Record<string, string>
    } catch { setFailure(t('环境变量引用须为 JSON 对象，值为已有环境变量名。')); return }
    await onSave({ id: crypto.randomUUID(), name: text('name').trim(), enabled: true, transport,
      ...(transport === 'stdio' ? { command: text('command').trim(), args: text('args').split(/\r?\n/).filter(value => value.length > 0), envRefs: refs } : { url: text('url').trim(), headerRefs: refs }) })
  }
  return <form className="extension-form" onSubmit={event => void submit(event)}>
    <fieldset disabled={disabled}>
      <legend>{t('添加 MCP')}</legend>
      <label className="field">{t('名称')}<input className="field-input" name="name" required maxLength={80} /></label>
      <label className="field">{t('传输方式')}<select className="field-input" value={transport} onChange={event => setTransport(event.target.value as 'stdio' | 'http')}><option value="stdio">stdio</option><option value="http">Streamable HTTP</option></select></label>
      {transport === 'stdio' ? <>
        <label className="field">{t('可执行程序')}<input name="command" className="field-input" required spellCheck={false} placeholder="node / npx / uvx" /></label>
        <label className="field">{t('参数（每行一个，不加引号）')}<textarea name="args" className="field-input" rows={3} spellCheck={false} /></label>
      </> : <label className="field">{t('服务地址')}<input name="url" type="url" className="field-input" required placeholder="https://example.com/mcp" spellCheck={false} /><span className="note">{t('使用 HTTPS；本机可用 HTTP。地址不能包含凭据、查询参数或片段。')}</span></label>}
      <details><summary>{t('环境变量引用')}</summary><label className="field">{transport === 'stdio' ? t('子进程变量 → 已有环境变量名（JSON）') : t('请求头 → 已有环境变量名（JSON）')}<textarea key={transport} className="field-input" name="refs" rows={3} spellCheck={false} defaultValue="{}" /></label><p className="note">{t('仅填写变量名，不填写密钥。例如 {"API_KEY":"MY_MCP_KEY"}。')}</p></details>
      <p className="note">{t('测试连接会启动本地程序或访问服务；模型调用仍需审批。')}</p>
      <button className="btn btn-primary" type="submit">{t('保存')}</button>
      {failure ? <p className="warn" role="alert">{failure}</p> : null}
    </fieldset>
  </form>
}
