import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import type { PluginCatalog } from '@orrery/shared'
import { api } from '../../lib/api'
import type { BootInfo } from '../../lib/boot'
import { applyPluginTheme, EMPTY_PLUGIN_CATALOG, PLUGINS_CHANGED } from '../../lib/plugins'

const PluginContext = createContext<{ catalog: PluginCatalog; refresh: () => void }>({ catalog: EMPTY_PLUGIN_CATALOG, refresh: () => {} })
export const usePlugins = () => useContext(PluginContext)

export function PluginProvider({ boot, children }: { boot: BootInfo; children: ReactNode }) {
  const [catalog, setCatalog] = useState<PluginCatalog>(EMPTY_PLUGIN_CATALOG)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useEffect(() => {
    let active = true, current: AbortController | null = null
    const load = async () => {
      if (current || document.visibilityState === 'hidden') return
      const controller = new AbortController(); current = controller
      try { const result = await api<PluginCatalog>(boot, '/extensions/plugins/catalog', undefined, controller.signal); if (active) setCatalog(result) }
      catch { /* Keep the last known theme through a transient reconnect. */ }
      finally { if (current === controller) current = null }
    }
    void load()
    const timer = window.setInterval(() => void load(), 10_000)
    const visible = () => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('focus', visible)
    return () => { active = false; current?.abort(); clearInterval(timer); document.removeEventListener('visibilitychange', visible); window.removeEventListener('focus', visible) }
  }, [boot.url, boot.token, revision])
  useEffect(() => {
    window.addEventListener(PLUGINS_CHANGED, refresh)
    return () => window.removeEventListener(PLUGINS_CHANGED, refresh)
  }, [refresh])
  useEffect(() => applyPluginTheme(catalog.themes.find(theme => theme.key === catalog.selectedTheme), document.documentElement.style), [catalog])
  return <PluginContext.Provider value={{ catalog, refresh }}>{children}</PluginContext.Provider>
}
