import type { BaseMessage } from "@langchain/core/messages"
import { resolveContextPolicy, type ContextProfiles } from "./policy"
import { taskMemoryMessage } from "./memory"
import { renderForModel } from "./offload"
import type { CoverageLedger } from "./coverage"
import type { Distiller } from "./distiller"
import { LEAD_PRODUCER } from "./store"
import type { ContextStore } from "./store"
import { log } from "../logger"
import { contentHash, estimateMessagesTokens } from "./tokens"
import { archiveOlderTurns, ContextBudgetExceeded } from "./budget"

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
  contextWindowTokens?: number
  responseReserveTokens?: number
  profiles?: ContextProfiles
  agentModels?: Record<string, string>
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
  /** System prompt and actual bound tool schemas, charged outside the history. */
  promptOverheadTokens?: number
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
  const started = performance.now()
  const producer = scope.agentId ?? LEAD_PRODUCER
  const modelKey = context.agentModels?.[producer]
  const policy = resolveContextPolicy(context, producer, modelKey)
  const previous = context.store.latestView(scope.conversationId, producer)
  if (modelKey && previous?.modelKey === modelKey && previous.messageCount && previous.rawAfterTokens) {
    const tail = messages[previous.messageCount - 1]
    const response = messages[previous.messageCount] as BaseMessage & { usage_metadata?: { input_tokens?: number } } | undefined
    if (tail && contentHash(JSON.stringify([tail.id, tail.content])) === previous.tailHash && response?.getType() === "ai") {
      context.store.calibrate(modelKey, contentHash(JSON.stringify([scope.conversationId, producer,
        response.id ?? contentHash(JSON.stringify([previous.messageCount, response.content]))])),
        previous.rawAfterTokens, response.usage_metadata?.input_tokens ?? 0)
    }
  }
  const scale = modelKey ? context.store.calibration(modelKey).factor : 1
  const window = policy.contextWindowTokens
  const reserve = policy.responseReserveTokens
  const inputBudget = Math.max(0, Math.floor(window * 0.9) - reserve)
  const memory = taskMemoryMessage(context.store, scope.conversationId, producer, messages)
  const overhead = (scope.promptOverheadTokens ?? 0) + (memory ? estimateMessagesTokens([memory]) : 0)
  const available = Math.max(0, Math.floor(inputBudget / scale) - overhead)
  const reasons: string[] = []
  const options = {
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
  }
  let report = renderForModel(messages, context.store, options)
  if (report.replaced > 0) reasons.push("常规搬出旧工具结果")
  if (estimateMessagesTokens(report.messages) > available && !scope.verbatim) {
    reasons.push("输入预算压力：搬出旧结果")
    report = renderForModel(messages, context.store, { ...options, maxViewTokens: available })
    if (estimateMessagesTokens(report.messages) > available) {
      reasons.push("输入预算压力：存档旧助手交换")
      const knownFiles = report.coverage
      const archived = archiveOlderTurns(messages, context.store, {
        threadId: scope.conversationId, producer: scope.agentId ?? LEAD_PRODUCER, available,
      })
      report = renderForModel(archived, context.store, { ...options, maxViewTokens: available, recordObservationEvents: false })
      // "Removed" is a known empty view, never the permissive "unknown" state.
      for (const subject of knownFiles.keys()) {
        if (!report.coverage.has(subject)) report.coverage.set(subject, { whole: false, windows: [] })
      }
    }
  }
  const estimated = estimateMessagesTokens(report.messages)
  const before = Math.ceil((estimateMessagesTokens(messages) + overhead) * scale)
  const after = Math.ceil((estimated + overhead) * scale)
  if (reasons.length === 0) reasons.push(scope.verbatim ? "专家保留原文" : "预算充足：保留当前内容")
  context.store.publishView(scope.conversationId, {
    producer: scope.agentId ?? LEAD_PRODUCER,
    beforeTokens: before, afterTokens: after, reductionTokens: Math.max(0, before - after),
    contextWindowTokens: window, responseReserveTokens: reserve, inputBudgetTokens: inputBudget,
    overBudget: after > inputBudget,
    ...(modelKey ? { modelKey } : {}), estimateScale: scale, rawAfterTokens: estimated + overhead,
    messageCount: messages.length, tailHash: contentHash(JSON.stringify([messages.at(-1)?.id, messages.at(-1)?.content])),
    durationMs: Math.round((performance.now() - started) * 100) / 100, reasons,
    items: report.decisions,
  })
  if (after > inputBudget) throw new ContextBudgetExceeded(after, inputBudget)

  // The view has no business calling a model, so it names what needs
  // judgement and this - the thing that owns the run - decides to spend it.
  // Whose view it was travels with the request: the spend is charged to the
  // agent that ordered it, which is the only version of the number anyone can
  // act on (turn one knob off, not "the conversation").
  const promptKey = contentHash(JSON.stringify([scope.runId, scope.agentId, messages.length,
    messages.at(-1)?.id, messages.at(-1)?.content]))
  const reusable = context.distiller ? [...new Set(report.distillPending)].filter((id) =>
    context.store.noteIndexUse(scope.conversationId, id, scope.runId, promptKey) >= 2) : []
  context.distiller?.enqueue(scope.conversationId, reusable, {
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

  return memory ? [memory, ...report.messages] : report.messages
}
