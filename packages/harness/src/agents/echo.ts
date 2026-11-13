import { AbstractAgent } from "@ag-ui/client"
import { EventType } from "@ag-ui/core"
import type { BaseEvent, RunAgentInput } from "@ag-ui/core"
import { Observable } from "rxjs"

const TOKEN_INTERVAL_MS = 40
const TOKEN_SIZE = 3

const NOTHING_TO_ECHO = "(no user text in this run — transport probe is alive)"

/**
 * Phase-0 transport probe: no model, no tools, no graph. It exists to prove the
 * AG-UI event path end to end — Vite origin, CORS, bearer handoff, SSE framing,
 * token-level rendering — before any agent logic can be blamed for a failure.
 *
 * Swap it for the real lead agent in `server/app.ts`.
 */
export class EchoAgent extends AbstractAgent {
  constructor() {
    super({ description: "Repeats the last user message token by token." })
  }

  override run(input: RunAgentInput): Observable<BaseEvent> {
    const pieces = chunk(lastUserText(input) || NOTHING_TO_ECHO)
    const messageId = crypto.randomUUID()
    const { threadId, runId } = input

    return new Observable<BaseEvent>((subscriber) => {
      subscriber.next({ type: EventType.RUN_STARTED, threadId, runId })
      subscriber.next({ type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" })

      let index = 0
      const timer = setInterval(() => {
        const piece = pieces[index]
        if (piece === undefined) {
          clearInterval(timer)
          subscriber.next({ type: EventType.TEXT_MESSAGE_END, messageId })
          subscriber.next({ type: EventType.RUN_FINISHED, threadId, runId })
          subscriber.complete()
          return
        }
        subscriber.next({ type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: piece })
        index += 1
      }, TOKEN_INTERVAL_MS)

      return () => clearInterval(timer)
    })
  }
}

/** Only plain-string user messages are echoed; multimodal parts are out of scope for a probe. */
function lastUserText(input: RunAgentInput): string {
  for (let i = input.messages.length - 1; i >= 0; i -= 1) {
    const message = input.messages[i]
    if (message?.role === "user" && typeof message.content === "string") return message.content
  }
  return ""
}

function chunk(text: string): string[] {
  const pieces: string[] = []
  for (let i = 0; i < text.length; i += TOKEN_SIZE) {
    pieces.push(text.slice(i, i + TOKEN_SIZE))
  }
  return pieces
}
