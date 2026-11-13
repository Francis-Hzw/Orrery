/**
 * Auto-allow rules for `execute`. A rule receives argv - never a command string
 * - and returns the argv that should actually be spawned, which lets it inject
 * its own safety flags. Returning null means "not covered; ask".
 */
export interface AutoAllowRule {
  id: string
  sanitize(argv: string[]): string[] | null
}

/** Global options that move the operation elsewhere or inject configuration. */
const FORBIDDEN_GLOBALS = [
  "-C",
  "--git-dir",
  "--work-tree",
  "--exec-path",
  "-c",
  "--config-env",
  "--namespace",
  "--super-prefix",
  "-P",
  "--paginate",
]

/** Flags that either write files, leave the machine, or run external helpers. */
const FORBIDDEN_ANYWHERE = [
  ...FORBIDDEN_GLOBALS,
  "--output",
  "--output-pipeline",
  "--ext-diff",
  "--textconv",
  "--recurse-submodules",
  "--exec",
  "--open-files-in-pager",
]

const GIT_READ_ONLY = [
  "status",
  "diff",
  "log",
  "show",
  "blame",
  "grep",
  "ls-files",
  "ls-tree",
  "cat-file",
  "rev-parse",
  "rev-list",
  "describe",
  "merge-base",
  "shortlog",
  "reflog",
  "check-ignore",
  "name-rev",
  "for-each-ref",
]

/**
 * Subcommands whose patch output can be routed through repo-configured helpers.
 * Every entry here must also be in GIT_READ_ONLY, or the branch is unreachable:
 * `whatchanged` and `format-diff` were listed and are not, and `format-diff`
 * stays out on purpose because it writes .patch files unless told otherwise.
 */
const DIFF_FAMILY = ["diff", "log", "show"]

function flagOf(token: string): string {
  return token.startsWith("-") ? token.split("=")[0] as string : token
}

function isForbidden(token: string, list: string[]): boolean {
  return list.includes(flagOf(token))
}

/**
 * `git` is not a safety boundary, its read-only subcommands are. Three things
 * make this narrower than "let git through":
 *
 * - mutating and network subcommands are absent (`push`, `reset`, `clean`,
 *   `checkout`, `fetch`, `pull`, `ls-remote`, `config`, `stash`, `worktree`),
 * - any flag that re-homes the repo or feeds it repo-controlled config is
 *   rejected, because `.git/config` can set `core.pager`, `diff.external` and
 *   textconv helpers that execute during what looks like a read,
 * - `--no-pager` is always injected, and `--no-ext-diff --no-textconv` for the
 *   diff family, so the spawned argv is not the argv the model asked for.
 */
export const gitReadOnlyRule: AutoAllowRule = {
  id: "git-read-only",

  sanitize(argv) {
    const program = argv[0]?.toLowerCase().replace(/\.exe$/, "")
    if (program !== "git" || argv.length < 2) return null

    let subcommand: string | undefined
    const rest: string[] = []
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i] as string

      if (subcommand === undefined) {
        if (!token.startsWith("-")) {
          subcommand = token
          continue
        }
        // Options before the subcommand are git's own. Every one that takes a
        // separate value is forbidden, so an unknown option here cannot be told
        // apart from an argument-stealing one - ask rather than guess.
        if (isForbidden(token, FORBIDDEN_GLOBALS) || token !== "--no-pager") return null
        continue
      }

      // Everything after the subcommand belongs to it and is passed through
      // unchanged; dropping it would silently rewrite what was asked for.
      rest.push(token)
    }

    if (!subcommand || !GIT_READ_ONLY.includes(subcommand)) return null
    for (const token of argv) if (isForbidden(token, FORBIDDEN_ANYWHERE)) return null

    const injected = DIFF_FAMILY.includes(subcommand) ? ["--no-ext-diff", "--no-textconv"] : []
    return ["git", "--no-pager", subcommand, ...injected, ...rest]
  },
}

export const DEFAULT_AUTO_ALLOW: AutoAllowRule[] = [gitReadOnlyRule]
