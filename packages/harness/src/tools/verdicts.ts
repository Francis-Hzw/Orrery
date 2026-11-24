import { z } from "zod"
import { findingVerdictSchema, type FindingVerdict } from "@orrery/shared"
import { findingAddress } from "../team/review"
import type { FindingsLedger } from "./findings"
import type { ToolContext, ToolDefinition } from "./registry"

/**
 * The author's answer to a review: this line was adopted, or this line was rejected and
 * here is why.
 *
 * S5e's whole claim is that "the lead re-checked the findings" becomes something the
 * harness can look at instead of something the lead says. A tool is the only shape that
 * does that: the author's prose could claim adjudication it did not perform, while these
 * arguments either name a finding the gate delivered or they are refused as unmatched.
 *
 * Deliberately **not** in `AGENT_CAPABILITIES`: this is the author's channel, not a
 * capability. An expert that can grade a review it never received would turn the gate into
 * a second reviewer with no artifact to look at, and `expertRegistry` refuses names outside
 * that list, so the exclusion is structural rather than a policy in a prompt.
 */
export function createRespondFindingsTool(ledger: FindingsLedger): ToolDefinition {
  return {
    name: "respond_findings",
    description:
      "Answer the delivery gate's findings, one per line you were shown. For each: the file and line exactly as the finding named them, your verdict (adopt = you changed it or will, reject = you disagree), and the reason. Findings you do not answer are reported as 未表态; answering a line nobody flagged does not count.",
    parameters: z.object({
      verdicts: z.array(findingVerdictSchema).min(1).max(20),
    }),
    // Same reason as `report_findings`: an opinion travels without a permission ask, or
    // the gate would pause on the author's sentence instead of the author's file writes.
    risk: { name: "respond_findings", floor: "read" },

    async execute(args, ctx) {
      const conversationId = ctx.conversationId ?? ctx.threadId ?? ""
      const submitted = (args.verdicts ?? []) as FindingVerdict[]
      const scope = { cwd: ctx.cwd, workspaceRoots: ctx.policy.workspaceRoots }

      const claimed = ledger.claim(
        conversationId,
        submitted.map((verdict) => ({
          address: findingAddress(verdict.file, verdict.line, scope),
          verdict: verdict.verdict,
        })),
      )
      const stillOwed = ledger.owedAddresses(conversationId)

      return {
        recorded: claimed.matched,
        // Named rather than dropped: an author that invented an address needs to know its
        // answer did not land, or it will believe it closed something it did not.
        unmatched: claimed.unmatched,
        remaining: stillOwed.length,
        hint:
          stillOwed.length > 0
            ? `还有 ${stillOwed.length} 条没表态。其中 blocker 会被记为"未表态"随交付一起呈现。`
            : "全部已表态。",
      }
    },
  }
}
