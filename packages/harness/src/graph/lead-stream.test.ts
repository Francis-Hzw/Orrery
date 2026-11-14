import { describe, expect, it } from "vitest"
import { interpretStreamItem } from "./lead"

/**
 * These shapes are what the installed LangGraph yields, read out of
 * `dist/pregel/index.js`: with `streamMode` given as an array it yields
 * `[mode, payload]`, and the messages payload is itself the
 * `[chunk, metadata]` pair. Getting this wrong is not loud - the first
 * destructured element becomes the string "messages", every `instanceof` test
 * fails, and the run finishes having streamed nothing.
 */
describe("interpretStreamItem", () => {
  it("unwraps a message pair from the mode wrapper", () => {
    const chunk = { content: "hello" }
    const origin = { tags: ["t"], langgraph_step: 3 }

    const item = interpretStreamItem(["messages", [chunk, origin]])

    expect(item.kind).toBe("message")
    if (item.kind !== "message") return
    // The chunk object itself, not the mode string: this is the assertion that
    // would have failed on the regression.
    expect(item.chunk).toBe(chunk)
    expect(item.origin).toBe(origin)
  })

  it("surfaces a custom payload as progress", () => {
    const dispatched = { name: "orrery.moa.branch", payload: { branchId: "b1", chars: 12 } }

    const item = interpretStreamItem(["custom", dispatched])

    expect(item).toEqual({ kind: "progress", payload: dispatched })
  })

  it("ignores modes the lead does not ask for", () => {
    expect(interpretStreamItem(["updates", { node: "agent" }])).toEqual({ kind: "other", mode: "updates" })
    expect(interpretStreamItem(["values", {}])).toEqual({ kind: "other", mode: "values" })
  })

  it("treats the single-mode shape as other rather than misreading it as a message", () => {
    // If someone drops back to `streamMode: "messages"`, this stops reporting
    // messages - visibly, in a test - instead of streaming an empty answer.
    const chunk = { content: "hello" }
    const item = interpretStreamItem([chunk, { tags: [] }])

    expect(item.kind).toBe("other")
  })

  it("does not crash on anything unexpected", () => {
    for (const value of [undefined, null, "messages", 42, [], ["messages"], ["messages", null]]) {
      expect(interpretStreamItem(value).kind).toBe("other")
    }
  })
})
