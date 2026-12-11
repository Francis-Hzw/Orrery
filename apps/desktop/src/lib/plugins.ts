import type { PluginCatalog, PluginTheme } from '@orrery/shared'
import { THEME_VARIABLES, validTheme, themeContrast } from '@orrery/shared'

export const EMPTY_PLUGIN_CATALOG: PluginCatalog = { themes: [], panels: [], commands: [], selectedTheme: null }
export const PLUGINS_CHANGED = 'orrery:plugins-changed'
export function pluginsChanged() { window.dispatchEvent(new Event(PLUGINS_CHANGED)) }

export function applyPluginTheme(theme: PluginTheme | undefined, style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'>): () => void {
  const variables = [...Object.values(THEME_VARIABLES), '--glow', 'color-scheme']
  for (const name of variables) style.removeProperty(name)
  if (theme && validTheme(theme)) {
    for (const [key, name] of Object.entries(THEME_VARIABLES)) {
      const value = theme.tokens[key as keyof typeof THEME_VARIABLES]
      if (value !== undefined) style.setProperty(name, value)
    }
    style.setProperty('--glow', theme.tokens.accent)
    style.setProperty('color-scheme', themeContrast('#000000', theme.tokens.background) > themeContrast('#ffffff', theme.tokens.background) ? 'light' : 'dark')
  }
  return () => { for (const name of variables) style.removeProperty(name) }
}

export function pluginComposeMessage(event: Pick<MessageEvent, 'source' | 'origin' | 'data'>, source: Window | null, token: string, permitted: boolean): string | null {
  if (!source || event.source !== source || event.origin !== 'null' || !permitted) return null
  const data = event.data as Record<string, unknown> | null
  return data && data.protocol === 'orrery.plugin.v1' && data.token === token && data.type === 'compose'
    && typeof data.text === 'string' && data.text.length > 0 && data.text.length <= 8000 ? data.text : null
}

export function pluginCloseMessage(event: Pick<MessageEvent, 'source' | 'origin' | 'data'>, source: Window | null, token: string): boolean {
  const data = event.data as Record<string, unknown> | null
  return Boolean(source && event.source === source && event.origin === 'null' && data?.protocol === 'orrery.plugin.v1' && data.token === token && data.type === 'close')
}

export function pluginFocusMessage(event: Pick<MessageEvent, 'source' | 'origin' | 'data'>, source: Window | null, token: string): -1 | 1 | null {
  if (!source || event.source !== source || event.origin !== 'null') return null
  const data = event.data as Record<string, unknown> | null
  if (data?.protocol !== 'orrery.plugin.v1' || data.token !== token) return null
  return data.type === 'focus-next' ? 1 : data.type === 'focus-previous' ? -1 : null
}

export function panelDocument(html: string, token: string, locale: string): string {
  // Host-only token scopes the bridge to this frame instance, never an API bearer.
  const sdk = '(function(){var send=function(type,text){parent.postMessage({protocol:"orrery.plugin.v1",token:' + JSON.stringify(token) + ',type:type,text:text},"*")};window.Orrery=Object.freeze({apiVersion:1,locale:' + JSON.stringify(locale) + ',compose:function(text){send("compose",text)},close:function(){send("close")}});document.addEventListener("keydown",function(e){if(e.key==="Escape"){e.preventDefault();send("close")}if(e.key==="Tab"&&!e.defaultPrevented){var items=Array.from(document.querySelectorAll("button,input,textarea,select,a[href],[tabindex]")).filter(function(x){return !x.disabled&&x.tabIndex>=0&&x.getClientRects().length>0&&!x.closest("[hidden],[inert]")});if(!items.length||(e.shiftKey?document.activeElement===items[0]:document.activeElement===items[items.length-1])){e.preventDefault();send(e.shiftKey?"focus-previous":"focus-next")}}})})();'
  // Keep the trusted CSP at the start; inject the SDK after it and before plugin code.
  const marker = html.indexOf('>', html.indexOf('http-equiv="Content-Security-Policy"')) + 1
  return html.slice(0, marker) + '<script>' + sdk + '</script>' + html.slice(marker)
}
