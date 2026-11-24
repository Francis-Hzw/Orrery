/**
 * Risk is a property of the (tool, arguments) pair, never of the tool name.
 * `write_file` aimed inside the workspace and the same call aimed at
 * `C:\Users\me` are different operations, so classification happens after path
 * resolution and an unclassifiable call falls to the strictest applicable level.
 */
export const RISK_LEVELS = ["read", "workspace-write", "outside-write", "execute", "egress"] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]

export const GATES = ["auto", "ask", "block"] as const
export type Gate = (typeof GATES)[number]

/** Everything the approval UI needs to ask a question the user can answer. */
export interface ApprovalRequest {
  callId: string
  toolName: string
  level: RiskLevel
  gate: Gate
  /** Why this call landed here, e.g. "resolves outside the workspace roots". */
  reason: string
  /** The effect in one line: resolved path, command line, or destination URL. */
  summary: string
  /**
   * What would actually change, when the tool can say: a line diff, a created
   * file, a count. The summary names the target; this shows the consequence, and
   * it is the difference between approving an edit and approving a guess.
   */
  preview?: string
  /** Full arguments, shown rather than a digest so approval is never blind. */
  args: Record<string, unknown>
  /**
   * Which agent is asking, when the conversation has more than one.
   *
   * Absent means the lead - and the card must stay silent rather than print "lead",
   * because a permission display that asserts who is speaking on the basis of nothing
   * happening to be set is how an expert's request ends up looking like the user's own
   * agent asking for it. An expert's write approval is a different question from the
   * lead's: the person is being asked to let *another model* touch their disk.
   */
  agent?: string
}

export type ApprovalDecision = { outcome: "allow" } | { outcome: "deny"; note?: string }

/**
 * Default gates. `workspace-write` is auto because a coding harness that asks
 * on every file edit is unusable, and the blast radius is already bounded by the
 * workspace roots; everything that leaves that boundary or the machine asks.
 */
export const DEFAULT_GATES: Record<RiskLevel, Gate> = {
  read: "auto",
  "workspace-write": "auto",
  "outside-write": "ask",
  execute: "ask",
  egress: "ask",
}
