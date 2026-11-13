import path from "node:path"
import fs from "node:fs"

const IS_WINDOWS = process.platform === "win32"
const SEP = IS_WINDOWS ? path.win32.sep : path.posix.sep
const native = IS_WINDOWS ? path.win32 : path.posix

/**
 * Lexically resolve and then follow symlinks for the deepest ancestor that
 * actually exists. Files being created do not exist yet, so a plain realpath on
 * the full path would throw; walking up keeps the symlinked directories real
 * while still allowing a new file at the end of the path.
 */
export function realpathNearest(target: string): string {
  let current = target
  const tail: string[] = []

  // 64 levels is far past any real path depth; it bounds the walk if the
  // filesystem keeps throwing for odd reasons.
  for (let guard = 0; guard < 64; guard += 1) {
    try {
      return native.join(fs.realpathSync(current), ...tail)
    } catch {
      const parent = native.dirname(current)
      if (parent === current) return target
      tail.unshift(native.basename(current))
      current = parent
    }
  }

  return target
}

function comparable(value: string): string {
  const normalized = native.resolve(value)
  // Drop trailing separators so `/workspace/` and `/workspace` compare equal,
  // but never reduce a drive or UNC root (`C:\`, `\\srv\share\`) to nothing.
  const trimmed =
    normalized.length > 1 && /[\\/]$/.test(normalized) ? normalized.replace(/[\\/]+$/, "") : normalized
  return IS_WINDOWS ? trimmed.toLowerCase() : trimmed
}

function contains(root: string, target: string): boolean {
  const normalizedRoot = comparable(root)
  const normalizedTarget = comparable(target)
  if (normalizedTarget === normalizedRoot) return true

  // Re-add exactly one separator: without this, `/workspace-evil` would pass as
  // a child of `/workspace`.
  const prefix = normalizedRoot + SEP
  return normalizedTarget.startsWith(prefix)
}

export interface Containment {
  inside: boolean
  /** The path the decision was made on, after lexical and symlink resolution. */
  resolved: string
  root?: string
}

/**
 * Decides whether `candidate` sits under any of `roots`. Both sides are
 * symlink-resolved, so a link planted inside the workspace that points out of it
 * does not buy a free `workspace-write`.
 *
 * `base` is what a relative candidate resolves against. It must be the run's
 * workspace, not the process directory: a coding agent passes `src/a.ts`
 * constantly, and resolving that against the sidecar's own directory would make
 * every ordinary path look external.
 */
export function checkContainment(candidate: string, roots: string[], base = process.cwd()): Containment {
  const resolved = realpathNearest(native.resolve(base, candidate))

  for (const root of roots) {
    if (contains(realpathNearest(native.resolve(base, root)), resolved)) {
      return { inside: true, resolved, root }
    }
  }

  return { inside: false, resolved }
}

/**
 * Basename globs for secret files that sit *inside* the workspace, where a
 * prefix blocklist cannot reach them: `.env`, `*.pem`, `id_rsa`. `*` and `?`
 * only - a path segment glob is enough and a full matcher would be more code
 * than the rule is worth.
 */
export function matchesDeniedBasename(target: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false
  const base = native.basename(target)
  return patterns.some((pattern) => globToRegex(pattern).test(base))
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`, IS_WINDOWS ? "i" : "")
}

/** Compact one-line rendering of arguments for the approval summary. */
export function summarizeArgs(args: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      parts.push(`${key}=${JSON.stringify(value.slice(0, 200))}`)
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      parts.push(`${key}=${String(value)}`)
    } else {
      parts.push(`${key}=<${Array.isArray(value) ? `array:${value.length}` : typeof value}>`)
    }
  }
  return parts.join(" ")
}
