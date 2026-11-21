import { describe, expect, it } from "vitest"
import type { MoaBranchContent } from "@orrery/shared"
import type { MoaPanel, PanelResult } from "../moa/panel"
import { createConsultPanelTool } from "./moa"

const question = "TypeScript 该不该禁止 any？这是一个足够长的问题描述。"

/** A panel that always answers with the given result, and reports what it was asked for. */
function fakePanel(result: PanelResult, seen: { progress: MoaBranchContent[] } = { progress: [] }): MoaPanel {
  return {
    seats: result.branches.length,
    async run(asked, onProgress) {
      if (asked !== question) throw new Error("the panel was asked something else")
      onProgress?.({ branchId: "p-r0", profileId: "model-a", role: "reference", index: 0, status: "done", chars: 120, ms: 900 })
      return result
    },
  }
}

const ctx = { writer: undefined, signal: undefined } as never
const decision = { level: "read", gate: "auto" } as never

async function run(result: PanelResult): Promise<Record<string, unknown>> {
  return (await createConsultPanelTool(fakePanel(result)).execute({ question }, ctx, decision)) as Record<string, unknown>
}

const merged: PanelResult = {
  answer: "两席一致，不该全面禁止。",
  branches: [
    { profileId: "model-a", ok: true, output: "正方理由", outputChars: 120, ms: 900 },
    { profileId: "model-b", ok: false, error: "429 rate limited", outputChars: 0, ms: 300 },
  ],
  usable: 1,
  aggregator: { profileId: "model-c", outputChars: 64, ms: 1200 },
}

describe("consult_panel's reported result", () => {
  /*
   * The reason this file exists. `1da3d36` explains the omission: the replay
   * half of the seat board was tested against tool results written by hand, so
   * nothing ever asked the tool what it actually returns - and a checkout
   * without these twelve lines replays a consultation one seat short while the
   * commit that added the field says it cannot. A writer needs a test on the
   * writer.
   */
  it("names the seat that merged the answers, with the numbers it reported", async () => {
    const result = await run(merged)

    expect(result["aggregator"]).toEqual({ model: "model-c", outputChars: 64, ms: 1200 })
    expect(result["panel"]).toEqual([
      { model: "model-a", ok: true, outputChars: 120, ms: 900 },
      { model: "model-b", ok: false, outputChars: 0, ms: 300, error: "429 rate limited" },
    ])
    expect(result).toMatchObject({ mergedFrom: 1, partial: true })
  })

  it("reports no merging seat when nothing was usable to merge", async () => {
    const result = await run({
      answer: "",
      branches: [{ profileId: "model-a", ok: false, error: "connection reset", outputChars: 0, ms: 100 }],
      usable: 0,
      aggregator: null,
    })

    // The aggregator never ran, so a row for it would be a seat that did not
    // exist - and the board is built from exactly this record.
    expect(result["aggregator"]).toBeUndefined()
    expect(result).toMatchObject({ error: "no panellist produced a usable answer" })
    expect(result["branches"]).toEqual([{ model: "model-a", error: "connection reset" }])
  })

  it("says so when the run was already cancelled, without asking the panel", async () => {
    const controller = new AbortController()
    controller.abort()

    const result = (await createConsultPanelTool(fakePanel(merged)).execute(
      { question },
      { writer: undefined, signal: controller.signal } as never,
      decision,
    )) as Record<string, unknown>

    expect(String(result["error"])).toContain("cancelled")
  })
})
