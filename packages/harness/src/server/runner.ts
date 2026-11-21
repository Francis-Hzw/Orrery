import { Observable } from "rxjs"
import { EventType } from "@ag-ui/core"
import type { BaseEvent, Interrupt, Message } from "@ag-ui/core"
import {
  AgentRunner,
  InMemoryAgentRunner,
  type AgentRunnerConnectRequest,
  type AgentRunnerIsRunningRequest,
  type AgentRunnerRunRequest,
  type AgentRunnerStopRequest,
} from "@copilotkit/runtime/v2"

/**
 * What a conversation looks like from the durable record: its transcript, and
 * the question it is still paused on.
 *
 * One callback rather than two because the two halves land on the same screen.
 * Split them and a slow second read can paint a card for an approval that
 * belongs to a different point in the graph than the messages above it.
 */
export interface ThreadReplay {
  messages: Message[]
  interrupts: Interrupt[]
}

/**
 * CopilotKit's in-memory runner, plus a durable answer for what it has forgotten.
 *
 * The problem this solves: choosing a conversation asks the runtime to *connect*
 * to it (`POST /agent/lead/connect`), and the only thing that can put messages on
 * screen is what that stream yields. The default runner replays from a
 * process-wide map, so a thread that ran since the sidecar last started comes
 * back, and a thread from before that comes back as nothing - while the agent
 * itself answers perfectly, because the graph resumes from its own checkpoint.
 * The transcript and the memory disagree in the worst direction: it looks like
 * the conversation was lost.
 *
 * So only `connect` is overridden, and only for the case the runner cannot
 * answer: it gets the first event, and if none ever arrived, the messages come
 * from the checkpointer instead. `run`, `isRunning` and `stop` stay exactly as
 * shipped - the streaming, approval-interrupt and stop plumbing that the rest of
 * this sidecar is built around is untouched, which is the whole reason this is a
 * wrapper rather than a reimplementation.
 *
 * The consequence worth knowing: a thread with nothing in memory now replays
 * *from the checkpoint*, which is the durable record rather than what the last
 * process happened to hold. Both are the same conversation; only one survives a
 * restart.
 */
export class CheckpointBackedRunner extends AgentRunner {
  constructor(
    private readonly replay: (threadId: string) => Promise<ThreadReplay>,
    private readonly inner: AgentRunner = new InMemoryAgentRunner(),
  ) {
    super()
  }

  override run(request: AgentRunnerRunRequest): Observable<BaseEvent> {
    return this.inner.run(request)
  }

  override isRunning(request: AgentRunnerIsRunningRequest): Promise<boolean> {
    return this.inner.isRunning(request)
  }

  override stop(request: AgentRunnerStopRequest): Promise<boolean | undefined> {
    return this.inner.stop(request)
  }

  /**
   * Replay from memory if there is anything to replay, else from disk.
   *
   * Decided by what the inner runner actually emits rather than by a flag,
   * because any flag I keep myself is a second answer to "what is in memory" and
   * the two would eventually disagree. Subscribing to the inner connect is not
   * wasteful in the fallback case: for an unknown thread it completes
   * immediately without emitting.
   *
   * The whole inner stream is forwarded as it arrives - nothing is buffered
   * waiting for a decision - so joining a run that is still going keeps working
   * mid-stream.
   */
  override connect(request: AgentRunnerConnectRequest): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      let answered = false

      const inner = this.inner.connect(request).subscribe({
        next: (event) => {
          answered = true
          subscriber.next(event)
        },
        error: (error: unknown) => subscriber.error(error),
        complete: () => {
          if (answered) {
            subscriber.complete()
            return
          }

          this.replay(request.threadId).then(
            ({ messages, interrupts }) => {
              subscriber.next({ type: EventType.MESSAGES_SNAPSHOT, messages })

              /*
               * A paused approval is replayed as a run that finished by
               * interrupting, because that is the shape the client already
               * answers: `useInterrupt` takes its card from a `RUN_FINISHED`
               * whose outcome is `interrupt`, and the resume it sends names the
               * id inside it - which is the checkpoint's own id, read back from
               * the pending writes, so the answer lands on the pause it belongs
               * to rather than on a freshly generated one.
               *
               * `input` is left off deliberately: it is optional, and giving one
               * would make the client merge those messages into the transcript
               * a second time, right under the snapshot that just arrived.
               */
              if (interrupts.length > 0) {
                const runId = crypto.randomUUID()

                subscriber.next({ type: EventType.RUN_STARTED, threadId: request.threadId, runId })
                subscriber.next({
                  type: EventType.RUN_FINISHED,
                  threadId: request.threadId,
                  runId,
                  outcome: { type: "interrupt", interrupts },
                })
              }

              subscriber.complete()
            },
            (reason: unknown) => {
              // Not swallowed into an empty snapshot: an empty one states that
              // the conversation has no messages, which is a different claim
              // from "the store would not tell me".
              subscriber.error(reason)
            },
          )
        },
      })

      return () => inner.unsubscribe()
    })
  }
}
