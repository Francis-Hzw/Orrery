import { describe, expect, it } from "vitest"
import { blocksText } from "./content"

/**
 * The block shapes below are copied from a live run of the real lead against
 * `provider=custom` + `protocol=anthropic` (`scripts/probe-custom.mts`), not
 * from an API reference: every streaming chunk carried a one-element array, the
 * thinking text was a **delta** inside `thinking`, and the answer's text deltas
 * sat in `type:"text"` blocks while the string channel stayed empty.
 */
describe("blocksText", () => {
  it("joins the deltas of one kind inside a chunk", () => {
    expect(
      blocksText(
        [
          { index: 0, type: "thinking", thinking: "比较" },
          { index: 1, type: "thinking", thinking: "小数" },
        ],
        "thinking",
      ),
    ).toBe("比较小数")

    expect(blocksText([{ index: 0, type: "text", text: "9.9" }, { index: 1, type: "text", text: " 更大" }], "text")).toBe(
      "9.9 更大",
    )
  })

  it("keeps a string content on the answer channel only", () => {
    // The property the lead's ordering rests on: a chunk cannot be handed to
    // both channels, or the same characters would open the reasoning block and
    // the answer bubble at once.
    expect(blocksText("1 2 3 4 5", "text")).toBe("1 2 3 4 5")
    expect(blocksText("1 2 3 4 5", "thinking")).toBe("")
  })

  it("separates the two kinds in one message", () => {
    const content = [
      { index: 0, type: "thinking", thinking: "先想" },
      { index: 1, type: "text", text: "后答" },
    ]

    expect(blocksText(content, "thinking")).toBe("先想")
    expect(blocksText(content, "text")).toBe("后答")
  })

  it("does not surface a redacted thinking payload", () => {
    // Opaque base64 under a different key. Reading it as reasoning would put a
    // signature on screen beneath 「思考过程」, which looks exactly like the model's
    // working-out and is none of it.
    expect(blocksText([{ index: 0, type: "redacted_thinking", data: "AQoe2n…", thinking: "AQoe2n…" }], "thinking")).toBe(
      "",
    )
  })

  it("tolerates what a reconstructed checkpoint can hold", () => {
    // `content` here is whatever the serde gave back, not a value this project
    // constructed: a null entry or a block missing its text must not take a
    // transcript down while it is being read.
    expect(blocksText([null, undefined, {}, { type: "thinking" }, { type: "thinking", thinking: 42 }], "thinking")).toBe("")
    // Joined with no separator: these are deltas, and a space inserted here
    // would be a character the model never sent.
    expect(blocksText(["plain string part", { type: "text", text: "block part" }], "text")).toBe(
      "plain string partblock part",
    )
    expect(blocksText(undefined, "text")).toBe("")
    expect(blocksText(null, "text")).toBe("")
    expect(blocksText(42, "text")).toBe("")
  })
})
