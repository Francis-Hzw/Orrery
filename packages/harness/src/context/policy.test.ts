import { describe, expect, it } from "vitest"
import { readContextProfiles, resolveContextPolicy } from "./policy"

describe("per-model context budgets", () => {
  it("merges global, model and agent values in that order", () => {
    const profiles = readContextProfiles(JSON.stringify({ models: { "vendor:large": { contextWindowTokens: 96000 } },
      agents: { terra: { responseReserveTokens: 4000 } } }))
    expect(resolveContextPolicy({ profiles }, "terra", "vendor:large")).toEqual({ contextWindowTokens: 96000, responseReserveTokens: 4000 })
    expect(resolveContextPolicy({ profiles }, "lead", "vendor:unknown").contextWindowTokens).toBe(32768)
  })
  it("rejects invalid profiles and impossible answer reservations", () => {
    expect(() => readContextProfiles('{"agents":{"lead":{"contextWindowTokens":-1}}}')).toThrow()
    expect(() => readContextProfiles('{"url":"elsewhere"}')).toThrow()
    expect(() => resolveContextPolicy({ contextWindowTokens: 1000, responseReserveTokens: 900 }, "lead")).toThrow()
  })
})
