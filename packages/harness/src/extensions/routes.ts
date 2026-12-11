import { Hono } from 'hono'
import type { Extensions } from './manager'
import type { Workspaces } from '../workspaces'

export function extensionRoutes(extensions: Extensions, workspaces: Workspaces, busy: () => boolean, setMaintenance: (active: boolean) => void = () => {}): Hono {
  const routes = new Hono()
  let mutating = false
  routes.get('/', c => c.json(extensions.list(workspaces.current)))
  routes.get('/plugins/catalog', c => c.json(extensions.catalog()))
  routes.get('/plugins/:pluginId/panels/:id', c => {
    try { return c.json(extensions.panel(c.req.param('pluginId'), c.req.param('id'))) }
    catch { return c.json({ error: 'Plugin panel unavailable' }, 404) }
  })
  routes.post('/plugins/preview', async c => {
    const text = await c.req.text()
    if (text.length > 8192) return c.json({ error: 'Request too large' }, 413)
    try {
      const input = JSON.parse(text)
      if (typeof input?.path !== 'string') throw new Error()
      return c.json(extensions.previewPlugin(input.path))
    } catch { return c.json({ error: 'Invalid plugin package; check manifest, paths, permissions and theme contrast' }, 400) }
  })
  routes.post('/', async c => {
    const text = await c.req.text()
    if (text.length > 128_000) return c.json({ error: 'Request too large' }, 413)
    if (busy() || mutating) return c.json({ error: 'Stop active tasks before changing extensions' }, 409)
    mutating = true
    setMaintenance(true)
    try {
      const result = await extensions.change(JSON.parse(text), workspaces.current)
      return c.json(result)
    } catch (error) {
      // Validation errors can contain user-supplied configuration. Keep values out of responses.
      return c.json({ error: error instanceof SyntaxError ? 'Invalid JSON' : 'Could not save extension; check the skill directory or MCP configuration' }, 400)
    } finally { mutating = false; setMaintenance(false) }
  })
  routes.post('/mcp/:id/test', async c => {
    if (busy() || mutating) return c.json({ error: 'Stop active tasks before testing an MCP connection' }, 409)
    mutating = true
    setMaintenance(true)
    try { return c.json({ tools: await extensions.tools(c.req.param('id'), workspaces.current, c.req.raw.signal) }) }
    catch { return c.json({ error: 'MCP connection failed; check command, endpoint and environment references' }, 502) }
    finally { mutating = false; setMaintenance(false) }
  })
  return routes
}
