import { DEFAULT_GATES, type Gate, type RiskLevel } from "@orrery/shared"
import { checkContainment, summarizeArgs } from "./paths"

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
   * Paths that are refused outright regardless of level. This exists because
   * `read` is auto: content that is read becomes part of the next model request,
   * so a hard blocklist is the only thing that keeps known secret files out of
   * the conversation.
   */
  denyPathPrefixes?: string[]
  gates?: Partial<Record<RiskLevel, Gate>>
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

  for (const key of spec.pathArgs ?? []) {
    const value = args[key]
    if (typeof value !== "string" || value.length === 0) continue

    const denied = (policy.denyPathPrefixes ?? []).some(
      (prefix) => checkContainment(value, [prefix]).inside,
    )
    if (denied) {
      blocked = true
      reasons.push(`${key} matches a denied path prefix`)
      continue
    }

    const containment = checkContainment(value, policy.workspaceRoots)
    if (containment.inside) {
      reasons.push(`${key} resolves inside the workspace (${containment.root})`)
    } else if (spec.floor === "read") {
      reasons.push(`${key} reads outside the workspace; content becomes model context`)
    } else {
      level = maxRisk(level, "outside-write")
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

  const gate: Gate = blocked ? "block" : (policy.gates?.[level] ?? DEFAULT_GATES[level])

  return { level, gate, reason: reasons.join("; ") || `${spec.floor} by declaration`, summary: summarizeArgs(args) }
}
