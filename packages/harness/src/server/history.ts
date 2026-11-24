import {
  AGENT_TASK_ACTIVITY,
  HOP_RECORD_KWARG,
  MOA_BRANCH_ACTIVITY,
  REVIEW_ACTIVITY,
  REVIEW_RECORD_KWARG,
  agentTaskContentSchema,
  moaBranchContentSchema,
  reviewActivityContentSchema,
  type MoaBranchContent,
} from "@orrery/shared"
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
 * Two things are not turns of the conversation and so are rebuilt from what the
 * record says about them rather than from the message list itself: the MoA seats
 * (recovered from the consultation's tool result - see `seatMessages`) and the
 * approval the graph is paused on (recovered from its pending writes, by the
 * caller, because a card is not a message).
 *
 * What no longer comes back at all is the *streaming* of either: a replayed seat
 * row shows the numbers it finished with, not a pulse, and a replayed approval
 * card is the same question the gate asked, not the moment it was asked.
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
      messages.push(...recordRows(message))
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

      // Its own row, ahead of the turn it produced, because that is where it
      // appeared live. Absent for a model that does not think out loud, and
      // never invented for one that did not.
      if (message.reasoning !== undefined && message.reasoning.length > 0) {
        messages.push({
          id: uniqueId(`${id}-reasoning`, index, "reasoning", used),
          role: "reasoning",
          content: message.reasoning,
        })
      }

      messages.push({
        id,
        role: "assistant",
        ...(message.text.length === 0 ? {} : { content: message.text }),
        ...(toolCalls.length === 0 ? {} : { toolCalls }),
      })
      continue
    }

    if (message.kind === "tool") {
      // Not a turn of the conversation, but part of the record of one: the
      // seats are rebuilt from the tool result before the result itself is
      // painted, which is the order they appeared in live.
      messages.push(...seatMessages(message, id))
      messages.push(...recordRows(message))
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

/**
 * The team's rows, rebuilt from the records the graph left on its own messages.
 *
 * A board row and a re-check row are stream events, and a stream is not conversation
 * state: without the record the hop runner attaches, reopening a conversation shows the
 * delegation and the answer but never who did the work, how many characters it took, or
 * that it failed - the exact class of silent loss `seatMessages` was written for above.
 *
 * The ids are the live ids (`hop-<hopId>`, `recheck-<round>`) rather than fresh ones, so
 * a run that is still streaming after the connect folds into the row it already painted
 * instead of drawing a second copy of it. And a record that does not parse is dropped,
 * not guessed at: a row whose counts disagree with its own list is the failure the
 * renderer's schema exists to refuse, and inventing numbers here would put the refusal
 * back where it cannot be seen.
 */
function recordRows(message: CheckpointedMessage): Message[] {
  const meta = message.meta
  if (meta === undefined) return []

  const rows: Message[] = []
  const hop = agentTaskContentSchema.safeParse(meta[HOP_RECORD_KWARG])
  if (hop.success) {
    rows.push({ id: `hop-${hop.data.hopId}`, role: "activity", activityType: AGENT_TASK_ACTIVITY, content: hop.data })
  }

  const review = reviewActivityContentSchema.safeParse(meta[REVIEW_RECORD_KWARG])
  if (review.success) {
    rows.push({ id: `recheck-${review.data.round}`, role: "activity", activityType: REVIEW_ACTIVITY, content: review.data })
  }

  return rows
}

/**
 * The seat rows of one consultation, rebuilt from its tool result.
 *
 * Live, the seats arrive as progress events while the panel runs. Those events
 * are not conversation state and are not in the message list, so a replay would
 * show the merged answer with no trace of who produced it or that a seat failed
 * on the way. The tool result carries all of that - model, whether it worked,
 * how much it wrote, how long it took - and reading it again is what makes the
 * restored board the same board the user watched fill in.
 *
 * Ids come from the tool call rather than from a random draw, so reopening a
 * conversation paints the same rows instead of starting a new panel each time.
 * `activityStore` groups a panel by the id prefix, and that prefix is the call.
 */
function seatMessages(message: CheckpointedMessage, fallbackId: string): Message[] {
  if (message.name !== "consult_panel") return []

  const result = parseObject(message.text)
  if (result === null) return []

  const panelId = message.toolCallId ?? fallbackId
  const seats: Message[] = []

  for (const [index, entry] of seatsOf(result).entries()) {
    const seat = asActivity({
      branchId: `${panelId}-r${index}`,
      profileId: entry.model,
      role: "reference",
      index,
      status: entry.ok ? "done" : "failed",
      chars: entry.outputChars,
      ...(entry.ms === undefined ? {} : { ms: entry.ms }),
      ...(entry.error === undefined ? {} : { error: entry.error }),
    })

    if (seat) seats.push(seat)
  }

  /*
   * Missing for every conversation recorded before the result carried it, and
   * for a panel that ran out of usable answers before the aggregator started.
   * The references still replay, so the board is partial rather than blank -
   * and a board that quietly dropped a seat is the thing this app promises not
   * to do, which is why the aggregator's identity is recorded at all.
   */
  const aggregator = aggregatorOf(result)
  if (aggregator !== null) {
    const seat = asActivity({
      branchId: `${panelId}-agg`,
      profileId: aggregator.model,
      role: "aggregator",
      index: seats.length,
      status: aggregator.ok ? "done" : "failed",
      chars: aggregator.outputChars,
      ...(aggregator.ms === undefined ? {} : { ms: aggregator.ms }),
    })

    if (seat) seats.push(seat)
  }

  return seats
}

interface SeatRecord {
  model: string
  ok: boolean
  outputChars: number
  ms?: number
  error?: string
}

/** Both shapes the tool returns: the merged result's `panel`, and the failure's `branches`. */
function seatsOf(result: Record<string, unknown>): SeatRecord[] {
  const rows = Array.isArray(result["panel"]) ? result["panel"] : Array.isArray(result["branches"]) ? result["branches"] : []

  return rows.flatMap((raw) => {
    const row = asObject(raw)
    if (row === null || typeof row["model"] !== "string") return []

    return [
      {
        model: row["model"],
        ok: row["ok"] === true,
        outputChars: typeof row["outputChars"] === "number" ? row["outputChars"] : 0,
        ...(typeof row["ms"] === "number" ? { ms: row["ms"] } : {}),
        ...(typeof row["error"] === "string" ? { error: row["error"] } : {}),
      },
    ]
  })
}

function aggregatorOf(result: Record<string, unknown>): { model: string; outputChars: number; ok: boolean; ms?: number } | null {
  const row = asObject(result["aggregator"])
  if (row === null || typeof row["model"] !== "string" || typeof row["outputChars"] !== "number") return null

  return {
    model: row["model"],
    outputChars: row["outputChars"],
    ok: row["ok"] !== false,
    ...(typeof row["ms"] === "number" ? { ms: row["ms"] } : {}),
  }
}

/**
 * Checked against the schema the live emission already uses.
 *
 * An activity message whose content does not fit its renderer is the quietest
 * failure in this stack: an activity type with no registered renderer, or a
 * content object the renderer cannot read, draws nothing and looks exactly like
 * a consultation that never happened.
 */
function asActivity(content: MoaBranchContent): Message | null {
  return moaBranchContentSchema.safeParse(content).success
    ? { id: content.branchId, role: "activity", activityType: MOA_BRANCH_ACTIVITY, content }
    : null
}

function parseObject(text: string): Record<string, unknown> | null {
  if (!text.trimStart().startsWith("{")) return null

  try {
    return asObject(JSON.parse(text))
  } catch {
    return null
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
