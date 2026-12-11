import { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { Dialog } from '../shell/Dialog'
import { api } from '../../lib/api'
import type { BootInfo } from '../../lib/boot'
import { t, useLocale } from '../../lib/i18n'
import { panelDocument, pluginComposeMessage, pluginCloseMessage, pluginFocusMessage } from '../../lib/plugins'

export function PluginPanel({ boot, pluginId, panelId, onClose, onCompose }: {
  boot: BootInfo; pluginId: string; panelId: string; onClose: () => void; onCompose: (text: string) => void
}) {
  const locale = useLocale()
  const [panel, setPanel] = useState<{ html: string; title: string; compose: boolean } | null>(null)
  const [failure, setFailure] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const token = useMemo(() => crypto.randomUUID(), [pluginId, panelId])
  const lastMessage = useRef(0)
  useEffect(() => {
    const controller = new AbortController()
    setPanel(null); setFailure(false); setDraft(null)
    void api<{ html: string; title: string; compose: boolean }>(boot, '/extensions/plugins/' + encodeURIComponent(pluginId) + '/panels/' + encodeURIComponent(panelId), undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setPanel(value) }).catch(() => { if (!controller.signal.aborted) setFailure(true) })
    return () => controller.abort()
  }, [boot.url, boot.token, pluginId, panelId])
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const direction = pluginFocusMessage(event, frame.current?.contentWindow ?? null, token)
      if (direction !== null && frame.current && document.hasFocus() && document.activeElement === frame.current) {
        const items = Array.from(frame.current.closest('[role="dialog"]')?.querySelectorAll<HTMLElement>('button:not(:disabled), iframe') ?? []).filter(item => item.getClientRects().length > 0)
        const index = items.indexOf(frame.current)
        items[(index + direction + items.length) % items.length]?.focus({ preventScroll: true })
        return
      }
      if (pluginCloseMessage(event, frame.current?.contentWindow ?? null, token)) { onClose(); return }
      const text = pluginComposeMessage(event, frame.current?.contentWindow ?? null, token, Boolean(panel?.compose))
      if (text !== null && Date.now() - lastMessage.current > 300) { lastMessage.current = Date.now(); setDraft(text) }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [token, panel?.compose, onClose])
  const html = useMemo(() => panel ? panelDocument(panel.html, token, locale) : '', [panel, token, locale])
  return <Dialog label={panel?.title ?? t('插件面板')} onClose={onClose} className="plugin-panel-dialog">
    <header className="drawer-head"><div><strong>{panel?.title ?? t('插件面板')}</strong><p className="note">{pluginId}</p></div><button type="button" className="icon-button" aria-label={t('关闭')} data-dialog-close onClick={onClose}><X size={18} /></button></header>
    {failure ? <p className="warn" role="alert">{t('插件面板无法读取，请检查插件是否启用。')}</p> : panel ? <iframe ref={frame} title={panel.title} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={html} /> : <p className="empty">{t('正在读取…')}</p>}
    {draft !== null ? <section className="plugin-compose-preview"><strong>{t('插件请求填写任务草稿')}</strong><pre>{draft}</pre><div className="actions"><button className="btn btn-primary" type="button" onClick={() => onCompose(draft)}>{t('填入输入框')}</button><button className="btn" type="button" onClick={() => setDraft(null)}>{t('忽略')}</button></div></section> : null}
  </Dialog>
}
