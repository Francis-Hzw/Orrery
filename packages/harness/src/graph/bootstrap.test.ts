import { describe, expect, it } from "vitest"
import { resumeToDecision, scopeIdentity } from "./bootstrap"

describe("scopeIdentity", () => {
  it("carries all three identities a scoped call arrives with", () => {
    expect(
      scopeIdentity({ threadId: "T#terra", conversationId: "T", agentId: "terra" }),
    ).toEqual({ threadId: "T#terra", conversationId: "T", agentId: "terra" })
  })

  it("leaves an absent identity absent instead of inventing one", () => {
    // An empty or guessed conversation id is how one conversation's reading ends up
    // licensing another's write, and how an expert stops finding its own handles.
    expect(scopeIdentity({})).toEqual({})
    expect(scopeIdentity({ threadId: "T" })).toEqual({ threadId: "T" })
  })

  it("selects identities rather than passing the whole scope through", () => {
    expect(scopeIdentity({ threadId: "T", callId: "c1", writer: () => {} })).toEqual({ threadId: "T" })
  })
})

describe("resumeToDecision", () => {
  it("accepts only an explicit allow", () => {
    expect(resumeToDecision({ outcome: "allow" })).toEqual({ outcome: "allow" })
  })

  it("passes a denial note through", () => {
    expect(resumeToDecision({ outcome: "deny", note: "not in this repo" })).toEqual({
      outcome: "deny",
      note: "not in this repo",
    })
  })

  it("does not call an explicit denial an unusable answer", () => {
    // Regression: a plain {outcome:"deny"} used to fall through to
    // "no usable approval answer", which the agent then reported to the user as
    // though their click had been malformed.
    expect(resumeToDecision({ outcome: "deny" })).toEqual({ outcome: "deny", note: "denied by the user" })
  })

  it("fails closed on anything it cannot read", () => {
    for (const unusable of [undefined, null, {}, "", 42, "allow", []]) {
      const decision = resumeToDecision(unusable)
      expect(decision.outcome).toBe("deny")
      if (decision.outcome === "deny") expect(decision.note).toBe("no usable approval answer")
    }
  })

  it("names an unrecognised outcome instead of guessing at it", () => {
    const decision = resumeToDecision({ outcome: "yolo" })
    expect(decision.outcome).toBe("deny")
    if (decision.outcome === "deny") expect(decision.note).toContain("unrecognised")
  })
})
