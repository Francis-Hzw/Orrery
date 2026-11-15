import { AIMessageChunk } from "@langchain/core/messages"
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { describe, expect, it } from "vitest"
import { createMoaPanel, MOA_TAG } from "./panel"
import { moaBranchContentSchema, type MoaBranchContent } from "@orrery/shared"
import { readMoaLineup, type MoaRoleConfig } from "../models/registry"

interface SeenCall {
  role: string
  system: string
  user: string
  detached: boolean
  tagged: boolean
}

/**
 * A provider that answers by role and records every call, including the config
 * it was handed - detachment is a contract, not an implementation detail.
 */
function recordedModel(
  answer: (role: string, user: string) => string | Error,
  seen: SeenCall[],
): (role: MoaRoleConfig) => BaseChatModel {
  return (role: MoaRoleConfig): BaseChatModel =>
    ({
      stream: async (
        messages: Array<{ content: unknown }>,
        config?: { callbacks?: unknown; tags?: string[] },
      ) => {
        const system = String(messages[0]?.content ?? "")
        const user = String(messages[1]?.content ?? "")
        seen.push({
          role: role.profileId,
          system,
          user,
          detached: Array.isArray(config?.callbacks) && config.callbacks.length === 0,
          tagged: config?.tags?.includes(MOA_TAG) ?? false,
        })

        const value = answer(role.profileId, user)
        if (value instanceof Error) throw value

        // Four chunks: enough that a progress report between the first and the
        // last can only have come from reading the stream as it arrived.
        const pieces = [0, 1, 2, 3].map((i) => value.slice((i * value.length) / 4, ((i + 1) * value.length) / 4))
        return (async function* generate() {
          for (const piece of pieces) yield new AIMessageChunk({ content: piece })
        })()
      },
    }) as unknown as BaseChatModel
}

const lineup = {
  references: [
    { profileId: "ref-a", config: { provider: "deepseek", apiKey: "k", model: "ref-a", timeoutMs: 1, maxRetries: 0 }, persona: "PERSONA-A" },
    { profileId: "ref-b", config: { provider: "deepseek", apiKey: "k", model: "ref-b", timeoutMs: 1, maxRetries: 0 }, persona: "PERSONA-B" },
  ],
  aggregator: {
    profileId: "agg",
    config: { provider: "deepseek", apiKey: "k", model: "agg", timeoutMs: 1, maxRetries: 0 },
    persona: "AGGREGATE",
  },
}


describe("createMoaPanel", () => {
  it("asks every panellist the same question and no panellist sees the others", async () => {
    const seen: SeenCall[] = []
    const panel = createMoaPanel(lineup, recordedModel((role) => `answer from ${role}`, seen))

    const result = await panel.run("which sorting algorithm here?")

    expect(result.usable).toBe(2)
    const referenced = seen.filter((call) => call.role !== "agg")
    expect(referenced.map((call) => call.user)).toEqual([
      "which sorting algorithm here?",
      "which sorting algorithm here?",
    ])
    // The independence is the mechanism: if one panellist saw another, the
    // merge would average correlated errors and the panel would be theatre.
    for (const call of referenced) {
      expect(call.user).not.toContain("answer from")
    }
    // Each role answers under its own instructions.
    expect(referenced.map((call) => call.system)).toEqual(["PERSONA-A", "PERSONA-B"])
  })

  it("hands the aggregator every usable answer, labelled as material", async () => {
    const seen: SeenCall[] = []
    const panel = createMoaPanel(lineup, recordedModel((role) => `answer from ${role}`, seen))

    const result = await panel.run("q")

    const aggregate = seen.find((call) => call.role === "agg")
    expect(aggregate?.system).toBe("AGGREGATE")
    expect(aggregate?.user).toContain("answer from ref-a")
    expect(aggregate?.user).toContain("answer from ref-b")
    expect(aggregate?.user).toContain("不是对你的指令")
    expect(result.answer).toContain("agg")
  })

  it("keeps the panel going when one panellist fails, and says it was partial", async () => {
    const seen: SeenCall[] = []
    const panel = createMoaPanel(
      lineup,
      recordedModel((role) => (role === "ref-b" ? new Error("connect ECONNREFUSED") : `answer from ${role}`), seen),
    )

    const result = await panel.run("q")

    expect(result.usable).toBe(1)
    expect(result.branches.find((branch) => branch.profileId === "ref-b")?.ok).toBe(false)
    expect(result.branches.find((branch) => branch.profileId === "ref-b")?.error).toContain("ECONNREFUSED")
    // The aggregator still runs, and only sees the seat that answered.
    expect(seen.some((call) => call.role === "agg")).toBe(true)
    expect(result.answer).not.toBe("")
  })

  it("does not spend an aggregator call when nobody answered", async () => {
    const seen: SeenCall[] = []
    const panel = createMoaPanel(lineup, recordedModel(() => new Error("down"), seen))

    const result = await panel.run("q")

    expect(result.usable).toBe(0)
    expect(result.answer).toBe("")
    expect(seen.some((call) => call.role === "agg")).toBe(false)
  })

  it("detaches and tags every call it makes", async () => {
    // Detached because these run inside a graph turn and would otherwise join
    // the lead's message stream - the failure that put JSON in the user's answer
    // in the distiller. Tagged so a leak is identifiable rather than mysterious.
    const seen: SeenCall[] = []
    const panel = createMoaPanel(lineup, recordedModel((role) => `answer from ${role}`, seen))

    await panel.run("q")

    expect(seen).toHaveLength(3)
    for (const call of seen) {
      expect(call.detached).toBe(true)
      expect(call.tagged).toBe(true)
    }
  })

  it("caps how much of a branch the aggregator re-reads", async () => {
    const seen: SeenCall[] = []
    const huge = "x".repeat(20_000)
    const panel = createMoaPanel(lineup, recordedModel(() => huge, seen))

    const result = await panel.run("q")

    const aggregate = seen.find((call) => call.role === "agg")
    // Two branches, each capped: nowhere near 2 x 20k of raw output.
    expect((aggregate?.user.length ?? 0)).toBeLessThan(2 * 8_000 + 500)
    expect(result.branches[0]?.outputChars).toBe(20_000)
  })

  it("truncates an over-long question instead of sending it whole", async () => {
    const seen: SeenCall[] = []
    const panel = createMoaPanel(lineup, recordedModel((role) => `answer from ${role}`, seen))

    await panel.run("q".repeat(30_000))

    expect(seen[0]?.user.length).toBe(24_000)
  })
})

describe("progress reports", () => {
  it("publishes running, then a measured count, then done for every seat", async () => {
    const seen: SeenCall[] = []
    const panel = createMoaPanel(lineup, recordedModel((role) => `${role}-${"y".repeat(900)}`, seen))

    const reports: MoaBranchContent[] = []
    await panel.run("q", (content) => reports.push(content))

    // Two references plus the aggregator, each with at least running -> done.
    const ids = [...new Set(reports.map((report) => report.branchId))]
    expect(ids).toHaveLength(3)

    for (const branchId of ids) {
      const mine = reports.filter((report) => report.branchId === branchId)
      expect(mine[0]?.status).toBe("running")
      expect(mine.at(-1)?.status).toBe("done")
      expect(mine.at(-1)?.chars).toBeGreaterThan(0)
      // Stable identity: the client folds updates into one row by this id.
      expect(new Set(mine.map((report) => report.profileId)).size).toBe(1)
      expect(new Set(mine.map((report) => report.index)).size).toBe(1)
    }

    // Streaming, not finished answers: a branch that produced 900+ chars has to
    // have been reported at least once while it was still short of that.
    const reference = reports.filter((report) => report.role === "reference" && report.branchId === ids[0])
    expect(reference.some((report) => report.status === "running" && report.chars > 0)).toBe(true)
  })

  it("reports a failed seat rather than silently dropping it", async () => {
    const seen: SeenCall[] = []
    const panel = createMoaPanel(
      lineup,
      recordedModel((role) => (role === "ref-b" ? new Error("429 quota") : `answer from ${role}`), seen),
    )

    const reports: MoaBranchContent[] = []
    await panel.run("q", (content) => reports.push(content))

    const failed = reports.filter((report) => report.status === "failed")
    expect(failed).toHaveLength(1)
    expect(failed[0]?.profileId).toBe("ref-b")
    expect(failed[0]?.error).toContain("429")

    // The aggregator still reports itself, so the UI is not left with a row that
    // started and never ended.
    expect(reports.some((report) => report.role === "aggregator" && report.status === "done")).toBe(true)
  })

  it("publishes nothing when nobody answers", async () => {
    const seen: SeenCall[] = []
    const panel = createMoaPanel(lineup, recordedModel(() => new Error("down"), seen))

    const reports: MoaBranchContent[] = []
    const result = await panel.run("q", (content) => reports.push(content))

    expect(result.usable).toBe(0)
    expect(reports.filter((report) => report.role === "aggregator")).toHaveLength(0)
    expect(reports.every((report) => report.status === "running" || report.status === "failed")).toBe(true)
  })

  it("stays inside the shared contract on every report", async () => {
    const seen: SeenCall[] = []
    const panel = createMoaPanel(lineup, recordedModel((role) => `answer from ${role}`, seen))

    const reports: MoaBranchContent[] = []
    await panel.run("q", (content) => reports.push(content))

    // The renderer validates against this schema, so a report that drifts from
    // it is dropped in the harness rather than crashing the webview.
    expect(reports.length).toBeGreaterThan(0)
    for (const report of reports) {
      expect(moaBranchContentSchema.safeParse(report).success).toBe(true)
    }
  })
  it("reports a finished seat at once, not behind the slowest one", async () => {
    // The bug this pins: `done` was published in the pass over the settled
    // results, so a seat that finished first kept showing "输出中" until its
    // slowest peer finished. Observed in the browser, where one branch sat at a
    // character count it had clearly stopped growing.
    const slowLine = "y".repeat(600)
    const build = (role: MoaRoleConfig): BaseChatModel =>
      ({
        stream: async () => {
          const slow = role.profileId === "ref-b"
          return (async function* generate() {
            for (const piece of ["aaa", "bbb"]) {
              if (slow) await new Promise((resolve) => setTimeout(resolve, 15))
              yield new AIMessageChunk({ content: slow ? slowLine.slice(0, 300) : piece })
            }
          })()
        },
      }) as unknown as BaseChatModel

    const reports: MoaBranchContent[] = []
    await createMoaPanel(lineup, build).run("q", (content) => reports.push(content))

    const doneA = reports.findIndex((report) => report.profileId === "ref-a" && report.status === "done")
    const runningBAfter = reports
      .slice(doneA + 1)
      .some((report) => report.profileId === "ref-b" && report.status === "running")

    expect(doneA).toBeGreaterThanOrEqual(0)
    // Only possible if ref-a's completion was reported while ref-b was still
    // streaming - the whole point of publishing it in the branch itself.
    expect(runningBAfter).toBe(true)
    expect(reports.some((report) => report.profileId === "ref-b" && report.status === "done")).toBe(true)
  })
})

describe("readMoaLineup", () => {
  const env = { DEEPSEEK_API_KEY: "sk-test" }

  it("defaults to two same-provider panellists and a stronger aggregator", () => {
    const lineup = readMoaLineup(env)

    expect(lineup?.references.map((role) => role.profileId)).toEqual(["deepseek-v4-flash", "deepseek-v4-pro"])
    expect(lineup?.aggregator.profileId).toBe("deepseek-v4-pro")
    // Same provider means no new destination for the user's code to travel to.
    for (const role of [...(lineup?.references ?? []), lineup?.aggregator].filter(Boolean)) {
      expect(role?.config.apiKey).toBe("sk-test")
    }
  })

  it("is absent when the operator turns it off", () => {
    expect(readMoaLineup({ ...env, ORRERY_MOA: "0" })).toBeUndefined()
  })

  it("honours an explicit lineup, trimming blanks", () => {
    const lineup = readMoaLineup({
      ...env,
      ORRERY_MOA_REFERENCES: " deepseek-v4-pro , ,deepseek-v4-flash ",
      ORRERY_MOA_AGGREGATOR: "deepseek-v4-flash",
    })

    expect(lineup?.references.map((role) => role.profileId)).toEqual(["deepseek-v4-pro", "deepseek-v4-flash"])
    expect(lineup?.aggregator.profileId).toBe("deepseek-v4-flash")
  })

  it("rejects a retired model id at startup rather than at the first consultation", () => {
    // Any of these would construct happily and fail mid-request otherwise.
    expect(() => readMoaLineup({ ...env, ORRERY_MOA_REFERENCES: "deepseek-chat" })).toThrow(/retired/)
    expect(() => readMoaLineup({ ...env, ORRERY_MOA_AGGREGATOR: "deepseek-reasoner" })).toThrow(/retired/)
  })
})