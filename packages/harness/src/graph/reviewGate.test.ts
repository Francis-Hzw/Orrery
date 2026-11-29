import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import type { ChatGeneration, ChatResult } from "@langchain/core/outputs"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { MemorySaver, type BaseCheckpointSaver } from "@langchain/langgraph"
import { defaultTeam, type TeamConfig } from "@orrery/shared"
import { adaptTools } from "../tools/adapter"
import { ToolRegistry } from "../tools/registry"
import { createReportFindingsTool, FindingsLedger } from "../tools/findings"
import { createRespondFindingsTool } from "../tools/verdicts"
import { readFileTool, writeFileTool } from "../tools/fs"
import { defaultPolicy } from "../permissions/defaults"
import { scopeIdentity } from "./bootstrap"
import { agentTaskProgress, reviewActivityProgress } from "./lead"
import { NodeSqliteSaver } from "../persistence/checkpointer"
import { historyMessages } from "../server/history"
import { MAX_REVIEW_ROUNDS, REVIEW_STALL_LIMIT, routeAfterLead, routeAfterReview } from "./supervisor"
import { buildTeamRuntime } from "../team/runtime"

/**
 * The delivery gate, end to end, with stub models and the real tools.
 *
 * What this has to prove is not that a reviewer can be called - it is the three things
 * §8.3 pins and no unit of the previous stages had: a verified finding reaches the lead,
 * an unverified one does not reach anybody, and the loop stops on "nothing new this round"
 * rather than on anyone's opinion that it is fine. Assertion by prose would prove none of
 * that, so the checks are on the prompt the lead was actually given, on the state the
 * graph ended in, and on how many times each model was asked.
 */

let root: string
let workspace: string
const TARGET = "src/a.ts"
const ORIGINAL = "l1 头部说明\nconst re = /a.b/\nl3 尾部说明\n"

/** One model that says what it was told to say, and records every prompt it was shown. */
class ScriptedModel extends BaseChatModel {
  lc_name = () => "ScriptedModel"

  calls = 0
  seenPrompts: string[][] = []

  private index = 0

  constructor(private readonly turns: Array<AIMessage | Error>) {
    super({})
  }

  _llmType(): string {
    return "scripted"
  }

  bindTools(): this {
    return this
  }

  async _generate(result?: unknown): Promise<ChatResult> {
    this.calls += 1
    const messages = Array.isArray(result) ? result : []
    this.seenPrompts.push(
      messages.map((message) => {
        const content = (message as { content?: unknown }).content

        return typeof content === "string" ? content : JSON.stringify(content ?? "")
      }),
    )
    const turn = this.turns[this.index] ?? new AIMessage({ content: "TURN-EXHAUSTED" })
    this.index += 1
    if (turn instanceof Error) throw turn

    return { generations: [{ text: "", message: turn, type: "ChatGeneration" } as ChatGeneration] }
  }
}

function reviewTeam(): TeamConfig {
  const base = defaultTeam()
  base.enabled = true
  base.lead.model = null
  for (const expert of base.experts) {
    expert.model = { provider: "deepseek", model: "deepseek-v4-flash" }
    expert.enabled = expert.triggers.beforeDelivery || expert.id === "terra"
    // The reviewer holds nothing in config: what it gets is derived by the gate. Terra is
    // a writer, so the case "an expert changed the artifact" can be run at all.
    expert.capabilities = expert.id === "terra" ? ["read_file", "write_file"] : []
    if (!expert.triggers.beforeDelivery && expert.id !== "terra") expert.triggers = { onDemand: false, beforeDelivery: false }
  }

  return base
}

// Distinct tool_call ids per call: the ToolNode treats an id it has already answered as
// done, and two `w1`s in one transcript silently collapse into one write - which is how
// the second review round never happened.
const writeCall = (content: string, id = "w1") =>
  new AIMessage({ content: "", tool_calls: [{ id, name: "write_file", args: { path: TARGET, content }, type: "tool_call" }] })
const findingCall = (findings: unknown[]) =>
  new AIMessage({ content: "", tool_calls: [{ id: "f1", name: "report_findings", args: { findings }, type: "tool_call" }] })
const delegateToTerra = new AIMessage({
  content: "",
  tool_calls: [{ id: "h1", name: "delegate", args: { agent: "terra", brief: "把正则修掉", handles: [] }, type: "tool_call" }],
})

/*
 * Both findings are written against the file *after* the lead's edit, because the check
 * re-reads at report time. An earlier fixture quoted the pre-edit line, and the only way
 * the case could go green was for the write to have failed - which is how it stayed green
 * while the lead had no tools at all.
 */
const verified = { file: TARGET, line: 3, claim: "尾部说明和新写的正则对不上", evidence: "l3 尾部说明", severity: "blocker" }
const invented = { file: TARGET, line: 2, claim: "第 2 行没有正则表达式", evidence: "这行根本不是这个内容", severity: "warn" }

interface Built {
  ledger: FindingsLedger
  supervisor: ReturnType<typeof buildTeamRuntime>["supervisor"]
  leadModel: ScriptedModel
  reviewerModel: ScriptedModel
  writerModel: ScriptedModel
}

function gate(
  leadTurns: AIMessage[],
  reviewerTurns: Array<AIMessage | Error>,
  writerTurns: AIMessage[] = [new AIMessage({ content: "我没动文件" })],
  checkpointer: BaseCheckpointSaver = new MemorySaver(),
): Built {
  const ledger = new FindingsLedger()
  const registry = new ToolRegistry([readFileTool, writeFileTool, createReportFindingsTool(ledger)])
  const leadModel = new ScriptedModel(leadTurns)
  const reviewerModel = new ScriptedModel(reviewerTurns)
  const writerModel = new ScriptedModel(writerTurns)

  /*
   * The lead is given the real tools, and this is the reason the test can be trusted:
   * an earlier version passed `leadTools: []` and still went green, because the artifact
   * list was derived from the calls the lead had *made* - a `write_file` that failed with
   * "no such tool" counted as a changed file. Deriving it from what the write tools
   * actually recorded turned that case red immediately, which is the only proof that the
   * fixture is exercising a real edit.
   */
  const contextFor = (scope: Parameters<typeof scopeIdentity>[0] & { callId?: string }) => ({
    cwd: workspace,
    policy: defaultPolicy([workspace], path.join(root, "home")),
    findings: ledger,
    ...scopeIdentity(scope),
  })
  const leadTools = adaptTools(new ToolRegistry([readFileTool, writeFileTool, createRespondFindingsTool(ledger)]), contextFor)

  const built = buildTeamRuntime({
    team: reviewTeam(),
    leadModel,
    leadTools,
    buildLeadMessages: (state) => state.messages,
    toolRegistry: registry,
    findings: ledger,
    // The re-check needs the same roots the tools resolve against. Left this out and the
    // whole gate quietly disables itself - which is the right failure mode for a missing
    // dependency, and the reason it is spelled out here rather than defaulted.
    reviewRoots: { cwd: workspace, workspaceRoots: [workspace] },
    toolsFor: (subset) => adaptTools(subset, contextFor),
    // One model per agent id: the reviewer is the only one enabled by default, so the
    // writer is wired only in the cases that enable it.
    modelFor: (agentId) => (agentId === "terra" ? writerModel : reviewerModel),
    checkpointer,
  })

  return { ledger, supervisor: built.supervisor, leadModel, reviewerModel, writerModel }
}

/** Every ToolMessage must answer a call some AIMessage made - §S2b's closure rule. */
function danglingToolMessages(messages: readonly BaseMessage[]): string[] {
  const called = new Set(
    messages.flatMap((message) => ((message as AIMessage).tool_calls ?? []).map((call) => call.id ?? "")),
  )

  return messages
    .filter((message): message is ToolMessage => message instanceof ToolMessage)
    .filter((message) => !called.has(message.tool_call_id ?? ""))
    .map((message) => `${String(message.name)}:${message.tool_call_id}`)
}

/** Every message's text, for the assertions that are about what somebody was shown. */
function textOf(message: BaseMessage): string {
  const content = (message as { content?: unknown }).content

  return typeof content === "string" ? content : JSON.stringify(content ?? "")
}

function seedTarget(): void {
  fs.mkdirSync(path.dirname(path.join(workspace, TARGET)), { recursive: true })
  fs.writeFileSync(path.join(workspace, TARGET), ORIGINAL, { encoding: "utf8" })
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-gate-")))
  workspace = path.join(root, "proj")
})

beforeAll(seedTarget)

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("the routing decision", () => {
  const gateOff = { reviewReady: false, roundsLeft: false, recheckPending: false }

  it("intercepts an answer only when there is an artifact and budget left", () => {
    const finished = { pending: null, hops: 0 }

    expect(routeAfterLead(finished, ["saturn"], 6, gateOff)).toBe("answer")
    expect(routeAfterLead(finished, ["saturn"], 6, { ...gateOff, reviewReady: true, roundsLeft: false })).toBe("answer")
    expect(routeAfterLead(finished, ["saturn"], 6, { ...gateOff, reviewReady: true, roundsLeft: true })).toBe("review")
  })

  it("re-checks a delivered list before it reviews anything new", () => {
    // Order matters here: after the author's turn, the one thing worth saying is what the
    // harness can still see in the files. Sending that turn to another reviewer instead
    // would both cost a call and lose the comparison.
    const finished = { pending: null, hops: 0 }

    expect(routeAfterLead(finished, ["saturn"], 6, { ...gateOff, recheckPending: true })).toBe("recheck")
    expect(routeAfterLead(finished, ["saturn"], 6, { reviewReady: true, roundsLeft: true, recheckPending: true })).toBe("recheck")
    // And a mid-flight delegation is still a delegation.
    const hopping = { pending: { agentId: "terra", brief: "x", handles: [], callId: "h1" }, hops: 0 }

    expect(routeAfterLead(hopping, ["terra", "saturn"], 6, { reviewReady: true, roundsLeft: true, recheckPending: true })).toBe("expert")
  })

  it("does not interrupt a delegation for a review", () => {
    // The gate fires on an answer. A turn that ends by handing work to an expert is
    // mid-flight, and routing it to the reviewer would drop the hop.
    const hopping = { pending: { agentId: "terra", brief: "x", handles: [], callId: "h1" }, hops: 0 }

    expect(routeAfterLead(hopping, ["terra", "saturn"], 6, { reviewReady: true, roundsLeft: true, recheckPending: false })).toBe("expert")
  })

  it("stops on a round with nothing new, and on the ceiling", () => {
    expect(routeAfterReview({ reviewRounds: 1, stall: 0 }, MAX_REVIEW_ROUNDS, REVIEW_STALL_LIMIT)).toBe("lead")
    expect(routeAfterReview({ reviewRounds: 1, stall: REVIEW_STALL_LIMIT }, MAX_REVIEW_ROUNDS, REVIEW_STALL_LIMIT)).toBe("end")
    expect(routeAfterReview({ reviewRounds: MAX_REVIEW_ROUNDS, stall: 0 }, MAX_REVIEW_ROUNDS, REVIEW_STALL_LIMIT)).toBe("end")
  })
})

describe("the gate running", () => {
  it.each([
    { scenario: "no findings", findings: [] },
    { scenario: "only unverified findings", findings: [invented] },
    { scenario: "reviewer failure", findings: [] },
  ])("replays a reviewer with $scenario after closing and reopening SQLite", async ({ scenario, findings }) => {
    seedTarget()
    const tag = scenario.replace(/ /g, "-")
    const failed = scenario === "reviewer failure"
    const database = path.join(root, `review-${tag}.sqlite`)
    const config = { configurable: { thread_id: `gate-empty-${tag}` } }
    const saver = NodeSqliteSaver.fromFilePath(database)
    const run = gate(
      [writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"), new AIMessage({ content: "改好了" })],
      failed ? [new Error("reviewer unavailable")] : [findingCall(findings), new AIMessage({ content: scenario })],
      undefined,
      saver,
    )
    const live: NonNullable<ReturnType<typeof agentTaskProgress>>[] = []
    try {
      const stream = await run.supervisor.stream(
        { messages: [new HumanMessage({ content: "修一下" })] },
        { ...config, streamMode: ["custom"] },
      )
      for await (const item of stream as AsyncIterable<unknown>) {
        const row = agentTaskProgress(Array.isArray(item) ? item[1] : item)
        if (row !== undefined && row.status !== "running") live.push(row)
      }
      expect(live).toHaveLength(1)
      expect(live[0]).toMatchObject({ hopId: "review-1", agentId: "saturn", status: failed ? "failed" : "done" })
      if (failed) expect(live[0]?.error).toContain("reviewer unavailable")
      const state = await run.supervisor.getState(config)
      expect(state.values).toMatchObject({ reviewRounds: 1, stall: 1, deliveredKeys: [] })
      expect(danglingToolMessages(state.values.messages)).toEqual([])
      expect(run.leadModel.calls).toBe(2)
      expect(run.reviewerModel.calls).toBe(failed ? 1 : 2)
    } finally {
      saver.close()
    }

    // A new connection and the real replay mapper: an in-memory record cannot satisfy this.
    const reopened = NodeSqliteSaver.fromFilePath(database)
    try {
      const stored = await reopened.readMessageLog(config.configurable.thread_id)
      const replay = historyMessages(stored)
      const rows = replay.filter((message) => message.role === "activity")
      expect(rows).toHaveLength(1)
      expect(rows[0]).toEqual({
        id: "hop-review-1", role: "activity", activityType: "orrery.agent.task", content: live[0],
      })
      expect(new Set(replay.map((message) => message.id)).size).toBe(replay.length)
      expect(historyMessages(await reopened.readMessageLog(config.configurable.thread_id))).toEqual(replay)
      expect(replay.filter((message) => message.role === "assistant").at(-1)).toMatchObject({ content: "改好了" })
      expect(JSON.stringify(replay)).not.toContain(invented.claim)
    } finally {
      reopened.close()
    }
  })

  it("shows the lead the confirmed finding, and never the invented one", async () => {
    seedTarget()
    const run = gate(
      [writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"), new AIMessage({ content: "改好了" }), new AIMessage({ content: "按评审意见我确认了那行" }), new AIMessage({ content: "第 3 行保留，因为它是给读者看的占位说明" })],
      [findingCall([verified, invented]), new AIMessage({ content: "读完了" }), findingCall([verified]), new AIMessage({ content: "还是那条" })],
    )

    const final = await run.supervisor.invoke(
      { messages: [new HumanMessage({ content: "把 a.ts 的正则修一下" })], hops: 0, refusals: 0, pending: null, reviewRounds: 0, stall: 0, verdictPrompts: 0, recheckNagged: 0, deliveredKeys: [] },
      { configurable: { thread_id: "gate-confirmed" } },
    )

    // The lead was shown the checked claim with its line, after the review happened.
    const leadPrompt = (run.leadModel.seenPrompts.at(-1) ?? []).join("\n")
    expect(leadPrompt).toContain("交付闸门")
    expect(leadPrompt).toContain(verified.claim)
    expect(leadPrompt).toContain("l3 尾部说明")
    // The fabricated quote never reached it - not labelled, not counted-as-content, not at
    // all. Only the count of what was filtered appears.
    expect(leadPrompt).not.toContain(invented.claim)
    expect(leadPrompt).toContain("另有 1 条未通过核验")

    // The reviewer's answer closes no call the lead made: a dangling ToolMessage would be
    // the malformed-request shape that bit this project before.
    expect(danglingToolMessages(final.messages)).toEqual([])
    expect(final.messages.filter((message: BaseMessage) => message instanceof ToolMessage && message.name === "saturn")).toHaveLength(0)


    // One review round, then the re-check. The quoted line is still exactly there, so the
    // author gets one more turn and that turn is the only extra model call in the run -
    // which is what keeps this a report instead of a loop.
    // One review round; two re-checks. The first found a blocker nobody had answered and
    // chased it, the second settled the tally - and the author's turn in between is what
    // the chase bought. `recheckNagged` is 0 at the end because the second re-check
    // correctly had nothing left to ask for.
    expect(final.reviewRounds).toBe(1)
    expect(final.deliveredKeys).toHaveLength(1)
    expect(final.verdictPrompts).toBe(1)
    expect(final.recheckNagged).toBe(0)
    expect(run.leadModel.calls).toBe(5)
    expect(run.reviewerModel.calls).toBe(2)

    const reports = final.messages.map(textOf).filter((text) => text.includes("交付闸门 · 复核"))
    expect(reports).toHaveLength(2)
    expect(reports[0]).toContain("仍然成立 1 条")
    expect(reports[0]).toContain("调用 respond_findings")
    // The second ask would be nagging, not gating.
    expect(reports[1]).not.toContain("调用 respond_findings")
    expect(reports[1]).toContain("未表态")
  })

  it("says 无法判断 when the author moved the line, instead of calling it fixed", async () => {
    // The honest half of the re-check: a quote that no longer matches proves the line
    // changed, not that the problem was solved. Getting this wrong is how a review gate
    // starts signing off work it never looked at.
    seedTarget()
    const run = gate(
      [
        writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"),
        new AIMessage({ content: "改好了" }),
        writeCall("l1 头部说明\nconst re = /a\\b/\n// 使用处见 index.ts\n", "w2"),
        new AIMessage({ content: "第 3 行的占位文本我删掉了" }),
      ],
      [findingCall([{ ...verified, severity: "warn" }]), new AIMessage({ content: "读完了" })],
    )

    const final = await run.supervisor.invoke(
      {
        messages: [new HumanMessage({ content: "改吧" })],
        hops: 0,
        refusals: 0,
        pending: null,
        reviewRounds: 0,
        stall: 0,
       
        recheckNagged: 0,
        verdictPrompts: 0,
        deliveredKeys: [],
      },
      { configurable: { thread_id: "gate-changed" } },
    )
    const report = final.messages.map(textOf).filter((text) => text.includes("交付闸门 · 复核")).at(-1) ?? ""

    expect(report).toContain("仍然成立 0 条")
    expect(report).toContain("机器无法判断问题是否解决")
    for (const claim of ["已修复", "可以交付", "已解决", "无问题"]) {
      expect(report).not.toContain(claim)
    }
    // `warn` is the severity an author may leave unadjudicated: it is reported as 未表态,
    // but it does not buy another turn. That difference is the only thing making `severity`
    // something other than a label on a finding.
    expect(report).toContain("未表态 1 条")
    expect(final.recheckNagged).toBe(0)
    expect(final.verdictPrompts).toBe(0)
    // The unadjudicated warn is still reported, and the loop then took its
    // second look at the changed file rather than stopping at the first.
    expect(final.reviewRounds).toBe(2)
    expect(run.leadModel.calls).toBe(5)
  })

  it("chases an unanswered blocker once, then ships with the gap named", async () => {
    seedTarget()
    const run = gate(
      [
        writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"),
        new AIMessage({ content: "改好了" }),
        new AIMessage({ content: "第 3 行留着，读者需要它" }),
        new AIMessage({ content: "我坚持不改，也不去表态" }),
      ],
      [findingCall([verified]), new AIMessage({ content: "读完了" })],
    )

    const final = await run.supervisor.invoke(
      {
        messages: [new HumanMessage({ content: "改吧" })],
        hops: 0,
        refusals: 0,
        pending: null,
        reviewRounds: 0,
        stall: 0,
       
        recheckNagged: 0,
        verdictPrompts: 0,
        deliveredKeys: [],
      },
      { configurable: { thread_id: "gate-nag" } },
    )
    const reports = final.messages.map(textOf).filter((text) => text.includes("交付闸门 · 复核"))

    // The first re-check asked, the second did not, and neither one held the answer back:
    // the budget bounds the nag, never the delivery.
    expect(reports.length).toBe(2)
    expect(reports[0]).toContain("调用 respond_findings")
    expect(reports[1]).not.toContain("调用 respond_findings")
    expect(reports[1]).toContain("未表态")
    expect(final.recheckNagged).toBe(0)
    expect(final.verdictPrompts).toBe(1)
  })

  it("counts the verdicts the author really gave and refuses the ones it invented", async () => {
    seedTarget()
    const answer = (verdicts: unknown[]) =>
      new AIMessage({ content: "", tool_calls: [{ id: "v1", name: "respond_findings", args: { verdicts }, type: "tool_call" }] })
    const run = gate(
      [
        writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"),
        new AIMessage({ content: "改好了" }),
        answer([
          { file: TARGET, line: 3, verdict: "reject", reason: "第 3 行是给读者的占位说明，不是代码" },
          { file: "src/never-flagged.ts", line: 99, verdict: "adopt", reason: "没人提过这条，答了也不算数" },
        ]),
        new AIMessage({ content: "第 3 行保留，理由已说明" }),
      ],
      [findingCall([verified]), new AIMessage({ content: "读完了" })],
    )

    const final = await run.supervisor.invoke(
      {
        messages: [new HumanMessage({ content: "改吧" })],
        hops: 0,
        refusals: 0,
        pending: null,
        reviewRounds: 0,
        stall: 0,
       
        recheckNagged: 0,
        verdictPrompts: 0,
        deliveredKeys: [],
      },
      { configurable: { thread_id: "gate-verdicts" } },
    )
    const report = final.messages.map(textOf).filter((text) => text.includes("交付闸门 · 复核")).at(-1) ?? ""

    // One real verdict counted, the invented address refused, and no chase needed: this is
    // the moment `severity` stops being decoration - a blocker closed by name is closed.
    expect(report).toContain("采纳 0 条 · 驳回 1 条 · 未表态 0 条")
    expect(report).not.toContain("调用 respond_findings")
    expect(final.recheckNagged).toBe(0)
  })

  it("ends the loop when a round brings nothing new, even if files changed again", async () => {
    seedTarget()
    const run = gate(
      [
        writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"),
        new AIMessage({ content: "改好了" }),
        writeCall("l1 头部说明\nconst re = /a\\b/c\nl3 尾部说明\n", "w2"),
        new AIMessage({ content: "又改了一次" }),
        new AIMessage({ content: "就这样交付" }),
      ],
      // Round two reports the same finding the lead was already given: repeating yourself
      // is not progress, and this is the counter that stops the loop rather than the
      // reviewer's opinion that things are fine.
      [findingCall([verified]), new AIMessage({ content: "第一轮" }), findingCall([verified]), new AIMessage({ content: "第二轮，还是那条" })],
    )

    const final = await run.supervisor.invoke(
      {
        messages: [new HumanMessage({ content: "修一下" })],
        hops: 0,
        refusals: 0,
        pending: null,
        reviewRounds: 0,
        stall: 0,
       
        deliveredKeys: [],
      },
      { configurable: { thread_id: "gate-stall" } },
    )

        expect(final.reviewRounds).toBe(2)
    expect(final.stall).toBe(REVIEW_STALL_LIMIT)
    // The stalled round delivered nothing new, so the same finding was put in front of the
    // lead exactly once, and the second review round cost the author no extra turn.
    expect(final.deliveredKeys).toHaveLength(1)
    // The nag fired once (spending the budget) and the run then ended on the stalled
    // second round, not on the nag: a repeated finding is not progress.
    expect(final.verdictPrompts).toBe(1)
    expect(final.recheckNagged).toBe(0)
    expect(run.leadModel.calls).toBe(6)
    expect(run.reviewerModel.calls).toBe(4)
    const receipts = final.messages.filter((message: BaseMessage) => message.additional_kwargs.orreryHop !== undefined)
    expect(receipts.map((message: BaseMessage) => message.additional_kwargs.orreryHop)).toMatchObject([
      { hopId: "review-1", status: "done" }, { hopId: "review-2", status: "done" },
    ])
  })

  it("does not spend a review on a turn that touched no file", async () => {
    seedTarget()
    const run = gate([new AIMessage({ content: "这个文件第二行是 const re = /a.b/" })], [findingCall([verified]), new AIMessage({ content: "读完了" })])

    const final = await run.supervisor.invoke(
      { messages: [new HumanMessage({ content: "a.ts 第二行写了什么" })], hops: 0, refusals: 0, pending: null, reviewRounds: 0, stall: 0, verdictPrompts: 0, recheckNagged: 0, deliveredKeys: [] },
      { configurable: { thread_id: "gate-readonly" } },
    )

    expect(run.reviewerModel.calls).toBe(0)
    expect(final.reviewRounds).toBe(0)
    expect(run.leadModel.calls).toBe(1)
  })

  it("the reviewer gets its exit even when nobody granted it", async () => {
    // The capability list in team.json says `[]` for saturn. Without the derived grant
    // the gate would run a model that cannot report anything - a review round that
    // silently finds nothing, which is the failure shape this project keeps meeting.
    //
    // Asserted as *delivery*, not as prompt text: an earlier version of this test looked
    // for the string "report_findings" in the reviewer's prompt, which the brief itself
    // contains, and so stayed green while the tool was never bound at all.
    seedTarget()
    const run = gate(
      [writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"), new AIMessage({ content: "改好了" }), new AIMessage({ content: "确认了" })],
      [findingCall([verified]), new AIMessage({ content: "读完了" }), findingCall([]), new AIMessage({ content: "没有了" })],
    )

    const final = await run.supervisor.invoke(
      { messages: [new HumanMessage({ content: "修一下" })], hops: 0, refusals: 0, pending: null, reviewRounds: 0, stall: 0, verdictPrompts: 0, recheckNagged: 0, deliveredKeys: [] },
      { configurable: { thread_id: "gate-grant" } },
    )

    // A submitted finding that was bound, checked, and handed over - the only chain in
    // which an unbound tool ends differently.
    expect(final.deliveredKeys).toHaveLength(1)
    expect((run.leadModel.seenPrompts.at(-1) ?? []).join("\n")).toContain(verified.claim)
    // And the round the gate read is closed: nothing left for the next turn to reuse.
    expect(run.ledger.peek("gate-grant").verified).toHaveLength(0)
  })

  it("fires for a file an expert changed, not only for one the lead changed", async () => {
    /*
     * The shape the transcript cannot see: terra's `write_file` lives in terra's own
     * thread, so a gate built by scanning the lead's messages would call this turn
     * artifact-free and skip the review of exactly the code a team is most likely to
     * get wrong. The ledger is how the write reaches the gate instead.
     */
    seedTarget()
    const run = gate(
      [delegateToTerra, new AIMessage({ content: "Terra 修完了，我确认过" }), new AIMessage({ content: "按评审意见收尾" })],
      [findingCall([verified]), new AIMessage({ content: "读完了" }), findingCall([]), new AIMessage({ content: "没有了" })],
      [writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"), new AIMessage({ content: "改好了" })],
    )

    const final = await run.supervisor.invoke(
      { messages: [new HumanMessage({ content: "让 terra 修正则" })], hops: 0, refusals: 0, pending: null, reviewRounds: 0, stall: 0, verdictPrompts: 0, recheckNagged: 0, deliveredKeys: [] },
      { configurable: { thread_id: "gate-expert-write" } },
    )

    // The reviewer was pointed at the file terra wrote - resolved, since that is what the
    // write tool actually touched.
    const reviewerSaw = (run.reviewerModel.seenPrompts[0] ?? []).join("\n").replace(/\\/g, "/")
    expect(reviewerSaw).toContain("/src/a.ts")
    expect((run.leadModel.seenPrompts.at(-1) ?? []).join("\n")).toContain(verified.claim)
    expect(final.reviewRounds).toBe(1)
    // Terra's turn closed its own tool call, and the review round added no dangling one.
    expect(danglingToolMessages(final.messages)).toEqual([])
  })

  it("stops at the ceiling when every round keeps finding something new", async () => {
    seedTarget()
    // Quoting what line 1 says *after* the second write: the check re-reads at report
    // time, so a finding about a stale line is dropped - and this test needs round two to
    // bring something genuinely new, or it measures the stall path instead of the ceiling.
    const other = { ...verified, line: 1, evidence: "l1 头部说明（改了）", claim: "头部说明和代码不一致" }
    const run = gate(
      // Each round needs a new artifact to review, so the lead writes again between them:
      // the ceiling is what ends this run, and the only way to show that is to keep the
      // gate genuinely unsatisfied.
      [
        writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"),
        new AIMessage({ content: "改好了" }),
        writeCall("l1 头部说明（改了）\nconst re = /a\\b/\nl3 尾部说明\n", "w2"),
        new AIMessage({ content: "又改了" }),
        new AIMessage({ content: "不该再有第三次" }),
      ],
      [findingCall([verified]), new AIMessage({ content: "第一轮" }), findingCall([other]), new AIMessage({ content: "第二轮" })],
    )

    const final = await run.supervisor.invoke(
      { messages: [new HumanMessage({ content: "改吧" })], hops: 0, refusals: 0, pending: null, reviewRounds: 0, stall: 0, verdictPrompts: 0, recheckNagged: 0, deliveredKeys: [] },
      { configurable: { thread_id: "gate-ceiling" } },
    )

    // Two rounds, each with something new: the budget is what ends it, not agreement.
    expect(final.reviewRounds).toBe(MAX_REVIEW_ROUNDS)
    expect(final.stall).toBe(0)
    expect(final.deliveredKeys).toHaveLength(2)
    // Five author calls, not four: the re-check between the rounds found the quoted line
    // still exactly where the reviewer said it was, and "still visible" is what buys the
    // author another turn. The ceiling then stops the loop, so the scripted sixth turn -
    // a third review - never happens.
    expect(run.leadModel.calls).toBe(6)
    expect(run.reviewerModel.calls).toBe(4)
    expect(danglingToolMessages(final.messages)).toEqual([])
  })

  it("streams a re-check row that survives the schema the row is registered with", async () => {
    /*
     * Every case above asserts on the durable message, and the message is never parsed: it
     * is a string handed straight to the model. The row is the other half of the same
     * report object, and it goes through `reviewActivityContentSchema` on its way out of
     * the stream - so a payload whose counts disagree with its own rows fails there, draws
     * nothing, and leaves a run whose transcript looks perfectly reviewed while the window
     * shows no re-check at all. That is exactly what happened in the packaged build, and
     * nothing in this file could see it because nothing in this file streamed.
     */
    seedTarget()
    const run = gate(
      [
        writeCall("l1 头部说明\nconst re = /a\\b/\nl3 尾部说明\n"),
        new AIMessage({ content: "改好了" }),
        new AIMessage({ content: "第 3 行保留，因为它是给读者看的占位说明" }),
      ],
      [findingCall([verified]), new AIMessage({ content: "读完了" })],
    )

    const chunks: unknown[] = []
    const stream = await run.supervisor.stream(
      { messages: [new HumanMessage({ content: "把 a.ts 的正则修一下" })], hops: 0, refusals: 0, pending: null, reviewRounds: 0, stall: 0, verdictPrompts: 0, recheckNagged: 0, deliveredKeys: [] },
      { configurable: { thread_id: "gate-streamed-row" }, streamMode: ["custom"] },
    )
    for await (const item of stream as AsyncIterable<unknown>) {
      chunks.push(Array.isArray(item) ? item[1] : item)
    }

    const reviews = chunks.filter((chunk) => (chunk as { type?: string })?.type === "agent-review")
    // The gate ran, so it emitted: an empty list here would mean the node never wrote,
    // which is a different failure and must not be allowed to look like a passing test.
    expect(reviews.length).toBeGreaterThan(0)
    for (const chunk of reviews) {
      expect(reviewActivityProgress(chunk)).toBeDefined()
    }

    /*
     * And the durable half, which is all a replay has: the report on the SystemMessage has
     * to be the chunk that was just shown, not a second reading of the ledger. History
     * rebuilds the row from it (`server/history.ts`), so if these two ever disagree, the
     * reopened conversation paints numbers the live run never said out loud.
     */
    const state = await run.supervisor.getState({ configurable: { thread_id: "gate-streamed-row" } })
    const stored = ((state?.values as { messages?: SystemMessage[] }).messages ?? []).filter(
      (entry) => (entry.additional_kwargs as Record<string, unknown> | undefined)?.orreryReview !== undefined,
    )

    expect(stored.length).toBe(reviews.length)
    for (const [index, message] of stored.entries()) {
      const durable = ((message.additional_kwargs as Record<string, unknown> | undefined)?.orreryReview ?? {}) as Record<string, unknown>
      expect({ type: "agent-review", ...durable }).toEqual(reviews[index])
    }

    /*
     * The reviewer's own row. Its hop result is dropped on purpose (a ToolMessage closing a
     * call the lead never made is the malformed-request shape), so without the record
     * travelling on the findings message the live board would show a Saturn row that no
     * reopened conversation can produce.
     */
    const withHop = ((state?.values as { messages?: SystemMessage[] }).messages ?? []).filter(
      (entry) => (entry.additional_kwargs as Record<string, unknown> | undefined)?.orreryHop !== undefined,
    )

    expect(withHop).toHaveLength(1)
    expect(withHop[0]?.additional_kwargs).toMatchObject({
      orreryHop: { hopId: "review-1", agentId: "saturn", status: "done" },
    })
    expect(textOf(withHop[0]!)).toContain("交付闸门")
  })
})
