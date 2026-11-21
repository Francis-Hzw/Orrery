import { z } from "zod"
import type { MoaBranchContent } from "@orrery/shared"
import type { MoaPanel } from "../moa/panel"
import type { ToolDefinition } from "./registry"

/**
 * Mixture of Agents, reached as a tool rather than as a graph mode.
 *
 * That choice matters: the lead decides *when* a question is worth several
 * models, so the cost is opt-in per question and the approval gates, the
 * checkpoint and the context store all keep working unchanged. A graph-level MoA
 * mode would have re-decided the whole run's shape before anyone knew what the
 * question needed.
 *
 * The risk floor is `read`, and it is defensible because the panel cannot be
 * pointed anywhere new: the lineup reuses the configured provider's key and base
 * URL and only swaps model ids, so no value in `ORRERY_MOA_REFERENCES` can
 * introduce a destination the user did not already approve by configuring a key.
 * Classifying this as `egress` would prompt the user on every consultation,
 * which trains them to click through prompts for something that stays inside
 * the endpoint they chose.
 */
export function createConsultPanelTool(panel: MoaPanel): ToolDefinition {
  return {
    name: "consult_panel",
    description: [
      "Ask several models the same question independently and get one merged answer, for a second opinion on a hard call.",
      "The panel has NO tools, no filesystem and no conversation history: it sees only what you write in `question`,",
      "so include the relevant code or error text yourself. Use it when you would otherwise guess between two designs,",
      "or when you suspect you are wrong about something subtle. Not for routine lookups.",
    ].join(" "),
    parameters: z.object({
      question: z
        .string()
        .min(20)
        .max(24_000)
        .describe("the whole task for the panel: the question plus any code or output it needs to see"),
    }),
    risk: { name: "consult_panel", floor: "read" },

    async execute(args, ctx) {
      const question = String(args.question ?? "")
      if (ctx.signal?.aborted) return { error: "the run was cancelled before the panel was asked" }

      /*
       * Progress goes onto the graph's custom stream via the writer LangGraph
       * gives the tool, which lead.ts turns into an AG-UI activity message.
       * `dispatchCustomEvent` was tried first and is a dead end in this
       * version: it resolves without error and streams nothing, because it ends
       * in an optional call to a handler langgraph never installs.
       *
       * Absent writer means the run did not ask for the custom mode, which is
       * normal - the consultation still works, it just reports nothing.
       */
      const onProgress = (content: MoaBranchContent): void => {
        ctx.writer?.(content)
      }

      const result = await panel.run(question, onProgress)

      if (result.usable === 0) {
        return {
          error: "no panellist produced a usable answer",
          branches: result.branches.map((branch) => ({ model: branch.profileId, error: branch.error })),
          hint: "the provider may be unavailable; answer from your own reasoning rather than retrying immediately",
        }
      }

      return {
        answer: result.answer,
        panel: result.branches.map((branch) => ({
          model: branch.profileId,
          ok: branch.ok,
          outputChars: branch.outputChars,
          ms: branch.ms,
          ...(branch.error ? { error: branch.error } : {}),
        })),
        mergedFrom: result.usable,
        // The seat that merged the rest, recorded with the same numbers it
        // reported live: a conversation reopened later has to show as many
        // seats as were asked for, and the progress events are not state.
        ...(result.aggregator
          ? {
              aggregator: {
                model: result.aggregator.profileId,
                outputChars: result.aggregator.outputChars,
                ms: result.aggregator.ms,
              },
            }
          : {}),
        // The aggregator had fewer inputs than seats: the user should know the
        // panel was partial rather than silently differing from what they set up.
        ...(result.usable < result.branches.length ? { partial: true } : {}),
      }
    },
  }
}
