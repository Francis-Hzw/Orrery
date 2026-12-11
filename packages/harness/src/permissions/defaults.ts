import os from "node:os"
import path from "node:path"
import type { PermissionPolicy } from "./risk"

/**
 * Home-relative directories that hold credentials. These are prefixes, so they
 * cover whole trees: `.ssh` is not one file, it is keys plus known_hosts plus
 * whatever an agent leaves there.
 *
 * `.qoder-cn` is included because it holds this agent's own memory and
 * configuration; a harness that can read its own memory file can be steered by
 * anything it previously wrote down.
 */
export const DENY_HOME_RELATIVE_DIRS = [
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".docker",
  ".config/gh",
  ".qoder-cn",
  path.join("AppData", "Local", "Google", "Chrome", "User Data"),
  path.join("AppData", "Local", "Microsoft", "Edge", "User Data"),
  path.join("AppData", "Roaming", "Mozilla", "Firefox", "Profiles"),
]

/**
 * Basename globs, for secrets that live *inside* the workspace where prefixes
 * cannot reach. `.env` is the one that matters for a coding harness: it is in
 * the project, it is next to the code the agent is asked to change, and `read`
 * is auto.
 */
export const DENY_BASENAME_PATTERNS = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa",
  "id_ed25519",
  "credentials.json",
  "extensions.json",
  "extensions.json.*.tmp",
  "service-account.json",
  "*.tfstate",
  "cookies",
  "Login Data*",
]

export function denyPathPrefixes(homedir = os.homedir()): string[] {
  return DENY_HOME_RELATIVE_DIRS.map((relative) => path.resolve(homedir, relative))
}

export function denyPathBasenames(): string[] {
  return [...DENY_BASENAME_PATTERNS]
}

/**
 * The policy every run starts from: the caller only supplies the workspace
 * roots, and everything else is the conservative default. A tool that wants a
 * looser rule has to say so here rather than at its own call site.
 */
export function defaultPolicy(workspaceRoots: string[], homedir = os.homedir(), hooklessDir?: string): PermissionPolicy {
  return {
    workspaceRoots,
    denyPathPrefixes: denyPathPrefixes(homedir),
    denyPathBasenames: denyPathBasenames(),
    ...(hooklessDir === undefined ? {} : { hooklessDir }),
  }
}
