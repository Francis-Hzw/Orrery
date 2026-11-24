import { describe, expect, it } from "vitest"
import { agentTaskProgress, chunkDeltas, interpretStreamItem, reviewActivityProgress, seedFrom } from "./lead"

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

describe("seedFrom - the arguments a resumed run did not re-stream", () => {
  it("keys the recorded calls by their own id, with the arguments as JSON", () => {
    const seeded = seedFrom({
      values: {
        messages: [
          { content: "读一下", tool_calls: [] },
          {
            content: "",
            tool_calls: [{ id: "call_1", name: "write_file", args: { path: "D:/x/a.txt", content: "hi" } }],
          },
        ],
      },
    })

    expect(seeded.get("call_1")).toEqual({ name: "write_file", args: '{"path":"D:/x/a.txt","content":"hi"}' })
  })

  it("skips a call it cannot match to a result", () => {
    // A call with no id can never be joined to the ToolMessage that answers it,
    // and inventing one would attach these arguments to some other call.
    const seeded = seedFrom({ values: { messages: [{ tool_calls: [{ name: "read_file", args: { path: "a" } }] }] } })

    expect(seeded.size).toBe(0)
  })

  it("sends valid JSON for a call that took no arguments", () => {
    const seeded = seedFrom({ values: { messages: [{ tool_calls: [{ id: "c", name: "shell" }] }] } })

    expect(seeded.get("c")?.args).toBe("{}")
  })

  it("tolerates a state with no messages at all", () => {
    expect(seedFrom(undefined).size).toBe(0)
    expect(seedFrom({}).size).toBe(0)
    expect(seedFrom({ values: {} }).size).toBe(0)
  })

  it("keeps the newest record when an id repeats", () => {
    // Forked threads can carry the same call id on two paths; the state lists
    // them in order, and the later one is the one the resumed run will execute.
    const seeded = seedFrom({
      values: {
        messages: [
          { tool_calls: [{ id: "dup", args: { path: "old" } }] },
          { tool_calls: [{ id: "dup", name: "edit_file", args: { path: "new" } }] },
        ],
      },
    })

    expect(seeded.get("dup")).toEqual({ name: "edit_file", args: '{"path":"new"}' })
  })
})

/**
 * The two dialects fill the two channels from different places, and the failure
 * mode of getting this wrong is a missing answer rather than an error - so the
 * shapes here are the ones measured off a live `provider=custom` run through
 * this file's own code path, tools bound (scripts/probe-custom.mts).
 */
describe("chunkDeltas - where each dialect's answer and working-out live", () => {
  it("takes the OpenAI-compatible vendor's reasoning kwarg and string answer", () => {
    expect(chunkDeltas({ content: "两行。", additional_kwargs: { reasoning_content: "先数一遍" } })).toEqual({
      reasoning: "先数一遍",
      text: "两行。",
    })
  })

  it("takes the Anthropic dialect's blocks for both halves", () => {
    const deltas = chunkDeltas({
      content: [
        { index: 0, type: "thinking", thinking: "按位比" },
        { index: 1, type: "text", text: "9.9 更大" },
      ],
    })

    expect(deltas).toEqual({ reasoning: "按位比", text: "9.9 更大" })
  })

  it("never gives one chunk's characters to both channels", () => {
    // The property that keeps an answer out of the reasoning panel. A string is
    // text, so reasoning stays empty; a thinking block is not text, so the
    // answer stays empty.
    expect(chunkDeltas({ content: "just an answer" }).reasoning).toBe("")
    expect(chunkDeltas({ content: [{ type: "thinking", thinking: "only thinking" }] }).text).toBe("")
  })

  it("says nothing when the chunk carried nothing", () => {
    expect(chunkDeltas({})).toEqual({ reasoning: "", text: "" })
    expect(chunkDeltas({ content: "", additional_kwargs: { reasoning_content: "" } })).toEqual({ reasoning: "", text: "" })
    // An unknown value in the kwarg is not text: a tool-call chunk can carry
    // objects there, and reading one into the reasoning panel would show JSON
    // under 「思考过程」.
    expect(chunkDeltas({ additional_kwargs: { reasoning_content: { nested: true } } }).reasoning).toBe("")
  })
})

describe("agentTaskProgress", () => {
  const valid = { type: undefined, hopId: "h1", agentId: "terra", label: "Terra", status: "done", chars: 12 }

  it("accepts a bare payload and one wrapped by the tool-callback channel", () => {
    const { type: _omit, ...content } = valid

    expect(agentTaskProgress(content)?.hopId).toBe("h1")
    expect(agentTaskProgress({ name: "x", payload: content })?.agentId).toBe("terra")
  })

  it("drops anything a renderer could not draw", () => {
    // A broken row on the board is worse than no row: the operator reads it as the
    // expert having done nothing.
    const { type: _omit, ...content } = valid

    expect(agentTaskProgress({ ...content, chars: -1 })).toBeUndefined()
    expect(agentTaskProgress({ ...content, status: "maybe" })).toBeUndefined()
    expect(agentTaskProgress({ ...content, label: "" })).toBeUndefined()
    expect(agentTaskProgress(undefined)).toBeUndefined()
  })
})

describe("interpretStreamItem with subgraphs on", () => {
  const subMeta = { tags: ["team:terra"] }
  const chunk = { content: "hi" }
  const meta = { tags: ["team:terra"] }

  it("unpacks [namespace, mode, payload] as well as [mode, payload]", () => {
    expect(interpretStreamItem(["messages", [chunk, meta]])).toEqual({ kind: "message", chunk, origin: meta })
    expect(interpretStreamItem(["lead|agent:abc", "messages", [chunk, subMeta]])).toEqual({
      kind: "message",
      chunk,
      origin: subMeta,
    })
    expect(interpretStreamItem(["", "custom", { a: 1 }])).toEqual({ kind: "progress", payload: { a: 1 } })
    expect(interpretStreamItem(["custom", { a: 1 }])).toEqual({ kind: "progress", payload: { a: 1 } })
  })

  it("still refuses anything of another length", () => {
    // The 2-vs-3 shape is why this branch exists at all: guessing at the tuple
    // position is how an entire answer stream disappears without an error.
    expect(interpretStreamItem(["messages"])).toEqual({ kind: "other", mode: "malformed" })
    expect(interpretStreamItem(["a", "b", "c", "d"])).toEqual({ kind: "other", mode: "malformed" })
  })
})

describe("reviewActivityProgress", () => {
  const report = {
    type: "agent-review",
    round: 1,
    checked: 2,
    still: 1,
    changed: 1,
    unreadable: 0,
    adopted: 1,
    rejected: 0,
    unanswered: 1,
    offList: 0,
    unansweredBlockers: 0,
    findings: [
      { file: "src/a.ts", line: 2, severity: "blocker", bucket: "still", detail: "引用仍在：const re = /a.b/", answered: false },
      { file: "src/a.ts", line: 3, severity: "warn", bucket: "changed", detail: "该行已变为：l3", answered: true },
    ],
  }

  it("passes a well-formed re-check report through, wrapped or bare", () => {
    expect(reviewActivityProgress(report)?.still).toBe(1)
    expect(reviewActivityProgress({ name: "x", payload: report })?.checked).toBe(2)
  })

  it("accepts an author verdict aimed at a line that is no longer on the list", () => {
    /*
     * The shape a second round produces after the author answered round 1: the tallies
     * cover *these* rows, and the answer about a finding that dropped off the list is
     * carried in `offList`. Counting it in `adopted` instead was what made the real
     * payload add up past `findings.length`, fail this parse, and leave the window with no
     * re-check row at all - see `review.test.ts` for the producer half of the same pair.
     */
    expect(reviewActivityProgress({ ...report, checked: 1, still: 0, changed: 1, adopted: 0, rejected: 1, unanswered: 0, offList: 1, findings: [report.findings[1]] })?.offList).toBe(1)
  })

  it("will not read a hop row as a re-check, or the other way round", () => {
    // Both are objects with numbers in them. If a re-check rendered as a delegation row
    // the user would see a second expert working, and the number that actually matters -
    // what the machine still sees - would be the thing that silently disappeared.
    const hop = { type: "agent-task", hopId: "h1", agentId: "terra", label: "Terra", status: "done", chars: 12 }

    expect(reviewActivityProgress(hop)).toBeUndefined()
    expect(reviewActivityProgress(report)).toBeDefined()
    expect(agentTaskProgress(hop)?.hopId).toBe("h1")
    // And the reverse direction: a re-check has no hop to be a row about, so it must not
    // be readable as one.
    expect(agentTaskProgress(report)).toBeUndefined()
  })

  it("drops a drifted report instead of forwarding a row the renderer would have to guess about", () => {
    expect(reviewActivityProgress({ ...report, still: "1" })).toBeUndefined()
    expect(reviewActivityProgress({ ...report, findings: [] })).toBeUndefined()
    expect(reviewActivityProgress({ ...report, findings: [{ file: "a", line: 1, severity: "blocker", bucket: "fixed", detail: "x", answered: false }] })).toBeUndefined()
    // The verdict tallies are checked against the rows too: a row that both exists and is
    // not counted anywhere is exactly the drift that would show "全部已表态" while it lies.
    expect(reviewActivityProgress({ ...report, unanswered: 5 })).toBeUndefined()
    expect(reviewActivityProgress({ ...report, unansweredBlockers: 2 })).toBeUndefined()
    // The exact payload the old producer emitted: an extra map-wide verdict folded into
    // `adopted` puts the tallies past the list they are shown above, and refusing it is
    // right - what was wrong was producing it.
    expect(reviewActivityProgress({ ...report, adopted: 2 })).toBeUndefined()
    expect(reviewActivityProgress(null)).toBeUndefined()
  })
})
