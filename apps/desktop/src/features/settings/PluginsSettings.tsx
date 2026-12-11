import { useEffect, useRef, useState } from 'react'
import type { ExtensionList, PluginPreview } from '@orrery/shared'
import { api } from '../../lib/api'
import { inTauri, type BootInfo } from '../../lib/boot'
import { pickFolder } from '../../lib/settings'
import { t, useLocale } from '../../lib/i18n'
import { PLUGINS_CHANGED, pluginsChanged } from '../../lib/plugins'
import { usePlugins } from '../plugins/PluginProvider'

const permissionLabels = {
  'ui.theme': '界面主题', 'ui.panel': '独立面板', 'chat.compose': '任务草稿',
  'agent.skills': '智能体技能', 'mcp.stdio': '运行本地程序', 'mcp.http': '访问 MCP 服务',
} as const

export function PluginsSettings({ boot, workspace }: { boot: BootInfo; workspace?: string }) {
  useLocale()
  const { catalog } = usePlugins()
  const [list, setList] = useState<ExtensionList | null>(null)
  const [path, setPath] = useState('')
  const [preview, setPreview] = useState<(PluginPreview & { path: string }) | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [remove, setRemove] = useState<string | null>(null)
  const current = useRef<AbortController | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    const refresh = () => {
      void api<ExtensionList>(boot, '/extensions', undefined, controller.signal)
        .then(value => { if (!controller.signal.aborted) setList(value) })
        .catch(() => { if (!controller.signal.aborted) setFailure(t('无法读取扩展列表，请重试。')) })
    }
    setList(null); setPreview(null); setFailure(''); setBusy(false); refresh()
    window.addEventListener(PLUGINS_CHANGED, refresh)
    return () => { mounted.current = false; controller.abort(); current.current?.abort(); current.current = null; window.removeEventListener(PLUGINS_CHANGED, refresh) }
  }, [boot.url, boot.token, workspace])

  async function perform(action?: unknown) {
    if (current.current) return
    const controller = new AbortController(); current.current = controller
    setBusy(true); setFailure('')
    const timeout = window.setTimeout(() => controller.abort(), 30_000)
    try {
      if (action) {
        const result = await api<ExtensionList>(boot, '/extensions', action, controller.signal)
        if (!controller.signal.aborted && mounted.current) { setList(result); setPreview(null); setRemove(null); pluginsChanged() }
      } else {
        const result = await api<PluginPreview>(boot, '/extensions/plugins/preview', { path: path.trim() }, controller.signal)
        if (!controller.signal.aborted && mounted.current) setPreview({ ...result, path: path.trim() })
      }
    } catch {
      if (mounted.current && current.current === controller) setFailure(t('插件操作失败。请检查清单、权限和文件，停止运行中的任务后重试。'))
    } finally {
      clearTimeout(timeout)
      if (current.current === controller) { current.current = null; if (mounted.current) setBusy(false) }
    }
  }
  const disabled = busy || !list?.configAvailable
  return <div className="dialog-body extensions-settings" aria-busy={busy}>
    <h3>{t('插件')}</h3>
    {failure ? <p className="warn" role="alert">{failure}</p> : null}
    {list && !list.configAvailable ? <p className="warn" role="alert">{t('扩展配置无法读取。请修复应用数据目录中的 extensions.json 后重启。')}</p> : null}
    <label className="field">{t('界面主题')}<select className="field-input" disabled={disabled} value={list?.selectedTheme ?? ''} onChange={event => void perform({ type: 'select-theme', theme: event.target.value || null })}>
      <option value="">{t('默认主题')}</option>
      {catalog.themes.map(theme => <option key={theme.key} value={theme.key}>{theme.name} · {theme.pluginId}</option>)}
    </select></label>
    <ul className="extension-list">
      {list?.plugins.map(plugin => <li className="extension-row" key={plugin.id}>
        <div className="extension-info"><strong>{plugin.name}</strong> <span className="note">{plugin.version}</span>
          <p>{plugin.description}</p><p className="note">{plugin.id}{plugin.author ? ' · ' + plugin.author : ''}</p>
          <p className="note">{plugin.permissions.map(permission => t(permissionLabels[permission])).join(' · ')}</p>
          {!plugin.available ? <p className="warn">{t('插件文件缺失或已被修改，请重新安装。')}</p> : null}
        </div>
        <div className="extension-actions"><label className="check"><input type="checkbox" checked={plugin.enabled} disabled={disabled || (!plugin.available && !plugin.enabled)} onChange={event => void perform({ type: 'toggle-plugin', id: plugin.id, enabled: event.target.checked })} /><span>{t('启用')}<span className="sr-only"> {plugin.name}</span></span></label><button className="btn" disabled={disabled} onClick={() => setRemove(plugin.id)}>{t('移除')}<span className="sr-only"> {plugin.name}</span></button></div>
      </li>)}
    </ul>
    {list?.plugins.length === 0 ? <p className="empty">{t('尚未安装插件')}</p> : null}
    <form onSubmit={event => { event.preventDefault(); void perform() }}>
      <label className="field-label" htmlFor="plugin-directory">{t('插件文件夹')}</label>
      <div className="extension-add"><input id="plugin-directory" className="field-input" value={path} disabled={disabled} required spellCheck={false} onChange={event => { setPath(event.target.value); setPreview(null) }} />
        {inTauri() ? <button className="btn" type="button" disabled={disabled} onClick={() => void pickFolder().then(value => { if (value && mounted.current) { setPath(value); setPreview(null) } }).catch(() => setFailure(t('无法打开文件夹选择器。')))}>{t('浏览')}</button> : null}
        <button className="btn" disabled={disabled || !path.trim()}>{t('预览安装')}</button>
      </div>
      <p className="note">{t('选择包含 orrery.plugin.json 的目录。安装和更新后均需手动启用。')}</p>
    </form>
    {preview ? <section className="extension-confirm" aria-label={t('插件安装预览')}><strong>{preview.manifest.name} {preview.manifest.version}</strong><p>{preview.manifest.description}</p><p className="note">{preview.manifest.id} · {preview.manifest.author}</p>
      <p>{t('权限：{0}', preview.manifest.permissions.map(permission => t(permissionLabels[permission])).join(' · '))}</p>
      <p className="note">{t('{0} 个文件 · {1} KiB', preview.files, Math.ceil(preview.bytes / 1024))}</p>
      <details><summary>{t('扩展内容')}</summary><pre className="plugin-manifest-preview">{JSON.stringify(preview.manifest.contributes, null, 2)}</pre></details>
      <details><summary>SHA256</summary><code className="extension-path">{preview.digest}</code></details>
      {preview.manifest.permissions.includes('mcp.stdio') ? <p className="warn">{t('此插件可运行本地程序，仅启用信任的来源。')}</p> : null}
      <div className="actions"><button className="btn btn-primary" disabled={disabled} onClick={() => void perform({ type: 'install-plugin', path: preview.path, digest: preview.digest })}>{list?.plugins.some(plugin => plugin.id === preview.manifest.id) ? t('更新（默认停用）') : t('安装（默认停用）')}</button><button className="btn" disabled={busy} onClick={() => setPreview(null)}>{t('取消')}</button></div>
    </section> : null}
    {remove ? <div className="extension-confirm"><p>{t('移除 {0}？仅取消登记，保留本地文件。', remove)}</p><div className="actions"><button className="btn" disabled={disabled} onClick={() => void perform({ type: 'remove-plugin', id: remove })}>{t('确认移除')}</button><button className="btn" disabled={busy} onClick={() => setRemove(null)}>{t('取消')}</button></div></div> : null}
  </div>
}
