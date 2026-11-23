import fs from "node:fs"
import path from "node:path"

/**
 * The repository's own state as an input to the auto-allow decision.
 *
 * Risk was modelled as a property of (tool, resolved arguments), and for a tool
 * that spawns `git` that is not enough: a repository can carry `.gitattributes`
 * plus `[filter "x"] clean = …` and turn a *read-only* `git diff` into arbitrary
 * command execution. Measured on this machine (git 2.56), with every safety flag
 * our rule already injects in place:
 *
 * ```
 * git --no-pager diff --no-ext-diff --no-textconv -- f.txt                 -> ran the repo's filter
 * git --no-pager blame f.txt                                               -> ran the repo's filter
 * git status                    (core.fsmonitor=./fsm.sh)                  -> ran it
 * git status                    (core.hooksPath=<dir with post-index-change>) -> ran it
 * ```
 *
 * Two of those four are neutralisable by configuration *we* put on the command
 * line: `-c core.fsmonitor=false` and `-c core.hooksPath=<a directory with
 * nothing in it>` were each measured to stop their helper firing, and the
 * sentinel does not even have to exist. Clean and smudge filters are not - the
 * driver names come from the repository, and overriding only one side of the pair
 * was measured to change nothing. So this file answers one question - can a
 * repository-controlled program run during the command we are about to allow? -
 * and reads only what it has to.
 *
 * **What it does not look at, and why.** git also honours `.gitattributes` files
 * in subdirectories, and following that means walking the tree. The walk was
 * measured away before it was written: a cap that fires in an ordinary repository
 * turns `git status` into a prompt *everywhere*, and the documented human
 * response to that is to switch the guard off - which is a worse outcome than the
 * hole. So only the two files git itself calls authoritative are read, plus the
 * repository's config. The residual, stated plainly: a deep `.gitattributes`
 * naming a driver defined **only in the user's global config** is not caught. A
 * repository that defines its own driver - the case an untrusted clone actually
 * is - is caught, because that definition lives in the config read here.
 *
 * Nothing here spawns anything. A preflight that runs the tool it is guarding is
 * not a guard.
 */

/**
 * Attribute macros that name an external program. `merge=` is deliberately
 * absent: merge drivers run during a merge, and no merge subcommand is in the
 * read-only allowlist.
 */
const HELPER_ATTRIBUTES = ["filter=", "diff=", "textconv="]

export interface RepoAssessment {
  /** True when no repository-controlled helper can run during a read-only command. */
  neutral: boolean
  /** Why not, as words for the approval card. Empty when neutral. */
  reasons: string[]
}

const NEUTRAL: RepoAssessment = { neutral: true, reasons: [] }

interface GitLocation {
  /** The directory holding `config` - the common dir for a linked worktree. */
  configDir: string
  /** Where the attributes apply from. */
  workTree: string
  /** How to name what was found in a refusal. */
  describe: string
}

/**
 * Find the repository a command would operate on, the way git does: walk up.
 *
 * A `.git` *file* is git's own redirect (`gitdir: …`, used by worktrees and
 * submodules), and a linked worktree keeps its config in the **common** directory
 * rather than its own. Both hops are followed, because reading the config that is
 * not in effect is how a preflight passes on a repository that will then execute
 * something.
 *
 * It is not an error for the repository to live above the workspace - opening a
 * package out of a monorepo is normal - so no location check is applied here.
 */
function locate(cwd: string): GitLocation | null {
  let current = path.resolve(cwd)

  for (;;) {
    const dotGit = path.join(current, ".git")
    let stats: fs.Stats | null = null

    try {
      stats = fs.lstatSync(dotGit)
    } catch {
      stats = null
    }

    if (stats?.isDirectory()) return { configDir: dotGit, workTree: current, describe: dotGit }

    if (stats?.isFile()) {
      let target: string | undefined
      try {
        target = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1]?.trim()
      } catch {
        return { configDir: dotGit, workTree: current, describe: dotGit }
      }

      if (target === undefined) return { configDir: dotGit, workTree: current, describe: dotGit }

      const gitDir = path.resolve(current, target)
      return { configDir: commonDir(gitDir), workTree: current, describe: `${dotGit} -> ${gitDir}` }
    }

    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** A linked worktree's `commondir` file names the directory that holds `config`. */
function commonDir(gitDir: string): string {
  try {
    const relative = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim()
    if (relative.length > 0) return path.resolve(gitDir, relative)
  } catch {
    // No `commondir`: an ordinary repository.
  }

  return gitDir
}

/**
 * The config sections and keys that mean "a program may run".
 *
 * A text scan rather than a git-config parser: it only has to fail closed, so any
 * shape it cannot interpret is dangerous by construction. Keys git lets us disarm
 * ourselves (`core.pager`, `core.fsmonitor`, `core.hooksPath`) are not reasons to
 * refuse - refusing them would cost a prompt in nearly every real repository and
 * buy nothing, because the argv we build already overrides them.
 */
function dangerousConfigKeys(text: string): string[] {
  const found: string[] = []

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue

    // git's own shape is `[section "subsection"]`, subsection optional - a regex
    // that expects them the other way round matches nothing, which for a
    // fail-closed scanner is the worst failure it can have: it reads as "clean".
    const header = /^\[([^\s"\]]+)(?:\s+"([^"]+)")?\]$/.exec(line)
    if (header) {
      const section = (header[1] ?? "").toLowerCase()
      const subsection = (header[2] ?? "").toLowerCase()

      if (section === "include" || section === "includeif") found.push("配置里有 include/includeIf：还会拉进预检看不到的文件")
      if (section === "filter" || section === "diff") found.push(`配置里有 [${subsection || section}] 段：driver 由仓库定义，无法中和`)
      continue
    }

    const key = /^([^\s=]+)\s*=/.exec(line)?.[1]?.toLowerCase()
    if (key === "attributesfile") found.push("core.attributesFile 把属性文件指到了别处，预检读不到真正生效的那份")
  }

  return found
}

function attributeFileHits(file: string, label: string): string[] {
  let text: string
  try {
    if (!fs.existsSync(file)) return []
    text = fs.readFileSync(file, "utf8")
  } catch {
    return [`读不到 ${file}，预检不能假定它干净`]
  }

  const hits: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue

    if (HELPER_ATTRIBUTES.some((needle) => trimmed.includes(needle))) {
      hits.push(`${label}：${trimmed.slice(0, 72)}`)
    }
  }

  return hits
}

/**
 * Can the repository at `cwd` run something of its own during a read-only git
 * command? "Cannot tell" is answered as "yes, it can": the cost is one approval
 * click, and the alternative is a silent execution path.
 */
export function assessRepository(cwd: string): RepoAssessment {
  const location = locate(cwd)
  if (location === null) return NEUTRAL

  const configFile = path.join(location.configDir, "config")
  let config: string
  try {
    config = fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : ""
  } catch {
    return { neutral: false, reasons: [`读不到 ${configFile}，预检不能假定它干净`] }
  }

  const reasons = [
    ...dangerousConfigKeys(config),
    ...attributeFileHits(path.join(location.workTree, ".gitattributes"), path.join(location.workTree, ".gitattributes")),
    ...attributeFileHits(path.join(location.configDir, "info", "attributes"), ".git/info/attributes"),
  ]

  if (reasons.length === 0) return NEUTRAL
  return { neutral: false, reasons: [...new Set(reasons)] }
}
