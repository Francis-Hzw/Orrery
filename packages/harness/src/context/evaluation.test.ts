import { expect, it } from "vitest"
import { evaluateContext } from "../../test/context-evaluation"

it("recovers evidence across long bilingual conversations and preserves exact estimation/paging results", () => {
  const report = evaluateContext()
  for (const row of report.rows) {
    expect(row.requests).toBe(32)
    expect(row.recoveredChecks).toBe(row.totalChecks)
    expect(row.userConstraintPreserved).toBe(true)
    expect(row.managedEstimatedInput).toBeLessThan(row.baselineEstimatedInput)
    expect(row.repeatedObservations).toBeGreaterThan(0)
  }
  expect(report.performance.tokenEstimate.identical).toBe(true)
  expect(report.performance.paging.identical).toBe(true)
}, 20_000)
