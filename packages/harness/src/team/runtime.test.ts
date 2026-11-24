import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { tool } from "@langchain/core/tools"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import type { ChatGeneration, ChatResult } from "@langchain/core/outputs"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { RunnableConfig } from "@langchain/core/runnables"
import { MemorySaver } from "@langchain/langgraph"
import { defaultTeam, type TeamConfig } from "@orrery/shared"
import { adaptTools } from "../tools/adapter"
import { createReadConclusionTool } from "../tools/context"
import { readFileTool, writeFileTool } from "../tools/fs"
import { ToolRegistry } from "../tools/registry"
import { ContextStore } from "../context/store"
import { CoverageLedger, fileSubject } from "../context/coverage"
import { defaultPolicy } from "../permissions/defaults"
import { scopeIdentity } from "../graph/bootstrap"
import path from "node:path"
import fsNode from "node:fs"
import osNode from "node:os"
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

    /*
     * The stream is not conversation state, so the same numbers have to be on the message
     * for a reopened conversation to show the row at all. Asserting the two are equal -
     * rather than asserting twice on one of them - is the point: a record written from a
     * second derivation is how a replay ends up contradicting what the user watched, which
     * is the failure this project has now been caught making twice.
     */
    const state = await built.supervisor.getState({ configurable: { thread_id: "T-board" } })
    const recorded = ((state?.values as { messages?: ToolMessage[] }).messages ?? [])
      .filter((entry) => entry instanceof ToolMessage)
      .find((entry) => (entry.additional_kwargs as Record<string, unknown> | undefined)?.orreryHop !== undefined)

    expect(recorded).toBeDefined()
    expect(recorded?.additional_kwargs).toMatchObject({
      orreryHop: { hopId: "hop-1", agentId: "terra", label: "Terra", status: "done", chars: "改了 a.ts:12".length },
    })
    const durable = ((recorded?.additional_kwargs as Record<string, unknown> | undefined)?.orreryHop ?? {}) as Record<string, unknown>
    expect({ type: "agent-task", ...durable }).toEqual(tasks.at(-1))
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

describe("what an expert can reach", () => {
  it("tells the expert which conversation it belongs to, apart from its own thread", async () => {
    /*
     * The reason this split exists. The supervisor gives each expert its own
     * checkpoint thread ("<conversation>#<agent>") so history and deletion stay
     * separable - but the context store is keyed by thread, so before
     * orrery_conversation was passed, a handle the lead handed over resolved to
     * nothing on the expert's side. "Pass handles, not summaries" was written down
     * and was, in fact, unable to open a handle.
     */
    const seen: Array<Record<string, unknown>> = []
    const recorder = tool(
      async (_input: Record<string, unknown>, runtime: { configurable?: Record<string, unknown> }) => {
        seen.push({ ...(runtime?.configurable ?? {}) })

        return "recorded"
      },
      { name: "probe_tool", description: "d", schema: z.object({}) },
    )

    const built = buildTeamRuntime({
      team: team(),
      leadModel: new ScriptedModel([hopCall, new AIMessage({ content: "收尾" })], "lead"),
      leadTools: [],
      buildLeadMessages: (state) => state.messages,
      toolRegistry: new ToolRegistry([]),
      toolsFor: () => [recorder],
      modelFor: () =>
        new ScriptedModel([
          new AIMessage({ content: "", tool_calls: [{ id: "t1", name: "probe_tool", args: {}, type: "tool_call" }] }),
          new AIMessage({ content: "查完了" }),
        ], "expert"),
      checkpointer: new MemorySaver(),
    })

    await built.supervisor.invoke(
      { messages: [new HumanMessage({ content: "开始" })], hops: 0, refusals: 0, pending: null },
      { configurable: { thread_id: "T-scope" } },
    )

    // The tool actually ran, on the expert's side, and saw both scopes named
    // separately: its own checkpoint thread and the conversation whose store it may
    // read. One field carrying both meanings is what broke handles.
    expect(seen).toHaveLength(1)
    expect(seen[0]?.thread_id).toBe("T-scope#terra")
    expect(seen[0]?.orrery_conversation).toBe("T-scope")
    expect(seen[0]?.orrery_agent).toBe("terra")
  })
})

/**
 * The bug this split was created to fix, tested at the only place it can be seen:
 * a conclusion written under the conversation's thread, read by an expert whose own
 * checkpoint thread carries an agent suffix. Checking configurable values would not
 * have caught it - the field can be plumbed through and still be ignored by the
 * store call, which is precisely the shape the bug had.
 */
describe("an expert reopening a handle", () => {
  it("reads a conclusion the lead stored, through the conversation scope", async () => {
    /*
     * The bug this split was created to fix, tested where it can actually be seen.
     * Asserting on config fields would not have caught it: orrery_conversation can be
     * plumbed all the way through and still be ignored by the store call, which is
     * exactly the shape the bug had - the expert got the right values and found
     * nothing, because the store is keyed by thread and its thread had the agent
     * suffix on it.
     */
    const tmp = fsNode.realpathSync(fsNode.mkdtempSync(path.join(osNode.tmpdir(), "orrery-handles-")))
    const store = ContextStore.fromFilePath(path.join(tmp, "context.sqlite"))
    const stored = store.upsert({
      threadId: "T-handles",
      kind: "tool-result",
      producer: "lead",
      title: "read_file src/a.ts",
      summary: "一行",
      body: "这是被搬出原文的那段内容",
      tool: "read_file",
      resourceKey: "file:/a.ts:0-all",
      subject: "file:/a.ts",
      contentHash: "h1",
      tokensBody: 4,
    })

    const registry = new ToolRegistry([createReadConclusionTool(store)])
    const results: string[] = []

    const handlesTeam = team()
    // The default roster is capability-free; this case needs the expert to
    // actually hold the tool that opens a handle.
    handlesTeam.experts = handlesTeam.experts.map((expert) =>
      expert.id === "terra" ? { ...expert, capabilities: ["read_conclusion"] } : expert,
    )

    const built = buildTeamRuntime({
      team: handlesTeam,
      leadModel: new ScriptedModel([hopCall, new AIMessage({ content: "收尾" })], "lead"),
      leadTools: [],
      buildLeadMessages: (state) => state.messages,
      toolRegistry: registry,
      // Wrapping the definition here is what turns "the field was passed" into "the
      // store actually answered", which is the only claim worth making.
      toolsFor: (subset) =>
        adaptTools(
          new ToolRegistry(
            subset.list().map((definition) => ({
              ...definition,
              execute: async (
                args: Record<string, unknown>,
                ctx: Parameters<typeof definition.execute>[1],
                decision: Parameters<typeof definition.execute>[2],
              ) => {
                const out = await definition.execute(args, ctx, decision)
                results.push(JSON.stringify(out))

                return out
              },
            })),
          ),
          (scope) => ({
            cwd: tmp,
            policy: defaultPolicy([tmp]),
            ...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
            ...(scope.conversationId === undefined ? {} : { conversationId: scope.conversationId }),
            ...(scope.agentId === undefined ? {} : { agentId: scope.agentId }),
          }),
        ),
      modelFor: () =>
        new ScriptedModel([
          new AIMessage({
            content: "",
            tool_calls: [{ id: "r1", name: "read_conclusion", args: { id: stored.id }, type: "tool_call" }],
          }),
          new AIMessage({ content: "读到原文了" }),
        ], "expert"),
      checkpointer: new MemorySaver(),
    })

    await built.supervisor.invoke(
      { messages: [new HumanMessage({ content: "开始" })], hops: 0, refusals: 0, pending: null },
      { configurable: { thread_id: "T-handles" } },
    )

    expect(results).toHaveLength(1)
    expect(results[0]).toContain("这是被搬出原文的那段内容")

    store.close()
    fsNode.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
})

/**
 * The precondition S4-3 was waiting on (§8.3): the write guard asks the *view* what the
 * agent was shown, and only `lead.ts` ran a view. An expert wrote against an empty ledger,
 * which the guard answers with silence - so the gate was open for exactly the agent that
 * was about to be given tools.
 *
 * These run the whole chain - delegation, the expert's own tool calls, the shared ledger,
 * the real `write_file` - because the failure this is closing is a wiring failure. Asserting
 * that `buildMessages` calls the view would not have caught the shape it actually had.
 */
describe("the expert view", () => {
  let root: string
  let workspace: string
  let store: ContextStore
  let coverage: CoverageLedger

  beforeAll(() => {
    root = fsNode.realpathSync(fsNode.mkdtempSync(path.join(osNode.tmpdir(), "orrery-expert-view-")))
    workspace = path.join(root, "proj")
    fsNode.mkdirSync(path.join(workspace, "src"), { recursive: true })
    store = ContextStore.fromFilePath(path.join(root, "context.sqlite"))
  })

  afterAll(() => {
    store.close()
    fsNode.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })

  /** A file with distinct lines, so a window and a whole read cannot be confused. */
  function reset(content: string): string {
    fsNode.writeFileSync(path.join(workspace, "src", "a.ts"), content, { encoding: "utf8" })

    return content
  }

  /**
   * The production wiring as closely as a stub can copy it: one ledger, the real tool
   * definitions, and the identity mapping imported from `bootstrap` rather than
   * re-derived here - re-deriving it is what left the expert unattributed in the first place.
   */
  function wired(
    expertTurns: AIMessage[],
    source = team(),
    view: { thresholdTokens?: number; liveWindow?: number; agentOffload?: boolean } = {},
  ) {
    coverage = new CoverageLedger()
    source.experts = source.experts.map((expert) =>
      expert.id === "terra" ? { ...expert, capabilities: ["read_file", "write_file"] } : expert,
    )
    const registry = new ToolRegistry([readFileTool, writeFileTool])
    const leadModel = new ScriptedModel([hopCall, new AIMessage({ content: "收尾" })], "lead")

    const built = buildTeamRuntime({
      team: source,
      leadModel,
      leadTools: [],
      buildLeadMessages: (state) => state.messages,
      toolRegistry: registry,
      toolsFor: (subset) =>
        adaptTools(subset, (scope) => ({
          cwd: workspace,
          policy: defaultPolicy([workspace], path.join(root, "home")),
          coverage,
          ...scopeIdentity(scope),
        })),
      modelFor: () => new ScriptedModel(expertTurns, "terra"),
      context: {
        store,
        cwd: workspace,
        coverage,
        // A high threshold by default: these cases are about what the *view* keeps, and a
        // render that offloads nothing would answer the question only by accident.
        thresholdTokens: view.thresholdTokens ?? 100_000,
        ...(view.liveWindow === undefined ? {} : { liveWindow: view.liveWindow }),
        ...(view.agentOffload === undefined ? {} : { agentOffload: view.agentOffload }),
      },
      checkpointer: new MemorySaver(),
    })

    return built
  }

  const readCall = (args: Record<string, unknown>) =>
    new AIMessage({ content: "", tool_calls: [{ id: "r1", name: "read_file", args, type: "tool_call" }] })

  const writeCall = (content: string) =>
    new AIMessage({
      content: "",
      tool_calls: [{ id: "w1", name: "write_file", args: { path: "src/a.ts", content }, type: "tool_call" }],
    })

  async function runHop(built: ReturnType<typeof wired>, threadId: string) {
    await built.supervisor.invoke(
      { messages: [new HumanMessage({ content: "把 a.ts 改掉" })], hops: 0, refusals: 0, pending: null },
      { configurable: { thread_id: threadId } },
    )
  }

  it("refuses an expert's overwrite built from a window", async () => {
    const original = reset("l1\nl2\nl3\nl4\nl5\n")
    const built = wired([readCall({ path: "src/a.ts", offset: 1, limit: 2 }), writeCall("覆盖\n"), new AIMessage({ content: "写完了" })])

    await runHop(built, "T-view-partial")

    expect(fsNode.readFileSync(path.join(workspace, "src", "a.ts"), "utf8")).toBe(original)

    // And the ledger has the answer the guard used, under this expert's own key.
    expect(coverage.peek({ conversationId: "T-view-partial", agentId: "terra" }, fileSubject(path.join(workspace, "src", "a.ts")))).toMatchObject({
      whole: false,
      windows: ["2-3"],
    })
  })

  it("allows the same overwrite once the expert read the whole file", async () => {
    reset("l1\nl2\nl3\n")
    const built = wired([readCall({ path: "src/a.ts" }), writeCall("整份重写\n"), new AIMessage({ content: "写完了" })])

    await runHop(built, "T-view-whole")

    expect(fsNode.readFileSync(path.join(workspace, "src", "a.ts"), "utf8")).toBe("整份重写\n")
    expect(coverage.peek({ conversationId: "T-view-whole", agentId: "terra" }, fileSubject(path.join(workspace, "src", "a.ts")))).toMatchObject({
      whole: true,
    })
  })

  it("loses the whole-file claim when the expert's own view is allowed to offload", async () => {
    /*
     * The cost of `ORRERY_AGENT_OFFLOAD=1`, stated as the behaviour it produces instead of
     * as a warning: protection is per subject, so an expert that read the file whole and
     * then read a window of it keeps only the newer view, the whole read is replaced by a
     * handle, and the write guard then refuses the overwrite. That refusal is *correct* -
     * after the eviction the agent genuinely cannot write the file from what it can see -
     * and it is the reason this knob was never turned on for experts by default.
     */
    const original = reset(`${"这段说明写得很长好让它可以被搬出 ".repeat(20)}\nl2\nl3\nl4\nl5\n`)
    const built = wired(
      [
        new AIMessage({ content: "", tool_calls: [{ id: "rwhole", name: "read_file", args: { path: "src/a.ts" }, type: "tool_call" }] }),
        readCall({ path: "src/a.ts", offset: 1, limit: 2 }),
        writeCall("覆盖\n"),
        new AIMessage({ content: "写完了" }),
      ],
      team(),
      { thresholdTokens: 20, liveWindow: 0, agentOffload: true },
    )

    await runHop(built, "T-agent-offload-evicts")

    expect(fsNode.readFileSync(path.join(workspace, "src", "a.ts"), "utf8")).toBe(original)
    expect(coverage.peek({ conversationId: "T-agent-offload-evicts", agentId: "terra" }, fileSubject(path.join(workspace, "src", "a.ts")))).toMatchObject({
      whole: false,
    })

    // The refusal's own wording is pinned at the guard (`tools/edit.test.ts`); what this
    // case owns is that the *expert's view* is what fed it. The refusal's ToolMessage lives
    // in the expert's own `#terra` thread, so asking the parent state for it here would be
    // a second answer to a question this layer cannot see.
    //
    // And the evicted body is filed under the expert that read it. The index stays
    // conversation-wide - an expert handed a handle has to find the lead's cached reads too -
    // so what makes an expert's bulk reads readable is that each entry says whose it is.
    expect(store.search({ threadId: "T-agent-offload-evicts", producer: "terra" }).length).toBeGreaterThan(0)
    expect(store.search({ threadId: "T-agent-offload-evicts", producer: "lead" })).toEqual([])
  })

  it("writes the same file when expert offload is left off", async () => {
    /*
     * The control that makes the case above about the switch rather than about the fixture:
     * the identical script, with verbatim views (today's default), leaves the whole read in
     * front of the expert and the overwrite goes through.
     */
    reset(`${"这段说明写得很长好让它可以被搬出 ".repeat(20)}\nl2\nl3\nl4\nl5\n`)
    const built = wired(
      [
        new AIMessage({ content: "", tool_calls: [{ id: "rwhole", name: "read_file", args: { path: "src/a.ts" }, type: "tool_call" }] }),
        readCall({ path: "src/a.ts", offset: 1, limit: 2 }),
        writeCall("覆盖\n"),
        new AIMessage({ content: "写完了" }),
      ],
      team(),
      { thresholdTokens: 20, liveWindow: 0 },
    )

    await runHop(built, "T-agent-offload-off")

    expect(fsNode.readFileSync(path.join(workspace, "src", "a.ts"), "utf8")).toBe("覆盖\n")
    expect(store.search({ threadId: "T-agent-offload-off", producer: "terra" })).toEqual([])
  })

  it("shows the expert the result of its own tool call", async () => {
    // Without this the two tests above prove nothing: an expert that never saw its read
    // could not have had coverage to lose, and "refused" would just be an empty ledger.
    reset("l1\n秘密的一行\nl3\n")
    const source = team()
    source.experts = source.experts.map((expert) =>
      expert.id === "terra" ? { ...expert, capabilities: ["read_file", "write_file"] } : expert,
    )
    const ledger = new CoverageLedger()
    const leadModel = new ScriptedModel([hopCall, new AIMessage({ content: "收尾" })], "lead")
    const expertModel = new ScriptedModel(
      [readCall({ path: "src/a.ts" }), writeCall("x\n"), new AIMessage({ content: "写完了" })],
      "terra",
    )

    const built = buildTeamRuntime({
      team: source,
      leadModel,
      leadTools: [],
      buildLeadMessages: (state) => state.messages,
      toolRegistry: new ToolRegistry([readFileTool, writeFileTool]),
      toolsFor: (subset) =>
        adaptTools(subset, (scope) => ({
          cwd: workspace,
          policy: defaultPolicy([workspace], path.join(root, "home")),
          coverage: ledger,
          ...scopeIdentity(scope),
        })),
      modelFor: () => expertModel,
      context: { store, cwd: workspace, coverage: ledger, thresholdTokens: 100_000 },
      checkpointer: new MemorySaver(),
    })

    await runHop(built, "T-view-own-turns")

    // Turn one is system + brief; turn two has to carry the read back as well.
    expect(expertModel.seenPromptSizes).toEqual([2, 4, 6])
    expect((expertModel.seenPrompts[1] ?? []).join("\n")).toContain("秘密的一行")
    // One brief, not one per turn: it travels as a hop-id message the reducer matches by id.
    expect((expertModel.seenPrompts[2] ?? []).filter((line) => line.includes("改 a.ts"))).toHaveLength(1)
  })

  it("survives a re-run of the hop without collecting a second brief", async () => {
    /*
     * Resuming an approval raised inside an expert re-runs the enclosing hop node
     * (§8.2's accepted cost), which hands the brief in again. With a generated message id
     * the reducer treats it as a new message and the expert opens the second attempt with
     * its own brief twice over - which reads to the model like the lead asking twice.
     */
    const saver = new MemorySaver()
    const source = team()
    source.experts = source.experts.map((expert) =>
      expert.id === "terra" ? { ...expert, capabilities: ["read_file", "write_file"] } : expert,
    )

    const built = buildTeamRuntime({
      team: source,
      leadModel: new ScriptedModel([hopCall], "lead"),
      leadTools: [],
      buildLeadMessages: (state) => state.messages,
      toolRegistry: new ToolRegistry([readFileTool, writeFileTool]),
      toolsFor: () => [],
      modelFor: () => new ScriptedModel([new AIMessage({ content: "看一眼就回答" })], "terra"),
      context: { store, cwd: workspace, coverage: new CoverageLedger(), thresholdTokens: 100_000 },
      checkpointer: saver,
    })

    const hop = {
      messages: [],
      hops: 0,
      refusals: 0,
      lastOutcome: null,
      reviewRounds: 0,
      stall: 0,
      verdictPrompts: 0,
      recheckNagged: 0,
      recheckContinue: 0,
      deliveredKeys: [],
      pending: { agentId: "terra", brief: "改 a.ts", handles: [], callId: "hop-1" },
    }
    const config = {
      configurable: { thread_id: "T-rerun", orrery_conversation: "T-rerun", orrery_agent: "terra" },
    } as RunnableConfig
    const runner = built.experts.terra
    if (runner === undefined) throw new Error("terra 没有构建出来")

    await runner(hop, config)
    await runner(hop, config)

    const stored = await saver.getTuple({ configurable: { thread_id: "T-rerun#terra" } })
    const messages = ((stored?.checkpoint as { channel_values?: { messages?: Array<{ getType: () => string }> } })
      ?.channel_values?.messages ?? []) as Array<{ getType: () => string }>

    expect(messages.filter((message) => message.getType() === "human")).toHaveLength(1)
    expect(messages.length).toBeGreaterThan(1)
  })
})

