import { mkdirSync, readFileSync, renameSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { pluginIdSchema } from '@orrery/shared'

const refMap = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/).max(128), z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128)).refine(value => Object.keys(value).length <= 32)
export const mcpConfigSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  transport: z.enum(['stdio', 'http']),
  command: z.string().trim().min(1).max(2048).refine(value => !/[\r\n\0]/.test(value)).optional(),
  args: z.array(z.string().max(4096).refine(value => !value.includes(String.fromCharCode(0)))).max(64).optional(),
  url: z.string().max(2048).optional(),
  envRefs: refMap.optional(),
  headerRefs: refMap.optional(),
}).strict().superRefine((server, ctx) => {
  if (server.transport === 'stdio') {
    if (!server.command || server.url || server.headerRefs) ctx.addIssue({ code: 'custom', message: 'stdio requires command and does not accept URL or headers' })
  } else {
    try {
      const url = new URL(server.url ?? '')
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) throw new Error()
    } catch { ctx.addIssue({ code: 'custom', message: 'Use HTTPS (HTTP only on loopback), without credentials, query or fragment' }) }
    if (server.command || server.args || server.envRefs) ctx.addIssue({ code: 'custom', message: 'HTTP does not accept command, args or envRefs' })
  }
})

export const extensionConfigSchema = z.object({
  version: z.literal(1),
  skillPaths: z.array(z.string().min(1).max(4096)).max(128),
  disabledSkills: z.array(z.string().regex(/^[a-f0-9]{24}$/)).max(256),
  mcpServers: z.array(mcpConfigSchema).max(32),
  plugins: z.array(z.object({ id: pluginIdSchema, digest: z.string().regex(/^[a-f0-9]{64}$/), enabled: z.boolean() }).strict()).max(64).default([]),
  selectedTheme: z.string().max(160).nullable().default(null),
}).strict().refine(config => new Set(config.mcpServers.map(server => server.id)).size === config.mcpServers.length, 'Duplicate MCP id')
  .refine(config => new Set(config.plugins.map(plugin => plugin.id)).size === config.plugins.length, 'Duplicate plugin id')

export type ExtensionConfig = z.infer<typeof extensionConfigSchema>
export const emptyConfig = (): ExtensionConfig => ({ version: 1, skillPaths: [], disabledSkills: [], mcpServers: [], plugins: [], selectedTheme: null })

export function loadExtensions(path: string): { config: ExtensionConfig; available: boolean } {
  try {
    if (statSync(path).size > 512_000) throw new Error('Configuration too large')
    const raw = readFileSync(path, 'utf8')
    if (raw.length > 512_000) throw new Error('Configuration too large')
    return { config: extensionConfigSchema.parse(JSON.parse(raw)), available: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { config: emptyConfig(), available: true }
    return { config: emptyConfig(), available: false }
  }
}

export function saveExtensions(path: string, value: z.input<typeof extensionConfigSchema>): ExtensionConfig {
  const config = extensionConfigSchema.parse(value)
  const serialized = JSON.stringify(config, null, 2) + String.fromCharCode(10)
  if (Buffer.byteLength(serialized, 'utf8') > 512_000) throw new Error('Configuration too large')
  mkdirSync(dirname(path), { recursive: true })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, serialized, { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
  return config
}
