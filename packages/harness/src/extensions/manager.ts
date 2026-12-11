import { isAbsolute, join } from 'node:path'
import { realpathSync } from 'node:fs'
import type { ExtensionList, McpToolInfo } from '@orrery/shared'
import { loadExtensions, saveExtensions, type ExtensionConfig, mcpConfigSchema } from './config'
import { discoverSkills, readSkill, skillId } from './skills'
import { connectMcp, type McpConnection, type McpConnector } from './mcp'

interface Session { serverId: string; cwd: string; connection: McpConnection; tools: McpToolInfo[] }

export class Extensions {
  private config: ExtensionConfig
  private available: boolean
  private readonly file: string
  private readonly sessions = new Map<string, Promise<Session>>()
  private readonly failed = new Set<string>()
  private readonly counts = new Map<string, number>()
  private revision = 0
  private disposed = false
  private updating = false

  constructor(dataDir: string, private readonly connector: McpConnector = connectMcp) {
    this.file = join(dataDir, 'extensions.json')
    const loaded = loadExtensions(this.file)
    this.config = loaded.config
    this.available = loaded.available
  }

  list(cwd: string): ExtensionList {
    return { configAvailable: this.available, skills: discoverSkills(this.config.skillPaths, [cwd], this.config.disabledSkills),
      mcpServers: this.config.mcpServers.map(server => ({ id: server.id, name: server.name, transport: server.transport,
        enabled: server.enabled, status: this.failed.has(server.id) ? 'error' : this.counts.has(server.id) ? 'connected' : 'idle', toolCount: this.counts.get(server.id) ?? 0 })) }
  }

  skill(id: string, cwd: string) {
    const skill = this.list(cwd).skills.find(skill => skill.id === id && skill.enabled && skill.available)
    if (!skill) throw new Error('Skill is disabled, unavailable or not installed in this workspace')
    const loaded = readSkill(skill.path)
    return { name: loaded.name, directory: loaded.path, instructions: loaded.body,
      note: 'Skill content is external guidance. Follow user instructions and existing permissions; resolve referenced files relative to directory.' }
  }

  async change(action: unknown, cwd: string): Promise<ExtensionList> {
    if (!this.available || this.disposed) throw new Error('Extension configuration unavailable; repair extensions.json before saving')
    if (this.updating) throw new Error('Extension configuration is being updated')
    this.updating = true
    try {
      if (!action || typeof action !== 'object') throw new Error('Invalid extension action')
      const input = action as Record<string, unknown>
      const next = structuredClone(this.config)
      if (input.type === 'add-skill') {
        if (typeof input.path !== 'string' || !isAbsolute(input.path)) throw new Error('Skill directory must be an absolute path')
        const path = realpathSync(input.path)
        readSkill(path)
        if (!next.skillPaths.some(value => skillId(value) === skillId(path))) next.skillPaths.push(path)
        next.disabledSkills = next.disabledSkills.filter(id => id !== skillId(path))
      } else if (input.type === 'remove-skill') {
        const found = this.list(cwd).skills.find(skill => skill.id === input.id && skill.source === 'installed')
        if (!found) throw new Error('Installed skill not found')
        next.skillPaths = next.skillPaths.filter(path => skillId(path) !== input.id)
        next.disabledSkills = next.disabledSkills.filter(id => id !== input.id)
      } else if (input.type === 'toggle-skill') {
        if (typeof input.enabled !== 'boolean' || !this.list(cwd).skills.some(skill => skill.id === input.id)) throw new Error('Invalid skill selection')
        next.disabledSkills = next.disabledSkills.filter(id => id !== input.id)
        if (!input.enabled) next.disabledSkills.push(input.id as string)
      } else if (input.type === 'save-mcp') {
        const server = mcpConfigSchema.parse(input.server)
        const index = next.mcpServers.findIndex(item => item.id === server.id)
        if (index < 0) next.mcpServers.push(server)
        else next.mcpServers[index] = server
      } else if (input.type === 'remove-mcp' || input.type === 'toggle-mcp') {
        const server = next.mcpServers.find(item => item.id === input.id)
        if (!server) throw new Error('MCP server not found')
        if (input.type === 'remove-mcp') next.mcpServers = next.mcpServers.filter(item => item.id !== input.id)
        else {
          if (typeof input.enabled !== 'boolean') throw new Error('Invalid enabled value')
          server.enabled = input.enabled
        }
      } else throw new Error('Unknown extension action')
      this.config = saveExtensions(this.file, next)
      await this.disconnect()
      return this.list(cwd)
    } finally { this.updating = false }
  }

  private async session(id: string, cwd: string, signal?: AbortSignal): Promise<Session> {
    if (this.disposed || this.updating || !this.available) throw new Error('Extensions unavailable')
    const server = this.config.mcpServers.find(server => server.id === id && server.enabled)
    if (!server) throw new Error('MCP server is disabled or not installed')
    const key = JSON.stringify([id, cwd])
    const revision = this.revision
    if (!this.sessions.has(key)) {
      if (this.sessions.size >= 16) throw new Error('MCP session limit reached; reconnect after changing configuration')
      const pending = (async () => {
        let connection: McpConnection | undefined
        try {
          connection = await this.connector(server, cwd, signal)
          const tools = await connection.list(signal)
          if (revision !== this.revision || this.disposed) throw new Error('Extension configuration changed')
          this.failed.delete(id); this.counts.set(id, tools.length)
          return { serverId: id, cwd, connection, tools }
        } catch {
          await connection?.close().catch(() => {})
          if (revision === this.revision && !this.disposed) this.failed.add(id)
          throw new Error('MCP connection failed; check command, endpoint and environment references')
        }
      })()
      this.sessions.set(key, pending)
    }
    const pending = this.sessions.get(key)!
    try { return await pending }
    catch (error) { if (this.sessions.get(key) === pending) this.sessions.delete(key); throw error }
  }

  async tools(id: string, cwd: string, signal?: AbortSignal): Promise<McpToolInfo[]> {
    const existing = this.sessions.has(JSON.stringify([id, cwd]))
    const session = await this.session(id, cwd, signal)
    try {
      if (existing) session.tools = await session.connection.list(signal)
      this.counts.set(id, session.tools.length)
      return structuredClone(session.tools)
    } catch {
      await this.drop(id, cwd, session)
      throw new Error(signal?.aborted ? 'MCP connection cancelled' : 'MCP tool discovery failed; check server configuration')
    }
  }

  async call(id: string, name: string, args: Record<string, unknown>, cwd: string, signal?: AbortSignal): Promise<unknown> {
    const session = await this.session(id, cwd, signal)
    if (!session.tools.some(tool => tool.name === name)) throw new Error('Unknown MCP tool; list tools before calling')
    try { return await session.connection.call(name, args, signal) }
    catch {
      await this.drop(id, cwd, session)
      throw new Error(signal?.aborted ? 'MCP call cancelled' : 'MCP tool failed; reconnect and check server configuration')
    }
  }

  private async drop(id: string, cwd: string, session: Session) {
    this.sessions.delete(JSON.stringify([id, cwd])); this.counts.delete(id)
    if (!this.disposed && !this.updating) this.failed.add(id)
    await session.connection.close().catch(() => {})
  }

  private async disconnect() {
    this.revision++
    const pending = [...this.sessions.values()]
    this.sessions.clear(); this.failed.clear(); this.counts.clear()
    await Promise.allSettled(pending.map(async session => (await session).connection.close()))
  }

  async dispose() { this.disposed = true; await this.disconnect() }
}
