import { AbstractAgent } from "@ag-ui/client"
import { EventType } from "@ag-ui/core"
import type { BaseEvent, RunAgentInput } from "@ag-ui/core"
import { Observable } from "rxjs"
import { toAguiEvents, type ModelEvent } from "../agui/translate"
import type { ResumePoints } from "../server/resume-points"
import type { LiveRuns } from "../server/live-runs"
import type { LeadRuntime } from "../graph/lead"

/**
 * The lead agent speaks AG-UI and knows nothing about LangGraph: it hands a
 * normalized request to an injected runtime and translates whatever comes back.
 * That seam is what lets the whole event path be tested without a model or a
 * network, and it is the seam MoA will be hung off later.
 */
export class LeadAgent extends AbstractAgent {
  private controller: AbortController | null = null

  constructor(
    private runtime: LeadRuntime,
    /** Armed by the sidebar's time-travel action; read once per run. */
    private resumePoints?: ResumePoints,
    /** Which threads are mid-run, so deleting one can stop it first. */
    private liveRuns?: LiveRuns,
  ) {
    super({ description: "Orrery lead coding agent: DeepSeek with file and shell tools." })
  }

  /**
   * The CopilotKit runtime clones the agent for every request, and
   * `AbstractAgent.clone()` does not carry constructor parameter properties
   * over - so without this the clone runs with `runtime === undefined`. Unit
   * tests that call the original object never see it; only the HTTP path does.
   *
   * Every property added to the constructor has to be re-attached here, which is
   * why this comment names the rule rather than one field.
   */
  override clone(): LeadAgent {
    const copy = super.clone() as LeadAgent
    copy.runtime = this.runtime
    copy.resumePoints = this.resumePoints
    copy.liveRuns = this.liveRuns
    return copy
  }

  override run(input: RunAgentInput): Observable<BaseEvent> {
    const ids = { threadId: input.threadId, runId: input.runId }
    const controller = new AbortController()
    this.controller = controller

    return new Observable<BaseEvent>((subscriber) => {
      // Registered on subscribe, not in `run`: an observable that is created and
      // never subscribed would otherwise hold a run nobody can end, and a delete
      // would then wait out its grace on something that never started.
      const run = this.liveRuns?.begin(input.threadId, controller)

      void (async () => {
        let emitted = false
        try {
          for await (const event of toAguiEvents(this.source(input, ids.threadId, controller), ids)) {
            if (controller.signal.aborted) return
            emitted = true
            subscriber.next(event)
          }
        } catch (error) {
          // A failure before the first event would leave the client holding a
          // run that never started, so open the lifecycle before closing it.
          // `interrupt()` also propagates as a thrown GraphBubbleUp, but it is
          // raised inside the graph and converted to a paused run long before
          // it could reach here.
          if (!emitted) subscriber.next({ type: EventType.RUN_STARTED, ...ids })
          subscriber.next({
            type: EventType.RUN_ERROR,
            message: error instanceof Error ? error.message : String(error),
          })
        } finally {
          // Ends the registration only now, with the graph stream finished: the
          // teardown below fires the moment the client unsubscribes, which is a
          // request to stop, not proof that it stopped. A delete waits on this,
          // and being told too early is the race it is waiting to close.
          run?.end()
          // Returning early on an abort must still settle the subscriber, or
          // the caller waits forever for a run that already stopped.
          subscriber.complete()
        }
      })()

      return () => {
        controller.abort()
        if (this.controller === controller) this.controller = null
      }
    })
  }

  /** The UI's stop button lands here; the graph needs to hear it, not just the subscriber. */
  override abortRun(): void {
    super.abortRun()
    this.controller?.abort()
  }

  private async *source(
    input: RunAgentInput,
    threadId: string,
    controller: AbortController,
  ): AsyncGenerator<ModelEvent> {
    const resume = resumeValue(input)
    const prompt = lastUserText(input)

    if (resume === undefined && prompt.length === 0) {
      yield { kind: "text", delta: "(no user message in this run)" }
      return
    }

    yield* this.runtime({
      prompt,
      threadId,
      signal: controller.signal,
      ...(resume === undefined ? {} : { resume }),
      // Only a fresh turn consumes the fork point. A resumed approval is
      // continuing a run that already chose where to start, and re-anchoring it
      // mid-interrupt would resume a different checkpoint than the one that
      // paused - so the point stays armed for the next real message.
      ...(resume === undefined ? takeResumePoint(this.resumePoints, threadId) : {}),
    })
  }
}

/**
 * Reads the armed fork point, if any, and clears it. Spreading an empty object
 * when there is none keeps `checkpointId` genuinely absent from the request
 * rather than present-and-undefined, which the graph would read as a directive.
 */
function takeResumePoint(points: ResumePoints | undefined, threadId: string): { checkpointId?: string } {
  const checkpointId = points?.take(threadId)
  return checkpointId === undefined ? {} : { checkpointId }
}

/**
 * AG-UI resumes by starting a new run whose input carries `resume` entries;
 * LangGraph resumes by feeding a value back to the paused `interrupt()`. This
 * is the seam between them. A dismissal is a denial, not a silent allow.
 *
 * **The answers are keyed by interrupt id, deliberately.** A bare resume value is
 * delivered to *every* pending interrupt in the same step - measured on this
 * machine with two parallel experts paused, where one "allow" for a
 * `workspace-write` also answered an `outside-write` the operator never saw. With a
 * team, several approvals can be open at once, so the map form is the only one that
 * keeps "anything not explicitly allowed is a denial" true.
 *
 * An entry with no `interruptId` is dropped rather than applied: without an id there
 * is no way to know which question it answers, and guessing is what broadcasts a
 * yes. If nothing is keyed, the run stays paused instead.
 */
export function resumeValue(input: RunAgentInput): unknown | undefined {
  const entries = input.resume ?? []
  if (entries.length === 0) return undefined

  const answers: Record<string, unknown> = {}
  const unkeyed: unknown[] = []

  for (const entry of entries) {
    const interruptId = (entry as { interruptId?: unknown }).interruptId
    const decision =
      entry.status === "resolved" ? entry.payload : { outcome: "deny", note: "user dismissed the approval prompt" }

    if (typeof interruptId === "string" && interruptId.length > 0) answers[interruptId] = decision
    else unkeyed.push(decision)
  }

  if (Object.keys(answers).length > 0) return answers

  /*
   * One answer with no id is safe to deliver: a bare value only becomes dangerous
   * when several interrupts are pending, and strict resume refuses that case rather
   * than broadcasting it. Several id-less answers are a different matter - there is
   * no way to know which question each one is for, so they are dropped and the run
   * stays paused instead of guessing. Silent guessing is what let one click authorise
   * writes nobody read.
   */
  return unkeyed.length === 1 ? unkeyed[0] : undefined
}

/**
 * Only the newest user turn is forwarded. History belongs to the checkpointer
 * (A4), not to this call: replaying the transcript would mean rebuilding
 * assistant `tool_calls` and their matching tool results, and a mismatched pair
 * is an API error rather than a bug anyone would notice.
 */
function lastUserText(input: RunAgentInput): string {
  for (let i = input.messages.length - 1; i >= 0; i -= 1) {
    const message = input.messages[i]
    if (message?.role === "user" && typeof message.content === "string") return message.content
  }
  return ""
}
