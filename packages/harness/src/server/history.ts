import type { Message } from "@ag-ui/core"
import type { CheckpointedMessage } from "../persistence/checkpointer"

/**
 * Stored messages back into the transcript the user watched being written.
 *
 * This exists because the two halves of the app remember differently. The graph
 * persists its own message list through the checkpointer, and CopilotKit keeps
 * what is on screen in the sidecar's process memory - so a restarted sidecar
 * answers correctly from the checkpoint while showing nothing. Mapping is
 * deliberately one-directional: the checkpoint is the record, and the transcript
 * is a view of it. Nothing here writes.
 *
 * What is *not* reproduced, because it was never in the graph's state:
 * the MoA seat rows (those arrive as activity messages the client holds, not as
 * conversation turns) and any approval card still pending. A tool call and its
 * result both come back, so a replayed turn still shows what was run.
 */
export function historyMessages(stored: readonly CheckpointedMessage[]): Message[] {
  const messages: Message[] = []
  // Checkpoint ids are not guaranteed unique: a tool result inherits the run id
  // in some adapters, so a turn with two calls can hand back two messages with
  // the same string. The client merges snapshots by id, so a collision here would
  // silently drop one message from the transcript - the de-duplication below is
  // load-bearing, not tidiness.
  const used = new Set<string>()

  for (const [index, message] of stored.entries()) {
    const id = uniqueId(message.id, index, message.kind, used)

    if (message.kind === "human") {
      messages.push({ id, role: "user", content: message.text })
      continue
    }

    if (message.kind === "system") {
      messages.push({ id, role: "system", content: message.text })
      continue
    }

    if (message.kind === "ai") {
      const toolCalls = message.toolCalls.map((call, callIndex) => ({
        id: call.id === undefined || call.id.length === 0 ? `${id}-call-${callIndex}` : uniqueToolCallId(call.id, used),
        type: "function" as const,
        function: {
          name: call.name,
          // AG-UI carries arguments as a JSON string because that is what a
          // model streams; the checkpoint holds them parsed.
          arguments: JSON.stringify(call.args ?? {}),
        },
      }))

      // A turn that said nothing and asked for nothing has no place on screen.
      if (message.text.length === 0 && toolCalls.length === 0) continue

      messages.push({
        id,
        role: "assistant",
        ...(message.text.length === 0 ? {} : { content: message.text }),
        ...(toolCalls.length === 0 ? {} : { toolCalls }),
      })
      continue
    }

    if (message.kind === "tool") {
      messages.push({
        id,
        role: "tool",
        content: message.text,
        ...(message.toolCallId === undefined || message.toolCallId.length === 0
          ? { toolCallId: id }
          : { toolCallId: message.toolCallId }),
        ...(message.name === undefined ? {} : { name: message.name }),
        ...(message.status === "error" ? { error: message.text } : {}),
      })
      continue
    }
  }

  return messages
}

/**
 * Missing or duplicate message ids are replaced rather than trusted.
 *
 * An empty id is possible for a message written before the graph assigned one,
 * and the client keys its merge on the id, so two messages arriving with `""`
 * would leave one of them unpainted. The suffix is derived from the position, so
 * the same checkpoint replays to the same ids and a re-click does not repaint the
 * transcript with fresh keys.
 */
function uniqueId(id: string, index: number, kind: string, used: Set<string>): string {
  const base = id.length > 0 ? id : `${kind}-${index}`
  let candidate = base
  let suffix = 2

  while (used.has(candidate)) {
    candidate = `${base}#${suffix}`
    suffix += 1
  }

  used.add(candidate)

  return candidate
}

/** Tool call ids link a call to its result, so they must not be rewritten either. */
function uniqueToolCallId(id: string, used: Set<string>): string {
  let candidate = id
  let suffix = 2

  while (used.has(candidate)) {
    candidate = `${id}#${suffix}`
    suffix += 1
  }

  used.add(candidate)

  return candidate
}
