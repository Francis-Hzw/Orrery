import { afterEach, describe, expect, it, vi } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { pluginManifestSchema } from '@orrery/shared'
import { Extensions } from './manager'
import { inspectPlugin, Plugins } from './plugins'
import { extensionConfigSchema, loadExtensions } from './config'
import { extensionRoutes } from './routes'
import { extensionTools } from './tools'
import { Workspaces } from '../workspaces'
import { defaultPolicy } from '../permissions/defaults'
import { assess } from '../permissions/risk'
import { guardPath, editFileTool } from '../tools/fs'
import { invokeTool, ToolRegistry } from '../tools/registry'

const example = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..', 'examples/plugins/hello-orrery')
const roots: string[] = [], managers: Extensions[] = []
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orrery-plugin-'))); roots.push(base)
  const source = join(base, 'source'); cpSync(example, source, { recursive: true })
  return { base, source, plugins: new Plugins(join(base, 'data/plugins')) }
}
function manager(base: string, connector?: ConstructorParameters<typeof Extensions>[1]) {
  const value = new Extensions(join(base, 'data'), connector); managers.push(value); return value
}
function manifest(source: string) { return JSON.parse(readFileSync(join(source, 'orrery.plugin.json'), 'utf8')) }
function update(source: string, change: (value: ReturnType<typeof manifest>) => void) {
  const value = manifest(source); change(value); writeFileSync(join(source, 'orrery.plugin.json'), JSON.stringify(value))
}
async function install(extension: Extensions, source: string, base: string) {
  return extension.change({ type: 'install-plugin', path: source, digest: extension.previewPlugin(source).digest }, base)
}
afterEach(async () => {
  await Promise.all(managers.splice(0).map(value => value.dispose()))
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('plugin package standard', () => {
  it('validates the complete example, its theme and panel bridge permission', () => {
    const p = inspectPlugin(example)
    expect(p.manifest.id).toBe('example.hello-orrery')
    const onlyPanel = { ...p.manifest, permissions: ['ui.panel', 'chat.compose'], contributes: { panels: p.manifest.contributes.panels } }
    expect(pluginManifestSchema.safeParse(onlyPanel).success).toBe(true)
  })
  it.each([
    ['api version', (m: any) => { m.apiVersion = 2 }],
    ['unknown field', (m: any) => { m.install = 'evil.js' }],
    ['missing permission', (m: any) => { m.permissions = ['ui.panel'] }],
    ['unneeded permission', (m: any) => { m.permissions.push('mcp.http') }],
    ['duplicate permission', (m: any) => { m.permissions.push('ui.panel') }],
    ['duplicate id', (m: any) => { m.contributes.panels.push(m.contributes.panels[0]) }],
    ['missing panel reference', (m: any) => { m.contributes.commands[0].action.panel = 'absent' }],
    ['path traversal', (m: any) => { m.contributes.panels[0].entry = '../outside.html' }],
    ['missing entry', (m: any) => { m.contributes.panels[0].entry = 'missing.html' }],
    ['low contrast', (m: any) => { m.contributes.themes[0].tokens.text = '#152421' }],
    ['unsafe HTTP', (m: any) => { m.permissions.push('mcp.http'); m.contributes.mcpServers.push({ id: 'remote', name: 'Remote', transport: 'http', url: 'http://example.com/mcp' }) }],
  ])('rejects %s', (_, mutate) => {
    const { source } = fixture(); update(source, mutate)
    expect(() => inspectPlugin(source)).toThrow()
  })
  it('rejects linked folders, oversized files, and excessive empty directories', () => {
    const { base, source } = fixture()
    mkdirSync(join(base, 'outside')); symlinkSync(join(base, 'outside'), join(source, 'linked'), 'junction')
    expect(() => inspectPlugin(source)).toThrow(/links/)
    rmSync(join(source, 'linked'))
    writeFileSync(join(source, 'large.txt'), 'x'.repeat(1_048_577))
    expect(() => inspectPlugin(source)).toThrow(/limits/)
    rmSync(join(source, 'large.txt'))
    for (let i = 0; i < 513; i++) mkdirSync(join(source, 'dir-' + i))
    expect(() => inspectPlugin(source)).toThrow(/entries/)
  })
  it('copies reviewed bytes, refuses stale previews and fails closed after tampering', () => {
    const { base, source, plugins } = fixture(), before = plugins.preview(source)
    writeFileSync(join(source, 'extra.js'), 'throw new Error("must never execute during install")')
    expect(() => plugins.install(source, before.digest)).toThrow(/changed/)
    const preview = plugins.preview(source), record = plugins.install(source, preview.digest)
    expect(record.enabled).toBe(false)
    writeFileSync(join(source, 'panel.html'), 'source edited')
    expect(plugins.load(record)).not.toBeNull()
    writeFileSync(join(base, 'data/plugins', record.id, record.digest, 'panel.html'), 'tampered')
    expect(plugins.load(record)).toBeNull()
    expect(plugins.catalog([{ ...record, enabled: true }], null).panels).toEqual([])
    expect(plugins.list([record])[0]?.available).toBe(false)
    writeFileSync(join(source, 'panel.html'), readFileSync(join(example, 'panel.html')))
    const repaired = plugins.install(source, plugins.preview(source).digest)
    expect(repaired.digest).toBe(record.digest)
    expect(plugins.load(repaired)).not.toBeNull()
  })
  it('refuses an install store redirected through a junction', () => {
    const { base, source, plugins } = fixture()
    mkdirSync(join(base, 'outside')); mkdirSync(join(base, 'data'))
    symlinkSync(join(base, 'outside'), join(base, 'data/plugins'), 'junction')
    expect(() => plugins.install(source, plugins.preview(source).digest)).toThrow(/links/)
  })
  it('loads older configuration defaults and rejects duplicate plugin registrations', () => {
    const old = { version: 1, skillPaths: [], disabledSkills: [], mcpServers: [] }
    expect(extensionConfigSchema.parse(old)).toMatchObject({ plugins: [], selectedTheme: null })
    const record = { id: 'example.test', digest: 'a'.repeat(64), enabled: false }
    expect(extensionConfigSchema.safeParse({ ...old, plugins: [record, record] }).success).toBe(false)
  })
})

describe('plugin lifecycle and integrations', () => {
  it('enables all contribution types live, persists them, and disables updates and removals', async () => {
    const { base, source } = fixture(), extension = manager(base)
    expect((await install(extension, source, base)).plugins[0]).toMatchObject({ enabled: false, available: true })
    expect(extension.catalog().commands).toHaveLength(0)
    expect(extension.list(base).skills).toHaveLength(0)
    const id = manifest(source).id
    await extension.change({ type: 'toggle-plugin', id, enabled: true }, base)
    expect(extension.catalog().commands).toHaveLength(3)
    const skill = extension.list(base).skills[0]!
    expect(skill).toMatchObject({ source: 'plugin', pluginId: id, enabled: true })
    expect(extension.skill(skill.id, base).instructions).toContain('Inspect the requested change')
    await expect(extension.change({ type: 'toggle-skill', id: skill.id, enabled: false }, base)).rejects.toThrow()
    await extension.change({ type: 'select-theme', theme: id + '/forest' }, base)
    expect(manager(base).catalog().selectedTheme).toBe(id + '/forest')
    const panel = extension.panel(id, 'notes')
    expect(panel.compose).toBe(true); expect(panel.html).toContain('connect-src')
    expect(panel.html.indexOf('Content-Security-Policy')).toBeLessThan(panel.html.indexOf('<script>'))
    update(source, m => { m.version = '1.1.0' })
    await install(extension, source, base)
    expect(extension.catalog().selectedTheme).toBeNull()
    expect(extension.catalog().panels).toHaveLength(0)
    expect(extension.list(base).plugins[0]).toMatchObject({ version: '1.1.0', enabled: false })
    await extension.change({ type: 'remove-plugin', id }, base)
    expect(extension.list(base).plugins).toEqual([])
    expect(existsSync(source)).toBe(true)
    expect(loadExtensions(join(base, 'data/extensions.json')).config.plugins).toEqual([])
  })
  it('requires approval for plugin MCP discovery and calls, and closes sessions on disable', async () => {
    const { base, source } = fixture(), close = vi.fn(async () => {}), call = vi.fn(async () => 'ok')
    const connector = vi.fn(async () => ({ list: async () => [{ name: 'echo', inputSchema: { type: 'object' } }], call, close }))
    const extension = manager(base, connector)
    await install(extension, source, base)
    await extension.change({ type: 'toggle-plugin', id: manifest(source).id, enabled: true }, base)
    expect(connector).not.toHaveBeenCalled()
    const serverId = extension.list(base).mcpServers[0]!.id, registry = new ToolRegistry(extensionTools(extension))
    const ctx = { cwd: base, policy: defaultPolicy([base]) }
    const discover = { callId: '1', name: 'list_mcp_tools', args: { serverId } }
    expect((await invokeTool(registry, discover, ctx)).status).toBe('needs-approval')
    expect(connector).not.toHaveBeenCalled()
    expect((await invokeTool(registry, discover, ctx, { outcome: 'allow' })).status).toBe('ok')
    const invocation = { callId: '2', name: 'call_mcp_tool', args: { serverId, tool: 'echo', arguments: {} } }
    expect((await invokeTool(registry, invocation, ctx)).status).toBe('needs-approval')
    expect(call).not.toHaveBeenCalled()
    await invokeTool(registry, invocation, ctx, { outcome: 'allow' })
    await extension.change({ type: 'toggle-plugin', id: manifest(source).id, enabled: false }, base)
    expect(close).toHaveBeenCalledOnce()
    await expect(extension.tools(serverId, base)).rejects.toThrow(/disabled/)
    expect(() => extension.panel(manifest(source).id, 'notes')).toThrow()
  })
  it('runs the bundled dependency-free MCP example using the installed Node entry', async () => {
    const { base, source } = fixture(), extension = manager(base)
    await install(extension, source, base)
    await extension.change({ type: 'toggle-plugin', id: manifest(source).id, enabled: true }, base)
    const server = extension.list(base).mcpServers[0]!
    expect((await extension.tools(server.id, base)).map(tool => tool.name)).toEqual(['echo'])
    expect(await extension.call(server.id, 'echo', { text: 'plugin works' }, base)).toMatchObject({ content: [{ text: 'plugin works' }] })
  }, 15_000)
  it('blocks file edits in the installed store while permitting Skill resource reads', async () => {
    const { base, source, plugins } = fixture(), record = plugins.install(source, plugins.preview(source).digest)
    const installed = join(base, 'data/plugins', record.id, record.digest), target = join(installed, 'server.mjs')
    const ctx = { cwd: base, policy: { ...defaultPolicy([base]), denyWritePathPrefixes: [join(base, 'data/plugins')] } }
    expect(assess({ name: 'read_file', floor: 'read', pathArgs: ['path'] }, { path: target }, ctx.policy).gate).toBe('auto')
    expect(assess(editFileTool.risk, { path: target }, ctx.policy).gate).toBe('block')
    expect(() => guardPath(target, ctx, true)).toThrow(/policy/)
    await expect(editFileTool.execute({ path: target, old_string: 'MCP', new_string: 'changed' }, ctx, { gate: 'auto', level: 'workspace-write', reason: '', summary: '' })).rejects.toThrow(/policy/)
  })
  it('previews and installs via API, rejects oversized bodies, busy updates and missing panels', async () => {
    const { base, source } = fixture(), extension = manager(base)
    let busy = false
    const app = new Hono().route('/extensions', extensionRoutes(extension, new Workspaces([base]), () => busy))
    const post = (path: string, data: unknown) => app.request(path, { method: 'POST', body: JSON.stringify(data) })
    const preview = await post('/extensions/plugins/preview', { path: source })
    expect(preview.status).toBe(200)
    const { digest } = await preview.json() as { digest: string }
    busy = true; expect((await post('/extensions', { type: 'install-plugin', path: source, digest })).status).toBe(409)
    busy = false; expect((await post('/extensions', { type: 'install-plugin', path: source, digest })).status).toBe(200)
    expect((await app.request('/extensions/plugins/catalog')).status).toBe(200)
    expect((await app.request('/extensions/plugins/example.hello-orrery/panels/notes')).status).toBe(404)
    expect((await app.request('/extensions/plugins/preview', { method: 'POST', body: 'x'.repeat(8193) })).status).toBe(413)
  })
})
