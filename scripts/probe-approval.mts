import type { ApprovalRequest } from "../packages/shared/src/permissions"

/**
 * Both probes answer approvals themselves, because a probe that stops at the
 * first gate proves nothing. Answering *blindly* is what went wrong: a MoA probe
 * run approved two `outside-write` calls and left files at C:\tmp, outside the
 * fixture workspace it was supposed to be confined to.
 *
 * So the probes answer the way a careful operator would: allow what the fixture
 * can justify, refuse anything that reaches outside it. Nothing here is watched,
 * and "nobody watching" is an argument for refusing, not for approving.
 */
export function answerApproval(interrupt: { metadata?: unknown }): {
  outcome: "allow"
} | {
  outcome: "deny"
  note: string
} {
  const request = (interrupt.metadata ?? {}) as Partial<ApprovalRequest>

  if (request.level === "outside-write") {
    return {
      outcome: "deny",
      note: "probe policy: nothing may be written outside its own fixture workspace",
    }
  }

  return { outcome: "allow" }
}
