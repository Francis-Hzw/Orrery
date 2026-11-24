import { describe, expect, it } from "vitest"
import type { CheckpointedMessage } from "../persistence/checkpointer"
import { historyMessages } from "./history"

const message = (over: Partial<CheckpointedMessage> & { kind: string }): CheckpointedMessage => ({
  id: "",
  text: "",
  toolCalls: [],
  ...over,
})

describe("historyMessages", () => {
  it("puts the thinking ahead of the turn it produced", () => {
    const all = historyMessages([
      message({ kind: "human", id: "m1", text: "有几行？" }),
      message({ kind: "ai", id: "m2", text: "两行。", reasoning: "先数一下行数，再说结论。" }),
    ])

    expect(all.map((m) => m.role)).toEqual(["user", "reasoning", "assistant"])
    expect(all[1]).toMatchObject({ id: "m2-reasoning", content: "先数一下行数，再说结论。" })
  })

  it("adds no thinking row for a model that did not think out loud", () => {
    const all = historyMessages([message({ kind: "ai", id: "m1", text: "直接回答。" })])

    expect(all.map((m) => m.role)).toEqual(["assistant"])
  })

  it("puts a tool call and its result back in the order they happened", () => {
    const messages = historyMessages([
      message({ kind: "human", id: "m1", text: "读一下 README" }),
      message({
        kind: "ai",
        id: "m2",
        text: "我看一眼。",
        toolCalls: [{ id: "call_1", name: "read_file", args: { path: "README.md" } }],
      }),
      message({ kind: "tool", id: "m3", name: "read_file", toolCallId: "call_1", text: "# Orrery" }),
      message({ kind: "ai", id: "m4", text: "是一个桌面 harness。" }),
    ])

    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"])
    expect(messages[1]).toMatchObject({
      content: "我看一眼。",
      toolCalls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } }],
    })
    expect(messages[2]).toMatchObject({ toolCallId: "call_1", name: "read_file", content: "# Orrery" })
  })

  it("keeps a turn that only called a tool, which has no content to show", () => {
    const [only] = historyMessages([
      message({ kind: "ai", id: "m1", toolCalls: [{ id: "call_1", name: "edit_file", args: {} }] }),
    ])

    expect(only).toMatchObject({ role: "assistant", toolCalls: [{ function: { name: "edit_file" } }] })
    expect((only as { content?: string }).content).toBeUndefined()
  })

  it("drops the messages that have nothing to say rather than painting empty bubbles", () => {
    const messages = historyMessages([
      message({ kind: "ai", id: "m1" }),
      message({ kind: "remove", id: "m2", text: "a kind this map does not know" }),
    ])

    expect(messages).toEqual([])
  })

  it("separates ids that collide, because the client merges a snapshot by id", () => {
    // Real shape, not a hypothetical: a ToolMessage's id came back as the run id,
    // so two tool results from one run arrive under the same string. Without the
    // de-duplication the second one replaces the first and a message vanishes
    // from the transcript with nothing on screen to say so.
    const messages = historyMessages([
      message({ kind: "tool", id: "run-1", toolCallId: "a", text: "first" }),
      message({ kind: "tool", id: "run-1", toolCallId: "b", text: "second" }),
    ])

    expect(messages).toHaveLength(2)
    expect(new Set(messages.map((m) => m.id)).size).toBe(2)
    expect(messages.map((m) => (m as { toolCallId: string }).toolCallId)).toEqual(["a", "b"])
  })

  it("gives a message with no id a stable one, so a re-click does not repaint", () => {
    const stored = [message({ kind: "human", text: "无 id 的旧消息" })]

    expect(historyMessages(stored)[0]?.id).toBe(historyMessages(stored)[0]?.id)
    expect(historyMessages(stored)[0]?.id).toBe("human-0")
  })

  it("marks a failed tool result as an error instead of an answer", () => {
    const [tool] = historyMessages([
      message({ kind: "tool", id: "m1", toolCallId: "c", name: "shell", text: "exit 1", status: "error" }),
    ])

    expect(tool).toMatchObject({ role: "tool", error: "exit 1" })
  })

  it("leaves a tool result whose call id is unknown pointing at itself", () => {
    // Dangling on purpose: the alternative is inventing an id that matches no
    // call, which renders as a tool result attached to the wrong turn.
    const [tool] = historyMessages([message({ kind: "tool", id: "m1", text: "orphan" })])

    expect(tool).toMatchObject({ toolCallId: "m1" })
  })
})

describe("the seat board", () => {
  const consultation = (result: unknown, over: Partial<CheckpointedMessage> = {}): CheckpointedMessage =>
    message({
      kind: "tool",
      id: "run-1",
      name: "consult_panel",
      toolCallId: "call_panel_1",
      text: JSON.stringify(result),
      ...over,
    })

  const seats = (stored: CheckpointedMessage[]) =>
    historyMessages(stored).filter((m) => m.role === "activity") as unknown as Array<{
    id: string
    content: { profileId: string; role: string; status: string; chars: number; ms?: number; error?: string }
  }>

  it("rebuilds every seat from the result, in front of the answer it produced", () => {
    const stored = [
      message({ kind: "human", id: "m1", text: "问问评审小组" }),
      message({ kind: "ai", id: "m2", toolCalls: [{ id: "call_panel_1", name: "consult_panel", args: {} }] }),
      consultation({
        answer: "两席一致。",
        panel: [
          { model: "deepseek-v4-flash", ok: true, outputChars: 1180, ms: 8800 },
          { model: "deepseek-v4-pro", ok: false, outputChars: 0, ms: 400, error: "429 rate limited" },
        ],
        mergedFrom: 1,
        partial: true,
        aggregator: { model: "deepseek-v4-pro", outputChars: 640, ms: 5100 },
      }),
    ]

    const all = historyMessages(stored)
    const painted = seats(stored)

    expect(painted.map((seat) => seat.content.profileId)).toEqual([
      "deepseek-v4-flash",
      "deepseek-v4-pro",
      "deepseek-v4-pro",
    ])
    expect(painted.map((seat) => [seat.content.role, seat.content.status, seat.content.chars, seat.content.ms])).toEqual([
      ["reference", "done", 1180, 8800],
      ["reference", "failed", 0, 400],
      ["aggregator", "done", 640, 5100],
    ])
    expect(painted[1]?.content.error).toBe("429 rate limited")

    // Seats before the result, so the order on screen is the order it happened.
    expect(all.map((m) => m.role)).toEqual(["user", "assistant", "activity", "activity", "activity", "tool"])

    // Ids carry the tool call, so the board groups this as one panel and a
    // second click paints the same rows instead of starting a new panel.
    expect(painted.map((seat) => seat.id)).toEqual(["call_panel_1-r0", "call_panel_1-r1", "call_panel_1-agg"])
  })

  it("shows the references it can when the result predates the aggregator record", () => {
    // Every conversation written before the result carried the aggregator: the
    // board is one row short, and says so by showing what it has, rather than
    // the whole consultation going missing because one field was absent.
    const painted = seats([
      consultation({ answer: "旧格式。", panel: [{ model: "deepseek-v4-flash", ok: true, outputChars: 90, ms: 700 }], mergedFrom: 1 }),
    ])

    expect(painted.map((seat) => seat.content.role)).toEqual(["reference"])
  })

  it("replays a panel that produced nothing as failed seats", () => {
    const painted = seats([
      consultation({
        error: "no panellist produced a usable answer",
        branches: [{ model: "deepseek-v4-flash", error: "connection reset" }],
        hint: "answer from your own reasoning",
      }),
    ])

    expect(painted[0]?.content).toMatchObject({ status: "failed", profileId: "deepseek-v4-flash", error: "connection reset" })
  })

  it("ignores anything that is not a consultation, including a body that is not JSON", () => {
    const painted = seats([
      message({ kind: "tool", id: "m1", name: "read_file", toolCallId: "c1", text: '{"panel":[{"model":"x","ok":true}]}' }),
      message({ kind: "tool", id: "m2", name: "consult_panel", toolCallId: "c2", text: "not json at all" }),
      consultation({ panel: "not an array" }),
      consultation({ panel: [{ ok: true, outputChars: 5 }] }),
    ])

    // The last two are structurally unusable: a seat with no model to name is
    // not a seat, and inventing one would put a row on the board for nothing.
    expect(painted).toEqual([])
  })
})

/**
 * The team's two rows. Live they are stream events; a stream is not conversation state,
 * so the graph leaves their numbers on its own messages and this is where they come back.
 * A reopened conversation that shows the delegation but not who did it - or a re-check the
 * user watched and cannot now see - is the same silent loss the seat board was built to
 * stop, which is why the refusal cases below matter as much as the painting ones.
 */
describe("the team rows", () => {
  const hopRecord = { hopId: "call-1", agentId: "terra", label: "Terra", status: "done", chars: 1180 }
  const reviewRecord = {
    round: 2,
    checked: 2,
    still: 1,
    changed: 1,
    unreadable: 0,
    adopted: 1,
    rejected: 0,
    unanswered: 1,
    offList: 1,
    unansweredBlockers: 1,
    findings: [
      { file: "src/a.ts", line: 2, severity: "blocker", bucket: "still", detail: "引用仍在：const re = /a.b/", answered: false },
      { file: "src/a.ts", line: 3, severity: "warn", bucket: "changed", detail: "该行已变为：l3", answered: true },
    ],
  }

  const rows = (stored: CheckpointedMessage[]) =>
    historyMessages(stored).filter((m) => m.role === "activity") as unknown as Array<{
    id: string
    activityType: string
    content: Record<string, unknown>
  }>

  it("rebuilds the board row from the hop's record, ahead of the answer it produced", () => {
    const all = historyMessages([
      message({ kind: "human", id: "m1", text: "把 a.ts 改掉" }),
      message({ kind: "ai", id: "m2", toolCalls: [{ id: "call-1", name: "delegate", args: { agent: "terra", brief: "修正则" } }] }),
      message({ kind: "tool", id: "m3", name: "terra", toolCallId: "call-1", text: "改了 a.ts 第 2 行", meta: { orreryHop: hopRecord } }),
    ])

    expect(all.map((m) => m.role)).toEqual(["user", "assistant", "activity", "tool"])
    expect(all[2]).toMatchObject({ id: "hop-call-1", activityType: "orrery.agent.task" })
    expect(JSON.stringify(all[2])).toContain('"chars":1180')
  })

  it("rebuilds the re-check row from the system message, with its own per-round id", () => {
    const stored = [
      message({ kind: "tool", id: "m3", name: "terra", toolCallId: "call-1", text: "改了", meta: { orreryHop: hopRecord } }),
      message({ kind: "system", id: "m4", text: "【交付闸门 · 复核】仍然成立 1 条。", meta: { orreryReview: reviewRecord } }),
    ]

    const painted = rows(stored)

    // The id is the live id, so a run that is still streaming after a `connect` folds into
    // the row it already painted instead of drawing a second one above it.
    expect(painted.map((row) => row.id)).toEqual(["hop-call-1", "recheck-2"])
    expect(painted[1]?.activityType).toBe("orrery.agent.review")
    expect(painted[1]?.content.still).toBe(1)
    expect(painted[1]?.content.offList).toBe(1)
  })

  it("paints nothing for a record it cannot read, including counts that disagree with the list", () => {
    const painted = rows([
      // No record at all - the conversation predates this, or the hop never ran.
      message({ kind: "tool", id: "m1", name: "terra", toolCallId: "c1", text: "改了" }),
      // A row with no agent to name is not a row.
      message({ kind: "tool", id: "m2", name: "terra", toolCallId: "c2", text: "改了", meta: { orreryHop: { hopId: "c2", status: "done", chars: 3 } } }),
      // The exact payload shape that hid the row in the packaged window: an extra verdict
      // counted outside the list. Refusing it here is the same decision the live stream
      // makes, so a replay cannot show a row the run itself would have dropped.
      message({ kind: "system", id: "m3", text: "【交付闸门 · 复核】", meta: { orreryReview: { ...reviewRecord, adopted: 2 } } }),
      // And a report whose rows are not rows.
      message({ kind: "system", id: "m4", text: "【交付闸门 · 复核】", meta: { orreryReview: { ...reviewRecord, findings: [] } } }),
    ])

    expect(painted).toEqual([])
  })
})
