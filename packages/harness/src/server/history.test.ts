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
