import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { parse } from 'yaml'
import type { InstalledSkill } from '@orrery/shared'

export const skillId = (path: string) => createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex').slice(0, 24)

export function readSkill(directory: string): { name: string; description: string; body: string; path: string } {
  const root = realpathSync(directory)
  const path = realpathSync(join(root, 'SKILL.md'))
  const inside = relative(root, path)
  if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) throw new Error('SKILL.md must stay inside its skill directory')
  if (!statSync(path).isFile() || statSync(path).size > 131_072) throw new Error('SKILL.md must be a file smaller than 128 KiB')
  const text = readFileSync(path, 'utf8').replace(String.fromCharCode(0xFEFF), '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text)
  if (!match) throw new Error('SKILL.md requires YAML frontmatter')
  const meta = parse(match[1]!, { maxAliasCount: 0 }) as Record<string, unknown> | null
  if (!meta || typeof meta.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(meta.name) || meta.name.length > 64) throw new Error('Invalid skill name')
  if (meta.name !== basename(root)) throw new Error('Skill name must match its directory name')
  if (typeof meta.description !== 'string' || !meta.description.trim() || meta.description.length > 1024) throw new Error('Invalid skill description')
  return { name: meta.name, description: meta.description.trim(), body: match[2]!, path: root }
}

export function discoverSkills(installed: string[], roots: string[], disabled: string[]): InstalledSkill[] {
  const paths = new Map<string, 'installed' | 'workspace'>()
  for (const path of installed) paths.set(path, 'installed')
  for (const root of roots) {
    const base = join(root, '.agents', 'skills')
    try {
      const canonicalBase = realpathSync(base)
      const escaped = relative(realpathSync(root), canonicalBase)
      if (escaped === '..' || escaped.startsWith('..' + sep) || isAbsolute(escaped)) continue
      for (const entry of readdirSync(base, { withFileTypes: true }).slice(0, 128)) {
        const path = join(canonicalBase, entry.name)
        if (entry.isDirectory() && !entry.isSymbolicLink() && ![...paths.keys()].some(value => skillId(value) === skillId(path))) paths.set(path, 'workspace')
      }
    } catch { /* An absent directory is an empty skill collection. */ }
  }
  return [...paths].slice(0, 256).map(([path, source]) => {
    const id = skillId(path)
    try {
      const skill = readSkill(path)
      return { id, name: skill.name, description: skill.description, path, source, enabled: !disabled.includes(id), available: true }
    } catch {
      return { id, name: basename(path), description: '', path, source, enabled: !disabled.includes(id), available: false }
    }
  }).sort((a, b) => a.name.localeCompare(b.name))
}
