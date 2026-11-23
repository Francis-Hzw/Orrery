import { assessRepository } from "./repoState"

/**
 * Auto-allow rules for `execute`. A rule receives argv - never a command string
 * - and returns the argv that should actually be spawned, which lets it inject
 * its own safety flags. Returning null means "not covered; ask"; returning
 * `{ refuse }` means the same thing but with the reason the user should see,
 * because "this repository configures a filter driver" is worth more than
 * "shell runs a command" on the approval card.
 */
export interface AutoAllowContext {
  /** Where the command would run. Always a workspace root, never the process directory. */
  cwd: string
  workspaceRoots: string[]
  /**
   * A directory we own and will never put a git hook in, used to disarm
   * `core.hooksPath`. Measured: git runs no hook when the path has none, and the
   * directory does not even have to exist - but naming it beats inventing one.
   */
  hooklessDir?: string
}

export type SanitizeResult = string[] | { refuse: string } | null

export interface AutoAllowRule {
  id: string
  sanitize(argv: string[], ctx: AutoAllowContext): SanitizeResult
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

/**
 * Flags that either write files, leave the machine, or run external helpers.
 *
 * `--filters` and the `--batch*` forms are here because they opt a nominally
 * read-only `cat-file` into the clean/smudge pipeline - the same pipeline a
 * repository's `.gitattributes` points at its own program. `--submodule` is here
 * because it pulls each submodule's configuration into what looks like one
 * read of this repository.
 */
const FORBIDDEN_ANYWHERE = [
  ...FORBIDDEN_GLOBALS,
  "--output",
  "--output-pipeline",
  "--ext-diff",
  "--textconv",
  "--filters",
  "--batch",
  "--batch-check",
  "--batch-all-objects",
  "--submodule",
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
 * `git` is not a safety boundary, its read-only subcommands are. Four things
 * make this narrower than "let git through":
 *
 * - mutating and network subcommands are absent (`push`, `reset`, `clean`,
 *   `checkout`, `fetch`, `pull`, `ls-remote`, `config`, `stash`, `worktree`),
 * - any flag that re-homes the repo, feeds it repo-controlled config, or opts
 *   into the filter pipeline is rejected,
 * - the spawned argv is not the argv that was asked for: `--no-pager` and
 *   `--no-ext-diff --no-textconv` are injected, plus `-c core.fsmonitor=false`
 *   and `-c core.hooksPath=<our empty dir>` - each of those two measured on this
 *   machine to stop a repository's own helper firing during `git status`,
 * - and the repository is preflighted, because a flag list cannot reach
 *   `[filter "x"] clean = …`: that runs inside an ordinary `git diff`. When the
 *   repo cannot be proved helper-free, the call is refused back to `ask` with
 *   what was found, rather than allowed on the strength of the subcommand name.
 */
export const gitReadOnlyRule: AutoAllowRule = {
  id: "git-read-only",

  sanitize(argv, ctx) {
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

    const repo = assessRepository(ctx.cwd)
    if (!repo.neutral) {
      return { refuse: `这个仓库的状态能让只读命令执行它自己的程序：${repo.reasons.join("；")}` }
    }

    const disarms = ["-c", "core.fsmonitor=false"]
    if (ctx.hooklessDir !== undefined) disarms.push("-c", `core.hooksPath=${ctx.hooklessDir}`)

    const perSubcommand = DIFF_FAMILY.includes(subcommand) ? ["--no-ext-diff", "--no-textconv"] : []
    return ["git", "--no-pager", ...disarms, subcommand, ...perSubcommand, ...rest]
  },
}

export const DEFAULT_AUTO_ALLOW: AutoAllowRule[] = [gitReadOnlyRule]
