import { describe, expect, it } from "vitest"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import type { ChatGeneration, ChatResult } from "@langchain/core/outputs"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { RunnableConfig } from "@langchain/core/runnables"
import { MemorySaver } from "@langchain/langgraph"
import { defaultTeam, type TeamConfig } from "@orrery/shared"
import { ToolRegistry } from "../tools/registry"
import { DELEGATE_TOOL } from "../graph/agentGraph"
import { buildTeamRuntime, delegateToolDef } from "./runtime"

/**
 * What the wiring must guarantee, tested with scripted models.
 *
 * The property worth the most here is transcript isolation: an expert runs a whole
 * agent loop (its own assistant messages, possibly its own tool calls), and the lead
 * should see one ToolMessage - the answer to the call it made. That is what a shared
 * `messages` channel name would silently break, and a run that "works" while showing
 * the model someone else's scratch work is the kind of defect that reads as the
 * model misbehaving.
 */

class ScriptedModel extends BaseChatModel {
  lc_name = () => "ScriptedModel"

  calls = 0

  /** How many messages each model call was handed - the isolation probe. */
  seenPromptSizes: number[] = []

  /** The text of every prompt, to prove the brief arrived without the conversation. */
  seenPrompts: string[][] = []

  private index = 0

  constructor(
    private readonly turns: AIMessage[],
    readonly label: string,
  ) {
    super({})
  }

  _llmType(): string {
    return "scripted"
  }

  async _generate(result?: unknown): Promise<ChatResult> {
    this.calls += 1
    const messages = Array.isArray(result) ? result : []
    this.seenPromptSizes.push(messages.length)
    this.seenPrompts.push(
      messages.map((message) => {
        const content = (message as { content?: unknown }).content

        return typeof content === "string" ? content : JSON.stringify(content ?? "")
      }),
    )
    const turn = this.turns[this.index] ?? new AIMessage({ content: `${this.label}:TURN-EXHAUSTED` })
    this.index += 1

    return { generations: [{ text: "", message: turn, type: "ChatGeneration" } as ChatGeneration] }
  }
}

function team(overrides: Partial<TeamConfig> = {}): TeamConfig {
  const base = defaultTeam()
  base.enabled = true
  for (const expert of base.experts) expert.capabilities = []

  return { ...base, ...overrides }
}

function runtime(leadTurns: AIMessage[], expertTurns: AIMessage[], source = team()) {
  const leadModel = new ScriptedModel(leadTurns, "lead")
  const expertModel = new ScriptedModel(expertTurns, "terra")
  const models: Record<string, ScriptedModel> = { terra: expertModel }

  const saver = new MemorySaver()

  const built = buildTeamRuntime({
    team: source,
    leadModel,
    leadTools: [],
    buildLeadMessages: (state) => state.messages,
    toolRegistry: new ToolRegistry([]),
    toolsFor: () => [],
    modelFor: (agentId) => models[agentId] ?? leadModel,
    checkpointer: saver,
  })

  return { built, leadModel, expertModel, saver }
}

const hopCall = new AIMessage({
  content: "",
  tool_calls: [{ id: "hop-1", name: "delegate", args: { agent: "terra", brief: "改 a.ts", handles: ["conclusion:7c"] }, type: "tool_call" }],
})

describe("delegateToolDef", () => {
  it("names the roster in the description the model reads", () => {
    const description = delegateToolDef([{ id: "terra" }, { id: "saturn" }]).description

    expect(description).toContain("terra, saturn")
    expect(description).toContain("does not see this conversation")
  })

  it("answers an off-roster call instead of ending the run", async () => {
    const delegate = delegateToolDef([{ id: "terra" }])
    const answer = await (delegate.func as (input: unknown, run?: unknown) => Promise<string>)({ agent: "ghost", brief: "x" })

    expect(answer).toMatch(/没有名为 "ghost"/)
    expect(answer).toMatch(/terra/)
  })
})

describe("buildTeamRuntime", () => {
  it("exposes only enabled experts to the lead", () => {
    const source = team()
    source.experts[2] = { ...source.experts[2]!, enabled: false }
    const { built } = runtime([new AIMessage({ content: "自己来" })], [new AIMessage({ content: "x" })], source)

    expect(built.expertIds).toEqual(["mercury", "terra"])
  })

  it("gives the expert its own checkpoint thread and answers the lead's call only", async () => {
    const { built, leadModel, expertModel } = runtime(
      [hopCall, new AIMessage({ content: "按 Terra 的结果收尾" })],
      [new AIMessage({ content: "改了 a.ts:12" })],
    )

    const final = await built.supervisor.invoke(
      { messages: [new HumanMessage({ content: "把 a.ts 改掉" })], hops: 0, refusals: 0, pending: null },
      { configurable: { thread_id: "T" } },
    )

    // What the expert was actually shown: its own system prompt and the brief - not
    // the conversation. This is the telephone-game guard made testable: a summary
    // cannot quietly stand in for the original if the original was never handed over,
    // and anything the expert cites has to come from a handle it opened itself.
    expect(expertModel.seenPromptSizes).toEqual([2])
    const expertSaw = (expertModel.seenPrompts[0] ?? []).join("\n")
    expect(expertSaw).toContain("改 a.ts")
    // The handles travelled, so the expert can open the original instead of
    // trusting the lead's paraphrase.
    expect(expertSaw).toContain("conclusion:7c")
    // And the conversation itself did not.
    expect(expertSaw).not.toContain("把 a.ts 改掉")
    // The lead, by contrast, accumulates: user turn, its own call, the answer, then
    // the conclusion turn.
    expect(leadModel.seenPromptSizes[0]).toBe(1)
    expect(leadModel.seenPromptSizes[1] ?? 0).toBeGreaterThan(2)

    // The lead was asked exactly twice: once to decide, once to conclude after the
    // hop answered.
    expect(leadModel.calls).toBe(2)
    expect(expertModel.calls).toBe(1)

    const answered = final.messages.filter((m) => m instanceof ToolMessage) as ToolMessage[]
    expect(answered).toHaveLength(1)
    expect(String(answered[0]?.tool_call_id)).toBe("hop-1")
    expect(String(answered[0]?.content)).toBe("改了 a.ts:12")

    // Transcript isolation: the expert's own assistant turn never reaches the lead.
    // Two ai messages = the lead's decision turn and its conclusion, nothing else.
    const roles = final.messages.map((m) => m.getType?.())
    expect(roles.filter((role) => role === "ai")).toHaveLength(2)
  })

  it("reports a failing expert rather than returning silence", async () => {
    const source = team()
    const leadModel = new ScriptedModel([hopCall, new AIMessage({ content: "收尾" })], "lead")
    const broken = new ScriptedModel([new AIMessage({ content: "" })], "terra")
    broken._generate = async () => {
      throw new Error("provider 429")
    }

    const built = buildTeamRuntime({
      team: source,
      leadModel,
      leadTools: [],
      buildLeadMessages: (state) => state.messages,
      toolRegistry: new ToolRegistry([]),
      toolsFor: () => [],
      modelFor: (agentId) => (agentId === "terra" ? broken : leadModel),
      checkpointer: new MemorySaver(),
    })

    const final = await built.supervisor.invoke(
      { messages: [new HumanMessage({ content: "把 a.ts 改掉" })], hops: 0, refusals: 0, pending: null },
      { configurable: { thread_id: "T-fail" } },
    )

    expect(final.lastOutcome?.ok).toBe(false)
    expect(String(final.lastOutcome?.text)).toMatch(/429/)

    const answered = final.messages.filter((m) => m instanceof ToolMessage) as ToolMessage[]
    expect(String(answered[0]?.content)).toMatch(/执行失败/)
  })

  it("keeps the conversation away from the expert even when the lead is chatty", async () => {
    // Isolation comes from the expert's prompt builder, not from what the hop hands
    // it, so the test has to overload the parent's messages to prove anything: with a
    // long transcript the expert still sees exactly system + brief.
    const noisy = [
      new HumanMessage({ content: "第一轮的问题" }),
      new AIMessage({ content: "第一轮的回答" }),
      new HumanMessage({ content: "把 a.ts 改掉" }),
    ]
    const { built, expertModel } = runtime([hopCall, new AIMessage({ content: "收尾" })], [new AIMessage({ content: "ok" })])

    await built.supervisor.invoke({ messages: noisy, hops: 0, refusals: 0, pending: null }, { configurable: { thread_id: "T-noisy" } })

    const expertSaw = (expertModel.seenPrompts[0] ?? []).join("\n")

    expect(expertModel.seenPromptSizes).toEqual([2])
    expect(expertSaw).toContain("改 a.ts")
    expect(expertSaw).not.toContain("第一轮")
  })

  it("answers an off-roster delegation without running any expert", async () => {
    const offRoster = new AIMessage({
      content: "",
      tool_calls: [{ id: "hop-x", name: DELEGATE_TOOL, args: { agent: "ghost", brief: "x" }, type: "tool_call" }],
    })
    const { built, expertModel } = runtime([offRoster, new AIMessage({ content: "那我自己来" })], [new AIMessage({ content: "不该跑" })])

    const final = await built.supervisor.invoke(
      { messages: [new HumanMessage({ content: "交给鬼" })], hops: 0, refusals: 0, pending: null },
      { configurable: { thread_id: "T-ghost" } },
    )

    expect(expertModel.calls).toBe(0)
    const answered = final.messages.filter((m) => m instanceof ToolMessage) as ToolMessage[]
    expect(String(answered[0]?.content)).toMatch(/没有名为 "ghost"/)
    expect(String(answered[0]?.content)).toContain("terra")
  })
})

describe("the board channel", () => {
  it("reports a hop as running then done, with counted characters", async () => {
    const { built } = runtime([hopCall, new AIMessage({ content: "收尾" })], [new AIMessage({ content: "改了 a.ts:12" })])

    const events: Array<Record<string, unknown>> = []
    const stream = await built.supervisor.stream(
      { messages: [new HumanMessage({ content: "把 a.ts 改掉" })], hops: 0, refusals: 0, pending: null },
      { configurable: { thread_id: "T-board" }, streamMode: ["custom"] },
    )

    for await (const item of stream as AsyncIterable<unknown>) {
      const [mode, payload] = item as [unknown, unknown]
      if (mode === "custom") events.push(payload as Record<string, unknown>)
    }

    const tasks = events.filter((event) => event.type === "agent-task")

    expect(tasks.map((event) => event.status)).toEqual(["running", "done"])
    expect(tasks[0]).toMatchObject({ agentId: "terra", label: "Terra", hopId: "hop-1", chars: 0 })
    // Counted, not estimated: this is the length of what the expert actually sent.
    expect(tasks[1]?.chars).toBe("改了 a.ts:12".length)
  })

  it("reports failure with the reason, which the answer stream cannot carry", async () => {
    const leadModel = new ScriptedModel([hopCall, new AIMessage({ content: "收尾" })], "lead")
    const broken = new ScriptedModel([], "terra")
    broken._generate = async () => {
      throw new Error("provider 503")
    }
    const saver = new MemorySaver()

    const built = buildTeamRuntime({
      team: team(),
      leadModel,
      leadTools: [],
      buildLeadMessages: (state) => state.messages,
      toolRegistry: new ToolRegistry([]),
      toolsFor: () => [],
      modelFor: (agentId) => (agentId === "terra" ? broken : leadModel),
      checkpointer: saver,
    })

    const events: Array<Record<string, unknown>> = []
    const stream = await built.supervisor.stream(
      { messages: [new HumanMessage({ content: "把 a.ts 改掉" })], hops: 0, refusals: 0, pending: null },
      { configurable: { thread_id: "T-fail-board" }, streamMode: ["custom"] },
    )
    for await (const item of stream as AsyncIterable<unknown>) {
      const [mode, payload] = item as [unknown, unknown]
      if (mode === "custom") events.push(payload as Record<string, unknown>)
    }

    const failed = events.filter((event) => event.status === "failed")

    expect(failed).toHaveLength(1)
    expect(String(failed[0]?.error)).toContain("503")
  })
})

describe("persistence", () => {
  it("leaves a checkpoint behind for the whole run, not only for the inner agents", async () => {
    /*
     * The regression this guards was silent: the outer graph was compiled without a
     * checkpointer, so a completed team run produced a full answer in memory and
     * **nothing on disk** - history, time travel and delete all quietly did nothing,
     * while approvals still worked because each inner agent had a checkpointer of its
     * own. "It answered" is not evidence that it was stored.
     */
    const { built, saver } = runtime([hopCall, new AIMessage({ content: "收尾" })], [new AIMessage({ content: "改了 a.ts:12" })])

    const final = await built.supervisor.invoke(
      { messages: [new HumanMessage({ content: "把 a.ts 改掉" })], hops: 0, refusals: 0, pending: null },
      { configurable: { thread_id: "T-persist" } },
    )
    expect(final.messages.length).toBeGreaterThan(0)

    const tuple = await saver.getTuple({ configurable: { thread_id: "T-persist" } })

    expect(tuple).not.toBeNull()
    expect((tuple?.checkpoint as { channel_values?: Record<string, unknown> }).channel_values?.messages).toBeDefined()
  })
})
