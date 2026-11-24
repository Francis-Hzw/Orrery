import type { BaseMessage } from "@langchain/core/messages"
import { renderForModel } from "./offload"
import type { CoverageLedger } from "./coverage"
import type { Distiller } from "./distiller"
import { LEAD_PRODUCER } from "./store"
import type { ContextStore } from "./store"
import { log } from "../logger"

/**
 * The one place a model's view of its history is built, and the one place that
 * publishes what that view left visible.
 *
 * It lives here rather than beside the lead runtime because it has two callers that
 * must not drift: the lead's prompt and an expert's. The write guard asks "what was
 * this agent shown" (§9.4), and the answer is only worth having if it comes from the
 * same computation that made the prompt - so an agent that builds its own prompt
 * without this function has no record to be refused against, and its writes are
 * unguarded rather than safe.
 */

export interface LeadContext {
  store: ContextStore
  /** The run's workspace; the view canonicalises relative paths against it. */
  cwd: string
  thresholdTokens?: number
  liveWindow?: number
  protectNewestPerSubject?: boolean
  /**
   * Whether an expert's view may evict too. Absent means no, and the expert path is the
   * only reader of this - the lead's own view has always been allowed to offload.
   */
  agentOffload?: boolean
  /**
   * Upgrades index entries from byte-counts to judgement. Optional because the
   * view is correct without it - a mechanical summary is a dull entry, not a
   * broken run.
   */
  distiller?: Distiller
  /**
   * Receives what each render left in front of the model, so `write_file` can
   * refuse a whole-file overwrite built from a partial view. Optional because a
   * harness without one has no guard there rather than a wrong one.
   */
  coverage?: CoverageLedger
}

/** Whose view one render is, and what its bookkeeping has to be attributable to. */
export interface ViewScope {
  /**
   * The conversation this view belongs to: the store's key and the first half of the
   * ledger's viewer key. An expert's own checkpoint thread (`<conversation>#<agent>`)
   * is deliberately *not* used here - the conclusions and the coverage must land on the
   * conversation that holds the file, or the writer can never be matched to its reading.
   */
  conversationId: string
  /** Which agent within it, so one agent's reading cannot license another's overwrite. */
  agentId?: string
  /** Recorded on the store events so a metric names the run that caused it. */
  runId: string
  /**
   * Leave every body verbatim: nothing is replaced, nothing is stored as a conclusion.
   *
   * The view is still run, because the coverage answer is wanted; only the eviction is
   * switched off. Used by experts today - a hop is short and bounded, and deciding to
   * evict an expert's reads is a separate choice from deciding whether it may overwrite
   * a file it has seen.
   */
  verbatim?: boolean
}

/**
 * Renders a message list into what a model is shown, and publishes what is left there.
 *
 * Returns the messages to send, which is the input list itself when nothing moved.
 */
export function applyContextView(
  context: LeadContext,
  messages: BaseMessage[],
  scope: ViewScope,
): BaseMessage[] {
  const report = renderForModel(messages, context.store, {
    threadId: scope.conversationId,
    runId: scope.runId,
    cwd: context.cwd,
    thresholdTokens: context.thresholdTokens,
    liveWindow: context.liveWindow,
    protectNewestPerSubject: context.protectNewestPerSubject,
    // Derived here rather than passed in: it is the same fact the ledger already keys
    // on (which agent's view this is), and letting two spellings of it exist is how the
    // index and the write guard would start disagreeing about who read a file.
    producer: scope.agentId ?? LEAD_PRODUCER,
    ...(scope.verbatim === undefined ? {} : { verbatim: scope.verbatim }),
  })

  // The view has no business calling a model, so it names what needs
  // judgement and this - the thing that owns the run - decides to spend it.
  // Whose view it was travels with the request: the spend is charged to the
  // agent that ordered it, which is the only version of the number anyone can
  // act on (turn one knob off, not "the conversation").
  context.distiller?.enqueue(scope.conversationId, report.distillPending, {
    runId: scope.runId,
    producer: scope.agentId ?? LEAD_PRODUCER,
  })

  // Published every render, not only a render that offloaded something:
  // the write guard asks "what was this model shown last time", and an
  // answer that lags a turn behind the prompt is an answer about a
  // conversation the agent is not in.
  context.coverage?.publish(
    {
      conversationId: scope.conversationId,
      ...(scope.agentId === undefined ? {} : { agentId: scope.agentId }),
    },
    report.coverage,
  )

  // Only when something actually moved: this runs before every model
  // call, and a line per call for a conversation that needs no offload
  // would bury the runs that do.
  if (report.replaced > 0 || report.duplicates > 0 || report.dereferences > 0 || report.blindWrites > 0) {
    log.info("context view", {
      conversationId: scope.conversationId,
      ...(scope.agentId === undefined ? {} : { agentId: scope.agentId }),
      replaced: report.replaced,
      newConclusions: report.offloaded,
      tokensSaved: report.tokensSaved,
      duplicates: report.duplicates,
      dereferences: report.dereferences,
      blindWrites: report.blindWrites,
      distillPending: report.distillPending.length,
    })
  }

  return report.messages
}
