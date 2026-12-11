import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { pluginManifestSchema, validTheme, type InstalledPlugin, type McpServerConfig, type PluginCatalog, type PluginManifest, type PluginPreview, type PluginRecord } from '@orrery/shared'
import { mcpConfigSchema } from './config'
import { readSkill } from './skills'

interface Package { root: string; manifest: PluginManifest; digest: string; files: Map<string, Buffer>; bytes: number; stamps: Map<string, string> }
const stamp = (path: string) => {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) throw new Error('Plugin links are unsupported')
  return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode].join('/')
}
const reservedName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
export function inspectPlugin(directory: string): Package {
  if (!isAbsolute(directory)) throw new Error('Use an absolute plugin directory')
  if (lstatSync(directory).isSymbolicLink()) throw new Error('Plugin links are unsupported')
  const root = realpathSync(directory), files = new Map<string, Buffer>(), stamps = new Map<string, string>()
  let bytes = 0, entries = 0
  const names = new Set<string>()
  const walk = (folder: string, depth: number) => {
    if (depth > 12) throw new Error('Plugin directory too deep')
    stamps.set(folder, stamp(folder))
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (++entries > 512) throw new Error('Too many plugin entries')
      if (!/^[a-zA-Z0-9_.-]+$/.test(entry.name) || entry.name.endsWith('.') || reservedName.test(entry.name)) throw new Error('Invalid plugin filename')
      const path = join(folder, entry.name), stat = lstatSync(path)
      if (stat.isSymbolicLink()) throw new Error('Plugin links are unsupported')
      const inside = relative(root, realpathSync(path))
      if (inside.startsWith('..' + sep) || inside === '..' || isAbsolute(inside)) throw new Error('Plugin path escapes package')
      const folded = inside.split(sep).join('/').toLowerCase()
      if (names.has(folded)) throw new Error('Case-insensitive plugin path collision')
      names.add(folded)
      if (stat.isDirectory()) walk(path, depth + 1)
      else if (stat.isFile()) {
        if (stat.size > 1_048_576 || files.size >= 256 || bytes + stat.size > 8_388_608) throw new Error('Plugin exceeds package limits')
        const content = readFileSync(path), after = lstatSync(path)
        if (after.isSymbolicLink() || after.ino !== stat.ino || after.mtimeMs !== stat.mtimeMs || content.length !== stat.size) throw new Error('Plugin changed during inspection')
        bytes += content.length
        files.set(inside.split(sep).join('/'), content)
        stamps.set(path, [after.ino, after.size, after.mtimeMs, after.ctimeMs, after.mode].join('/'))
      } else throw new Error('Unsupported plugin file')
    }
  }
  walk(root, 0)
  const raw = files.get('orrery.plugin.json')
  if (!raw || raw.length > 131_072) throw new Error('Plugin manifest missing or oversized')
  const manifest = pluginManifestSchema.parse(JSON.parse(raw.toString('utf8')))
  for (const theme of manifest.contributes.themes ?? []) if (!validTheme(theme)) throw new Error('Theme contrast is insufficient')
  for (const panel of manifest.contributes.panels ?? []) if (!files.has(panel.entry) || !panel.entry.endsWith('.html')) throw new Error('Panel entry must be a bundled HTML file')
  for (const path of manifest.contributes.skills ?? []) readSkill(join(root, path))
  for (const server of manifest.contributes.mcpServers ?? []) {
    if (server.transport === 'stdio' && server.entry && !files.has(server.entry)) throw new Error('MCP entry missing')
    toMcp(manifest.id, server, root)
  }
  const hash = createHash('sha256')
  for (const [name, content] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) hash.update(name).update(String.fromCharCode(0)).update(String(content.length)).update(String.fromCharCode(0)).update(content)
  if ([...stamps].some(([path, before]) => stamp(path) !== before)) throw new Error('Plugin changed during inspection')
  return { root, manifest, files, bytes, stamps, digest: hash.digest('hex') }
}

function toMcp(pluginId: string, server: NonNullable<PluginManifest['contributes']['mcpServers']>[number], root: string): McpServerConfig {
  const id = 'plugin_' + createHash('sha256').update(pluginId + '/' + server.id).digest('hex').slice(0, 32)
  return mcpConfigSchema.parse({ id, name: server.name, enabled: true, transport: server.transport,
    ...(server.transport === 'stdio' ? { command: server.runtime === 'node' ? process.execPath : server.runtime,
      args: [...(server.entry ? [join(root, server.entry)] : []), ...(server.args ?? [])], envRefs: server.envRefs } : { url: server.url, headerRefs: server.headerRefs }) })
}

export class Plugins {
  private readonly cache = new Map<string, Package>()
  constructor(private readonly directory: string) {}
  private path(record: PluginRecord) { return join(this.directory, record.id, record.digest) }
  private checkStorage(record: PluginRecord) {
    for (const path of [this.directory, join(this.directory, record.id), this.path(record)]) {
      if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error('Plugin storage links are unsupported')
    }
  }
  preview(path: string): PluginPreview {
    const p = inspectPlugin(path)
    return { manifest: p.manifest, digest: p.digest, files: p.files.size, bytes: p.bytes }
  }
  install(path: string, expected: string): PluginRecord {
    const p = inspectPlugin(path)
    if (p.digest !== expected) throw new Error('Plugin changed since preview')
    const record = { id: p.manifest.id, digest: p.digest, enabled: false }, target = this.path(record)
    this.checkStorage(record)
    // Stage the exact bytes reviewed by the user, never execute an install hook.
    mkdirSync(dirname(target), { recursive: true })
    const staging = target + '.' + randomUUID() + '.tmp'
    let quarantined: string | undefined
    try {
      mkdirSync(staging)
      for (const [name, content] of p.files) { const file = join(staging, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content, { flag: 'wx', mode: 0o600 }) }
      if (existsSync(target)) {
        let intact = false
        try { intact = inspectPlugin(target).digest === p.digest } catch { /* Repair a damaged installed copy. */ }
        if (intact) return record
        this.checkStorage(record)
        quarantined = target + '.' + randomUUID() + '.corrupt'
        renameSync(target, quarantined)
      }
      try { renameSync(staging, target) } catch (error) {
        if (quarantined && !existsSync(target)) renameSync(quarantined, target)
        throw error
      }
      this.cache.delete(target)
    } finally { rmSync(staging, { recursive: true, force: true }) }
    return record
  }
  load(record: PluginRecord): Package | null {
    const path = this.path(record)
    try {
      this.checkStorage(record)
      const cached = this.cache.get(path)
      if (cached && [...cached.stamps].every(([file, before]) => stamp(file) === before)) return cached
      this.cache.delete(path)
      const p = inspectPlugin(path)
      if (p.digest !== record.digest || p.manifest.id !== record.id) return null
      this.cache.set(path, p)
      // Bound retained panel/package bytes; polling unchanged catalogs reads metadata only.
      while (this.cache.size > 16 || [...this.cache.values()].reduce((bytes, value) => bytes + value.bytes, 0) > 16_777_216) this.cache.delete(this.cache.keys().next().value!)
      return p
    } catch { this.cache.delete(path); return null }
  }
  list(records: PluginRecord[]): InstalledPlugin[] {
    return records.map(record => {
      const p = this.load(record), m = p?.manifest, c = m?.contributes
      return { id: record.id, name: m?.name ?? record.id, version: m?.version ?? '', description: m?.description ?? '', author: m?.author ?? '',
        enabled: record.enabled, available: Boolean(p), permissions: m?.permissions ?? [], contributions: {
          themes: c?.themes?.length ?? 0, panels: c?.panels?.length ?? 0, commands: c?.commands?.length ?? 0, skills: c?.skills?.length ?? 0, mcpServers: c?.mcpServers?.length ?? 0 } }
    })
  }
  active(records: PluginRecord[]) { return records.filter(record => record.enabled).flatMap(record => { const p = this.load(record); return p ? [p] : [] }) }
  skills(records: PluginRecord[]) { return this.active(records).flatMap(p => (p.manifest.contributes.skills ?? []).map(path => ({ path: join(p.root, path), pluginId: p.manifest.id }))) }
  servers(records: PluginRecord[]) { return this.active(records).flatMap(p => (p.manifest.contributes.mcpServers ?? []).map(server => ({ ...toMcp(p.manifest.id, server, p.root), pluginId: p.manifest.id }))) }
  catalog(records: PluginRecord[], selectedTheme: string | null): PluginCatalog {
    const active = this.active(records)
    const themes = active.flatMap(p => (p.manifest.contributes.themes ?? []).map(theme => ({ ...theme, pluginId: p.manifest.id, key: p.manifest.id + '/' + theme.id })))
    return { themes, panels: active.flatMap(p => (p.manifest.contributes.panels ?? []).map(panel => ({ pluginId: p.manifest.id, id: panel.id, title: panel.title }))),
      commands: active.flatMap(p => (p.manifest.contributes.commands ?? []).map(command => ({ ...command, pluginId: p.manifest.id }))),
      selectedTheme: themes.some(theme => theme.key === selectedTheme) ? selectedTheme : null }
  }
  panel(records: PluginRecord[], pluginId: string, id: string): { html: string; title: string; compose: boolean } {
    const p = this.active(records).find(p => p.manifest.id === pluginId), panel = p?.manifest.contributes.panels?.find(panel => panel.id === id)
    if (!p || !panel) throw new Error('Plugin panel unavailable')
    const html = p.files.get(panel.entry)!.toString('utf8')
    const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    return { title: panel.title, compose: p.manifest.permissions.includes('chat.compose'),
      html: '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + csp + '">' + html }
  }
}
