import { describe, expect, it } from "vitest"
import { resumeToDecision } from "./bootstrap"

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

  it("fails closed on anything it cannot read", () => {
    for (const unusable of [undefined, null, {}, "", 42, "allow", []]) {
      expect(resumeToDecision(unusable).outcome).toBe("deny")
    }
  })

  it("names an unrecognised outcome instead of guessing at it", () => {
    const decision = resumeToDecision({ outcome: "yolo" })
    expect(decision.outcome).toBe("deny")
    if (decision.outcome === "deny") expect(decision.note).toContain("unrecognised")
  })
})
