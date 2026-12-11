import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { Extensions } from './manager'
import { extensionConfigSchema, loadExtensions, mcpConfigSchema, saveExtensions } from './config'
import { discoverSkills, readSkill } from './skills'
import { extensionTools } from './tools'
import { extensionRoutes } from './routes'
import { Workspaces } from '../workspaces'
import { ToolRegistry, invokeTool } from '../tools/registry'
import { defaultPolicy } from '../permissions/defaults'
import type { McpConnector } from './mcp'

const roots: string[] = []
const managers: Extensions[] = []
function root() { const path = realpathSync(mkdtempSync(join(tmpdir(), 'orrery-extensions-'))); roots.push(path); return path }
function manager(path: string, connector?: McpConnector) { const value = new Extensions(join(path, 'data'), connector); managers.push(value); return value }
function skill(path: string, name = 'example') {
  const directory = join(path, name); mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'SKILL.md'), ['---', 'name: ' + name, 'description: >-', '  Example skill', '  for tests', '---', '# Instructions', 'Read before writing.'].join('\r\n'))
  return directory
}
const server = { id: 'fixture', name: 'Fixture', transport: 'stdio' as const, command: 'test-command', enabled: true }
const tool = { name: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }
function mock() {
  const connections: { cwd: string; list: ReturnType<typeof vi.fn>; call: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }[] = []
  const connector = vi.fn<McpConnector>(async (_, cwd) => {
    const connection = { cwd, list: vi.fn(async () => [tool]), call: vi.fn(async (name, args) => ({ name, args })), close: vi.fn(async () => {}) }
    connections.push(connection); return connection
  })
  return { connections, connector }
}
afterEach(async () => {
  await Promise.all(managers.splice(0).map(value => value.dispose()))
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('Skills', () => {
  it('reads YAML folded descriptions, CRLF and body, and rejects invalid metadata', () => {
    const path = skill(root())
    expect(readSkill(path)).toMatchObject({ name: 'example', description: 'Example skill for tests', body: '# Instructions\r\nRead before writing.' })
    for (const text of ['missing frontmatter', '---\nname: wrong\ndescription: test\n---\nbody', '---\nname: example\ndescription: ""\n---\nbody', 'x'.repeat(131_073)]) {
      writeFileSync(join(path, 'SKILL.md'), text); expect(() => readSkill(path)).toThrow()
    }
  })
  it('discovers only the selected workspace and persists enablement without deleting files', async () => {
    const base = root(), a = join(base, 'a'), b = join(base, 'b')
    const auto = skill(join(a, '.agents', 'skills'))
    skill(join(b, '.agents', 'skills'), 'other')
    const extension = manager(base)
    expect(extension.list(a).skills.map(value => value.name)).toEqual(['example'])
    expect(extension.list(b).skills.map(value => value.name)).toEqual(['other'])
    const id = extension.list(a).skills[0]!.id
    await extension.change({ type: 'toggle-skill', id, enabled: false }, a)
    expect(() => extension.skill(id, a)).toThrow(/disabled/)
    await extension.change({ type: 'add-skill', path: auto }, a)
    expect(extension.list(a).skills).toHaveLength(1)
    expect(extension.list(a).skills[0]).toMatchObject({ enabled: true, source: 'installed' })
    expect(manager(base).skill(id, a).instructions).toContain('Read before writing')
    await extension.change({ type: 'remove-skill', id }, a)
    expect(existsSync(join(auto, 'SKILL.md'))).toBe(true)
    expect(extension.list(a).skills[0]?.source).toBe('workspace')
    expect(discoverSkills([join(base, 'missing')], [], [])[0]?.available).toBe(false)
  })
  it('does not overwrite a damaged configuration', async () => {
    const base = root(), file = join(base, 'data', 'extensions.json')
    mkdirSync(join(base, 'data')); writeFileSync(file, '{broken')
    const extension = manager(base)
    expect(extension.list(base).configAvailable).toBe(false)
    await expect(extension.change({ type: 'save-mcp', server }, base)).rejects.toThrow(/unavailable/)
    expect(readFileSync(file, 'utf8')).toBe('{broken')
    expect(loadExtensions(join(base, 'absent')).available).toBe(true)
  })
  it('rejects an oversized save before replacing a readable configuration', () => {
    const file = join(root(), 'extensions.json')
    const initial = { version: 1 as const, skillPaths: [], disabledSkills: [], mcpServers: [server] }
    saveExtensions(file, initial)
    const previous = readFileSync(file, 'utf8')
    const oversized = { ...initial, mcpServers: Array.from({ length: 3 }, (_, index) => ({ ...server, id: 'large-' + index, args: Array(64).fill('x'.repeat(4096)) })) }
    expect(() => saveExtensions(file, oversized)).toThrow(/too large/)
    expect(readFileSync(file, 'utf8')).toBe(previous)
    expect(loadExtensions(file).available).toBe(true)
  })
})

it('does not discover a skill collection escaping its workspace through a junction', () => {
  const base = root(), outside = skill(join(base, 'outside')), workspace = join(base, 'workspace')
  mkdirSync(join(workspace, '.agents'), { recursive: true })
  symlinkSync(join(base, 'outside'), join(workspace, '.agents', 'skills'), 'junction')
  expect(existsSync(join(outside, 'SKILL.md'))).toBe(true)
  expect(discoverSkills([], [workspace], [])).toEqual([])
})

describe('MCP configuration and lifecycle', () => {
  it('prevents the agent from editing its own executable configuration', async () => {
    const base = root()
    const { assess } = await import('../permissions/risk')
    for (const path of ['extensions.json', 'extensions.json.pending.tmp']) {
      expect(assess({ name: 'write_file', floor: 'workspace-write', pathArgs: ['path'] }, { path }, { ...defaultPolicy([base]), cwd: base }).gate).toBe('block')
    }
  })
  it('closes a connection that completes after configuration was changed', async () => {
    const base = root(), fake = mock(), extension = manager(base, fake.connector)
    await extension.change({ type: 'save-mcp', server }, base)
    let release!: () => void
    const close = vi.fn(async () => {})
    fake.connector.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve })
      return { list: async () => [tool], call: async () => ({}), close }
    })
    const pending = extension.tools('fixture', base)
    const rejected = expect(pending).rejects.toThrow(/connection failed/)
    const updated = extension.change({ type: 'toggle-mcp', id: 'fixture', enabled: false }, base)
    release(); await rejected; await updated
    expect(close).toHaveBeenCalledOnce()
    expect(extension.list(base).mcpServers[0]).toMatchObject({ enabled: false, status: 'idle' })
  })
  it('validates transports and references without accepting inline credentials', () => {
    for (const value of [
      { ...server, command: undefined }, { ...server, url: 'https://example.com/mcp' },
      { ...server, envRefs: { KEY: 'secret value' } }, { ...server, apiKey: 'secret' },
      { ...server, transport: 'http', command: undefined, url: 'http://example.com/mcp' },
      { ...server, transport: 'http', command: undefined, url: 'https://user:pass@example.com/mcp' },
      { ...server, transport: 'http', command: undefined, url: 'https://example.com/mcp?key=secret' },
    ]) expect(mcpConfigSchema.safeParse(value).success).toBe(false)
    expect(mcpConfigSchema.safeParse({ id: 'http', name: 'Local', enabled: true, transport: 'http', url: 'http://127.0.0.1:8080/mcp' }).success).toBe(true)
    expect(extensionConfigSchema.safeParse({ version: 1, skillPaths: [], disabledSkills: [], mcpServers: [server, server] }).success).toBe(false)
  })
  it('connects lazily, shares concurrent connections, scopes cwd, and closes on disable', async () => {
    const base = root(), fake = mock(), extension = manager(base, fake.connector)
    await extension.change({ type: 'save-mcp', server }, base)
    expect(extension.list(base).mcpServers[0]?.status).toBe('idle')
    expect(fake.connector).not.toHaveBeenCalled()
    await Promise.all([extension.tools('fixture', base), extension.tools('fixture', base)])
    expect(fake.connector).toHaveBeenCalledTimes(1)
    expect(extension.list(base).mcpServers[0]).toMatchObject({ status: 'connected', toolCount: 1 })
    expect(await extension.call('fixture', 'echo', { text: 'hello' }, base)).toEqual({ name: 'echo', args: { text: 'hello' } })
    await expect(extension.call('fixture', 'unknown', {}, base)).rejects.toThrow(/Unknown/)
    await extension.tools('fixture', join(base, 'other'))
    expect(fake.connections.map(value => value.cwd)).toEqual([base, join(base, 'other')])
    await extension.change({ type: 'toggle-mcp', id: 'fixture', enabled: false }, base)
    for (const connection of fake.connections) expect(connection.close).toHaveBeenCalledOnce()
    await expect(extension.tools('fixture', base)).rejects.toThrow(/disabled/)
    expect(manager(base).list(base).mcpServers[0]?.enabled).toBe(false)
    await extension.change({ type: 'remove-mcp', id: 'fixture' }, base)
    expect(extension.list(base).mcpServers).toEqual([])
  })
  it('drops failed connections, hides error details, and reconnects on demand', async () => {
    const base = root(), fake = mock(), extension = manager(base, fake.connector)
    await extension.change({ type: 'save-mcp', server }, base); await extension.tools('fixture', base)
    fake.connections[0]!.list.mockRejectedValueOnce(new Error('secret credential'))
    await expect(extension.tools('fixture', base)).rejects.toThrow('MCP tool discovery failed; check server configuration')
    expect(fake.connections[0]!.close).toHaveBeenCalledOnce()
    expect(extension.list(base).mcpServers[0]?.status).toBe('error')
    await extension.tools('fixture', base)
    fake.connections[1]!.call.mockRejectedValueOnce(new Error('secret credential'))
    await expect(extension.call('fixture', 'echo', {}, base)).rejects.toThrow('MCP tool failed; reconnect and check server configuration')
    expect(fake.connections[1]!.close).toHaveBeenCalledOnce()
    await extension.dispose()
    await expect(extension.tools('fixture', base)).rejects.toThrow(/unavailable/)
  })
  it('requires approval before launching and before every MCP call', async () => {
    const base = root(), fake = mock(), extension = manager(base, fake.connector)
    await extension.change({ type: 'save-mcp', server }, base)
    const registry = new ToolRegistry(extensionTools(extension)), context = { cwd: base, policy: defaultPolicy([base]) }
    const discover = { callId: '1', name: 'list_mcp_tools', args: { serverId: 'fixture' } }
    expect((await invokeTool(registry, discover, context)).status).toBe('needs-approval')
    expect((await invokeTool(registry, discover, context, { outcome: 'deny' })).status).toBe('refused')
    expect(fake.connector).not.toHaveBeenCalled()
    expect((await invokeTool(registry, discover, context, { outcome: 'allow' })).status).toBe('ok')
    const call = { callId: '2', name: 'call_mcp_tool', args: { serverId: 'fixture', tool: 'echo', arguments: { text: 'approved' } } }
    expect((await invokeTool(registry, call, context)).status).toBe('needs-approval')
    expect(fake.connections[0]!.call).not.toHaveBeenCalled()
    expect((await invokeTool(registry, call, context, { outcome: 'allow' })).status).toBe('ok')
  })
})

describe('extension API', () => {
  it('validates requests, serializes maintenance, and rejects updates while tasks run', async () => {
    const base = root(), fake = mock(), extension = manager(base, fake.connector)
    let busy = false, maintaining = false
    const app = new Hono().route('/extensions', extensionRoutes(extension, new Workspaces([base]), () => busy, value => { maintaining = value }))
    const post = (body: unknown) => app.request('/extensions', { method: 'POST', body: JSON.stringify(body) })
    expect((await app.request('/extensions')).status).toBe(200)
    expect((await app.request('/extensions', { method: 'POST', body: '{' })).status).toBe(400)
    expect((await app.request('/extensions', { method: 'POST', body: ' '.repeat(128_001) })).status).toBe(413)
    busy = true; expect((await post({ type: 'save-mcp', server })).status).toBe(409)
    busy = false; expect((await post({ type: 'save-mcp', server })).status).toBe(200)
    let release!: () => void
    fake.connector.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve }); return { list: async () => [tool], call: async () => ({}), close: async () => {} } })
    const testing = app.request('/extensions/mcp/fixture/test', { method: 'POST' })
    await vi.waitFor(() => expect(maintaining).toBe(true))
    expect((await post({ type: 'remove-mcp', id: 'fixture' })).status).toBe(409)
    release(); expect((await testing).status).toBe(200); expect(maintaining).toBe(false)
    const result = await (await post({ type: 'save-mcp', server: { ...server, envRefs: { KEY: 'secret value' } } })).text()
    expect(result).not.toContain('secret value')
  })
})
