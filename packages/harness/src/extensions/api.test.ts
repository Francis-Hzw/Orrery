import { expect, it } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createApp } from '../server/app'

it('keeps extension endpoints behind the desktop bearer guard and origin allowlist', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orrery-extension-api-')))
  const token = 'extension-test-token'
  const app = createApp({ host: '127.0.0.1', port: 0, token, tokenEphemeral: false, allowedOrigins: ['http://localhost:1420'],
    dataDir: join(root, 'data'), workspaceRoots: [root], supervised: false })
  try {
    for (const path of ['/api/extensions', '/api/extensions/mcp/unknown/test', '/api/extensions/plugins/catalog', '/api/extensions/plugins/preview', '/api/extensions/plugins/example.test/panels/notes']) {
      expect((await app.request(path, { method: path.endsWith('/test') || path.endsWith('/preview') ? 'POST' : 'GET' })).status).toBe(401)
    }
    const response = await app.request('/api/extensions', { headers: { authorization: 'Bearer ' + token, origin: 'http://localhost:1420' } })
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:1420')
    expect(await response.json()).toMatchObject({ configAvailable: true, skills: [], mcpServers: [] })
    const untrusted = await app.request('/api/extensions', { headers: { authorization: 'Bearer ' + token, origin: 'https://untrusted.example' } })
    expect(untrusted.headers.get('access-control-allow-origin')).toBeNull()
  } finally { await app.dispose(); rmSync(root, { recursive: true, force: true }) }
})
