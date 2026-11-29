import { describe, expect, it } from "vitest"
import { fileURLToPath } from "node:url"
import { measureContext } from "../../test/context-benchmark"

describe("offline default-policy calibration", () => {
  it("makes the 512-token default help repeated reads without changing single-read or write safety", () => {
    const report = measureContext(fileURLToPath(new URL("../../../../", import.meta.url)), {
      scenarios: ["medium-repeats", "unique-files"],
      policies: ["old-1500-3", "candidate-512-3", "production-default"],
    })
    const row = (scenario: string, policy: string) =>
      report.rows.find((item) => item.scenario === scenario && item.policy === policy)!

    expect(report.units).toContain("no model calls, no provider usage")
    expect(row("medium-repeats", "old-1500-3")?.savedTotal).toBe(0)
    expect(row("medium-repeats", "candidate-512-3")?.savedTotal).toBeGreaterThan(0)
    expect(row("unique-files", "candidate-512-3")?.savedTotal).toBe(0)
    expect(row("unique-files", "candidate-512-3")?.final.whole).toBe(12)
    // The running default and the policy this data supports must not silently diverge.
    expect(row("medium-repeats", "production-default")).toMatchObject({
      rawTotal: row("medium-repeats", "candidate-512-3").rawTotal,
      viewTotal: row("medium-repeats", "candidate-512-3").viewTotal,
      savedTotal: row("medium-repeats", "candidate-512-3").savedTotal,
    })
  })
})
