import process from "node:process"
import { DEFAULT_GATES, type Gate, type RiskLevel } from "@orrery/shared"
import { tokenizeCommand } from "./argv"
import { checkContainment, matchesDeniedBasename, summarizeArgs } from "./paths"
import { DEFAULT_AUTO_ALLOW, type AutoAllowContext, type AutoAllowRule } from "./rules"

export const RISK_ORDER: Record<RiskLevel, number> = {
  read: 0,
  "workspace-write": 1,
  "outside-write": 2,
  execute: 3,
  egress: 4,
}

export function maxRisk(...levels: RiskLevel[]): RiskLevel {
  return levels.reduce((highest, level) => (RISK_ORDER[level] > RISK_ORDER[highest] ? level : highest))
}

export interface PermissionPolicy {
  /** Directories the current project owns. Writes inside them are auto. */
  workspaceRoots: string[]
  /**
   * What a relative path argument resolves against. Set by `invokeTool` from the
   * run context so it is always a workspace root, never the process directory.
   */
  cwd?: string
  /**
   * Paths that are refused outright regardless of level. This exists because
   * `read` is auto: content that is read becomes part of the next model request,
   * so a hard blocklist is the only thing that keeps known secret files out of
   * the conversation.
   */
  denyPathPrefixes?: string[]
  /** App-owned executable extensions remain readable but cannot be edited by tools. */
  denyWritePathPrefixes?: string[]
  /**
   * Basename globs for secrets that live inside the workspace, where prefixes
   * cannot help. Read is auto, so this is what keeps `.env` out of the model
   * request that follows.
   */
  denyPathBasenames?: string[]
  gates?: Partial<Record<RiskLevel, Gate>>
  /**
   * Narrow rules that may turn an `ask` at exactly `execute` into `auto`.
   * Anything that cannot be reduced to argv by a rule stays a prompt.
   */
  autoAllow?: AutoAllowRule[]
  /**
   * A directory the app owns and never puts a git hook in. Passed to the rules so
   * they can disarm a repository's `core.hooksPath` instead of refusing every
   * repo that uses husky or lefthook.
   */
  hooklessDir?: string
}

export interface Elevation {
  level: RiskLevel
  reason: string
}

export interface ToolRiskSpec {
  name: string
  /** The worst thing this tool can do. Declared by the tool, never inferred. */
  floor: RiskLevel
  /** Argument keys holding a filesystem path. */
  pathArgs?: string[]
  /** Argument keys holding a command line. Presence forces `execute`. */
  commandArgs?: string[]
  /** Argument keys holding a destination URL. Presence forces `egress`. */
  urlArgs?: string[]
  /** Raises above the floor for cases the generic rules cannot see. */
  elevate?: (args: Record<string, unknown>, policy: PermissionPolicy) => Elevation | null
}

export interface RiskDecision {
  level: RiskLevel
  gate: Gate
  reason: string
  summary: string
  /**
   * Present only when an auto-allow rule matched. It is the argv to spawn -
   * which is not necessarily the argv that was asked for, since rules inject
   * their own safety flags. Running the original string through a shell here
   * would undo the whole rule.
   */
  execArgv?: string[]
}

/**
 * Turns a call into a decision. Order matters: the blocklist is checked before
 * anything can be auto-allowed, and elevation only ever raises the level, so a
 * tool that declares `read` as its floor cannot be talked into a write.
 */
export function assess(
  spec: ToolRiskSpec | undefined,
  args: Record<string, unknown>,
  policy: PermissionPolicy,
): RiskDecision {
  if (!spec) {
    return {
      level: "execute",
      gate: "block",
      reason: "tool is not registered in this harness",
      summary: summarizeArgs(args),
    }
  }

  const reasons: string[] = []
  let level: RiskLevel = spec.floor
  let blocked = false
  let escapedRoots = false

  for (const key of spec.pathArgs ?? []) {
    const value = args[key]
    if (typeof value !== "string" || value.length === 0) continue

    const containment = checkContainment(value, policy.workspaceRoots, policy.cwd)

    const denied =
      (policy.denyPathPrefixes ?? []).some(
        (prefix) => checkContainment(containment.resolved, [prefix]).inside,
      ) || matchesDeniedBasename(containment.resolved, policy.denyPathBasenames ?? [])
      || (spec.floor !== 'read' && (policy.denyWritePathPrefixes ?? []).some(prefix => checkContainment(containment.resolved, [prefix]).inside))
    if (denied) {
      blocked = true
      reasons.push(`${key} matches a denied path rule`)
      continue
    }

    if (containment.inside) {
      reasons.push(`${key} resolves inside the workspace (${containment.root})`)
    } else if (spec.floor === "read") {
      reasons.push(`${key} reads outside the workspace; content becomes model context`)
    } else {
      level = maxRisk(level, "outside-write")
      escapedRoots = true
      reasons.push(`${key} resolves outside the workspace roots`)
    }
  }

  for (const key of spec.commandArgs ?? []) {
    if (typeof args[key] === "string" && args[key].length > 0) {
      level = maxRisk(level, "execute")
      reasons.push(`${key} runs a command`)
    }
  }

  for (const key of spec.urlArgs ?? []) {
    if (typeof args[key] === "string" && args[key].length > 0) {
      level = maxRisk(level, "egress")
      reasons.push(`${key} sends data off the machine`)
    }
  }

  const elevation = spec.elevate?.(args, policy)
  if (elevation) {
    level = maxRisk(level, elevation.level)
    reasons.push(elevation.reason)
  }

  let gate: Gate = blocked ? "block" : (policy.gates?.[level] ?? DEFAULT_GATES[level])
  let execArgv: string[] | undefined

  // Auto-allow is deliberately narrow. It only applies to a call that is at
  // `execute` and nothing more: a path that escaped the roots would make this
  // the back door that `-C <dir>` already is, and a tool whose declared floor is
  // not `execute` has no business matching a command rule.
  if (!blocked && !escapedRoots && gate === "ask" && level === "execute" && spec.floor === "execute") {
    const commandKey = (spec.commandArgs ?? []).find(
      (key) => typeof args[key] === "string" && (args[key] as string).length > 0,
    )
    const command = commandKey === undefined ? undefined : (args[commandKey] as string)
    const argv = command === undefined ? null : tokenizeCommand(command)

    if (argv) {
      const ctx: AutoAllowContext = {
        cwd: policy.cwd ?? process.cwd(),
        workspaceRoots: policy.workspaceRoots,
        ...(policy.hooklessDir === undefined ? {} : { hooklessDir: policy.hooklessDir }),
      }

      for (const rule of policy.autoAllow ?? DEFAULT_AUTO_ALLOW) {
        const sanitized = rule.sanitize(argv, ctx)
        if (sanitized === null) continue

        if (!Array.isArray(sanitized)) {
          // The rule recognised the command and refused it on grounds the argv
          // scan cannot see - repository state. That is still an `ask`, but the
          // reason has to reach the card: "shell runs a command" tells the user
          // nothing about the filter driver that would have executed.
          reasons.push(`${rule.id}: ${sanitized.refuse}`)
          break
        }

        gate = "auto"
        execArgv = sanitized
        reasons.push(`auto-allowed by rule "${rule.id}"`)
        break
      }
    }
  }

  return {
    level,
    gate,
    reason: reasons.join("; ") || `${spec.floor} by declaration`,
    summary: summarizeArgs(args),
    ...(execArgv ? { execArgv } : {}),
  }
}
