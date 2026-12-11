import { z } from 'zod'

export const PLUGIN_API_VERSION = 1
export const pluginPermissions = ['ui.theme', 'ui.panel', 'chat.compose', 'agent.skills', 'mcp.stdio', 'mcp.http'] as const
const localId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)
export const pluginIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9-]{0,39}$/)
const relativePath = z.string().min(1).max(240).regex(/^[a-zA-Z0-9_./-]+$/).refine(value => !value.startsWith('/') && !value.split('/').some(part => part === '..' || part === '.' || part === ''))
const refs = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/), z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).refine(value => Object.keys(value).length <= 32)
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/)
export const themeTokensSchema = z.object({
  background: color, surface: color, inset: color, border: color, borderStrong: color,
  text: color, muted: color, faint: color, accent: color, focus: color, danger: color, success: color,
  radius: z.enum(['0px', '2px', '4px', '6px', '8px']).optional(),
}).strict()
export const pluginThemeSchema = z.object({ id: localId, name: z.string().min(1).max(80), tokens: themeTokensSchema }).strict()
const panel = z.object({ id: localId, title: z.string().min(1).max(80), entry: relativePath }).strict()
const action = z.discriminatedUnion('type', [
  z.object({ type: z.literal('open-panel'), panel: localId }).strict(),
  z.object({ type: z.literal('select-theme'), theme: localId }).strict(),
  z.object({ type: z.literal('compose'), text: z.string().min(1).max(8000) }).strict(),
])
const command = z.object({ id: localId, title: z.string().min(1).max(80), action }).strict()
const stdio = z.object({ id: localId, name: z.string().min(1).max(80), transport: z.literal('stdio'),
  runtime: z.enum(['node', 'python', 'python3', 'uv', 'uvx', 'npx']), entry: relativePath.optional(),
  args: z.array(z.string().max(4096).refine(value => !value.includes(String.fromCharCode(0)))).max(64).optional(), envRefs: refs.optional() }).strict()
const http = z.object({ id: localId, name: z.string().min(1).max(80), transport: z.literal('http'), url: z.string().max(2048), headerRefs: refs.optional() }).strict()
export const pluginManifestSchema = z.object({
  $schema: z.string().max(512).optional(), apiVersion: z.literal(PLUGIN_API_VERSION), id: pluginIdSchema,
  name: z.string().min(1).max(80), version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[a-zA-Z0-9.-]+)?$/).max(80),
  description: z.string().min(1).max(1024), author: z.string().min(1).max(80),
  permissions: z.array(z.enum(pluginPermissions)).max(6),
  contributes: z.object({ themes: z.array(pluginThemeSchema).max(8).optional(), panels: z.array(panel).max(8).optional(),
    commands: z.array(command).max(32).optional(), skills: z.array(relativePath).max(16).optional(),
    mcpServers: z.array(z.discriminatedUnion('transport', [stdio, http])).max(8).optional(),
  }).strict(),
}).strict().superRefine((manifest, context) => {
  const c = manifest.contributes
  const required = new Set<string>()
  if (c.themes?.length) required.add('ui.theme')
  if (c.panels?.length) required.add('ui.panel')
  if (c.panels?.length && manifest.permissions.includes('chat.compose')) required.add('chat.compose')
  if (c.skills?.length) required.add('agent.skills')
  for (const server of c.mcpServers ?? []) required.add('mcp.' + server.transport)
  for (const command of c.commands ?? []) {
    if (command.action.type === 'compose') required.add('chat.compose')
    if (command.action.type === 'open-panel' && !c.panels?.some(panel => panel.id === (command.action as { panel: string }).panel)) context.addIssue({ code: 'custom', message: 'Unknown panel reference' })
    if (command.action.type === 'select-theme' && !c.themes?.some(theme => theme.id === (command.action as { theme: string }).theme)) context.addIssue({ code: 'custom', message: 'Unknown theme reference' })
  }
  if (!required.size) context.addIssue({ code: 'custom', message: 'At least one contribution is required' })
  if (new Set(manifest.permissions).size !== manifest.permissions.length || required.size !== manifest.permissions.length || manifest.permissions.some(permission => !required.has(permission))) context.addIssue({ code: 'custom', message: 'Permissions must exactly match contributions' })
  for (const values of [c.themes, c.panels, c.commands, c.mcpServers]) {
    if (values && new Set(values.map(value => value.id)).size !== values.length) context.addIssue({ code: 'custom', message: 'Duplicate contribution id' })
  }
  if (c.skills && new Set(c.skills).size !== c.skills.length) context.addIssue({ code: 'custom', message: 'Duplicate skill path' })
})

export type PluginManifest = z.infer<typeof pluginManifestSchema>
export type PluginTheme = z.infer<typeof pluginThemeSchema>
export interface PluginRecord { id: string; digest: string; enabled: boolean }
export interface InstalledPlugin {
  id: string; name: string; version: string; description: string; author: string; enabled: boolean; available: boolean
  permissions: PluginManifest['permissions']; contributions: { themes: number; panels: number; commands: number; skills: number; mcpServers: number }
}
export interface PluginPreview { manifest: PluginManifest; digest: string; files: number; bytes: number }
export interface PluginCatalog {
  themes: (PluginTheme & { pluginId: string; key: string })[]
  panels: { pluginId: string; id: string; title: string }[]
  commands: { pluginId: string; id: string; title: string; action: z.infer<typeof action> }[]
  selectedTheme: string | null
}

/** Stable host theme tokens; no arbitrary CSS is injected into the workbench. */
export const THEME_VARIABLES = { background: '--bg', surface: '--panel', inset: '--panel-inset', border: '--line', borderStrong: '--line-strong',
  text: '--ink', muted: '--ink-muted', faint: '--ink-faint', accent: '--accent', focus: '--focus-ring', danger: '--danger', success: '--ok', radius: '--radius' } as const

export function themeContrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const values = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    return values[0]! * 0.2126 + values[1]! * 0.7152 + values[2]! * 0.0722
  }
  const x = luminance(a), y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

export function validTheme(theme: PluginTheme): boolean {
  const t = theme.tokens
  return [t.background, t.surface, t.inset].every(background =>
    [t.text, t.muted, t.faint, t.accent, t.danger, t.success].every(text => themeContrast(text, background) >= 4.5) && themeContrast(t.focus, background) >= 3)
}
