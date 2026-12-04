import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { AIMessageChunk, type BaseMessage } from "@langchain/core/messages"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager"
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs"
import { tool } from "@langchain/core/tools"
import { interrupt } from "@langchain/langgraph"
import { EventType, type BaseEvent, type Message, type RunAgentInput } from "@ag-ui/core"
import type { Observable } from "rxjs"
import { AGENT_TASK_ACTIVITY, defaultTeam, type TeamConfig } from "@orrery/shared"
import { LeadAgent } from "../agents/lead-agent"
import { toAguiEvents } from "../agui/translate"
import { NodeSqliteSaver } from "../persistence/checkpointer"
import { ContextStore } from "../context/store"
import { ContextBudgetExceeded } from "../context/budget"
import { estimateMessagesTokens, estimateToolTokens } from "../context/tokens"
import { defaultPolicy } from "../permissions/defaults"
import { historyMessages } from "../server/history"
import { CheckpointBackedRunner } from "../server/runner"
import { adaptTools } from "../tools/adapter"
import { ToolRegistry, type ToolDefinition } from "../tools/registry"
import { scopeIdentity } from "./bootstrap"
import { createLeadRuntime, toAguiInterrupt } from "./lead"

/** Real callback chunks feed LangGraph's messages stream; no model or network is used. */
class StreamingModel extends BaseChatModel {
  calls = 0
  emitted = 0
  toolResults: string[] = []
  prompts: BaseMessage[][] = []

  constructor(private readonly turns: AIMessageChunk[][]) { super({}) }
  _llmType(): string { return "regression-stream" }
  bindTools(): this { return this }

  async _generate(_messages: unknown, _options: unknown, manager?: CallbackManagerForLLMRun): Promise<ChatResult> {
    this.prompts.push(_messages as BaseMessage[])
    this.toolResults.push(...(_messages as BaseMessage[]).filter((message) => message.getType() === "tool").map((message) => String(message.content)))
    const chunks = this.turns[this.calls++]
    if (!chunks?.length) throw new Error("Unexpected model call: scripted turns exhausted")
    let message = chunks[0]!
    for (const [index, chunk] of chunks.entries()) {
      if (index > 0) message = message.concat(chunk)
      const text = typeof chunk.content === "string" ? chunk.content : ""
      // Empty text still carries tool arguments or reasoning. Never skip its callback.
      await manager?.handleLLMNewToken(text, undefined, undefined, undefined, undefined, {
        chunk: new ChatGenerationChunk({ text, message: chunk }),
      })
      this.emitted += 1
    }
    return { generations: [{ text: typeof message.content === "string" ? message.content : "", message }] }
  }
}

const text = (content: string) => new AIMessageChunk({ content })
const argsChunk = (index: number, args: string, id?: string, name?: string) =>
  new AIMessageChunk({ content: "", tool_call_chunks: [{ index, args, ...(id ? { id } : {}), ...(name ? { name } : {}) }] })

function reasoning(delta: string, dialect: "openai" | "anthropic") {
  return dialect === "openai"
    ? new AIMessageChunk({ content: "", additional_kwargs: { reasoning_content: delta } })
    : new AIMessageChunk({ content: [{ type: "thinking", thinking: delta }] })
}

async function collect(source: AsyncIterable<BaseEvent> | Observable<BaseEvent>): Promise<BaseEvent[]> {
  const events: BaseEvent[] = []
  if (Symbol.asyncIterator in source) {
    for await (const event of source) events.push(event)
  } else {
    await new Promise<void>((resolve, reject) => source.subscribe({ next: (event) => events.push(event), complete: resolve, error: reject }))
  }
  return events
}

function team(capabilities: TeamConfig["experts"][number]["capabilities"] = []) {
  const config = defaultTeam()
  config.enabled = true
  for (const expert of config.experts) {
    expert.enabled = expert.id === "terra"
    expert.capabilities = expert.id === "terra" ? capabilities : []
  }
  return config
}

const delegation = () => [
  text("先请专家检查。"),
  argsChunk(0, '{"agent":"ter', "hop-1", "delegate"),
  argsChunk(0, 'ra","brief":"检查中文路径",'),
  argsChunk(0, '"handles":[]}'),
]

const answerText = (events: BaseEvent[]) => events
  .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
  .map((event) => (event as BaseEvent & { delta: string }).delta).join("")

/** Assert lifecycle and matching ids too: text equality alone misses illegal event order. */
function assertLifecycle(events: BaseEvent[]) {
  expect(events[0]?.type).toBe(EventType.RUN_STARTED)
  expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED)
  expect(events.filter((event) => event.type === EventType.RUN_ERROR)).toEqual([])
  let open: string | undefined
  for (const event of events) {
    if (event.type === EventType.TEXT_MESSAGE_START) {
      expect(open).toBeUndefined()
      open = (event as BaseEvent & { messageId: string }).messageId
    }
    if (event.type === EventType.TEXT_MESSAGE_CONTENT || event.type === EventType.TEXT_MESSAGE_END) {
      expect(open).toBe((event as BaseEvent & { messageId: string }).messageId)
    }
    if (event.type === EventType.TEXT_MESSAGE_END) open = undefined
    if (event.type === EventType.TOOL_CALL_START) expect(open).toBeUndefined()
  }
  expect(open).toBeUndefined()
}

describe("critical flows through the UI runtime", () => {
  it.each([false, true])("enforces a finite prompt budget through the real runtime (team=%s)", async (withTeam) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orrery-prompt-budget-"))
    const store = ContextStore.fromFilePath(path.join(directory, "context.sqlite"))
    try {
      const model = new StreamingModel([[text("预算正常。")]])
      const inspect = tool(async () => "unused", {
        name: "inspect", description: "Inspect local content", schema: z.object({ path: z.string() }),
      })
      const runtime = createLeadRuntime({
        model, tools: [inspect], context: { store, cwd: directory },
        ...(withTeam ? { team: { team: team(), toolRegistry: new ToolRegistry([]), toolsFor: () => [], modelFor: () => model } } : {}),
      })
      const threadId = "prompt-budget-" + withTeam
      const events = await collect(toAguiEvents(runtime({ threadId, prompt: "检查预算" }), { threadId, runId: "run" }))
      assertLifecycle(events)
      expect(answerText(events)).toBe("预算正常。")
      const view = store.stats(threadId).latestViews![0]!
      const sentTokens = estimateMessagesTokens(model.prompts[0]!) + estimateToolTokens([inspect])
      expect(Number.isFinite(view.afterTokens)).toBe(true)
      expect(view.overBudget).toBe(false)
      expect(view.inputBudgetTokens).toBe(Math.floor(32768 * 0.9) - 8192)
      if (withTeam) expect(view.afterTokens).toBeGreaterThan(sentTokens)
      else expect(view.afterTokens).toBe(sentTokens)

      await expect(async () => {
        for await (const _event of runtime({ threadId: threadId + "-large", prompt: "约".repeat(30_000) })) { /* Drain the actual graph. */ }
      }).rejects.toThrow(ContextBudgetExceeded)
      expect(model.calls).toBe(1)
      expect(store.stats(threadId + "-large").latestViews![0]!.overBudget).toBe(true)
    } finally {
      store.close()
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  })

  it.each(["openai", "anthropic"] as const)("accumulates interleaved tool arguments and closes %s reasoning before answering", async (dialect) => {
    const executed: unknown[] = []
    const model = new StreamingModel([
      [
        reasoning("先读", dialect), reasoning("两个位置", dialect), text("正在检查。"),
        argsChunk(1, '{"path":"src/乙', "call-b", "inspect"),
        argsChunk(0, '{"path":"src/甲', "call-a", "inspect"),
        argsChunk(1, '.ts","needle":"a\\'),
        argsChunk(0, '.ts","needle":"中'),
        argsChunk(1, 'nb"}'), argsChunk(0, '文"}'),
      ],
      [argsChunk(0, '{"path":', "call-c", "inspect"), argsChunk(0, '"src/丙.ts",'), argsChunk(0, '"needle":"last"}')],
      [reasoning("已核对", dialect), text("检查"), text("完成。")],
    ])
    const inspect = tool(async (args) => { executed.push(args); return JSON.stringify(args) }, {
      name: "inspect", description: "Local deterministic inspection", schema: z.object({ path: z.string(), needle: z.string() }),
    })
    const runtime = createLeadRuntime({ model, tools: [inspect] })
    const events = await collect(toAguiEvents(runtime({ threadId: `chunks-${dialect}`, prompt: "检查三个位置" }), { threadId: `chunks-${dialect}`, runId: "run" }))
    assertLifecycle(events)
    expect(model.calls).toBe(3)
    expect(model.emitted).toBe(15)
    const expected = [
      { path: "src/甲.ts", needle: "中文" },
      { path: "src/乙.ts", needle: "a\nb" },
      { path: "src/丙.ts", needle: "last" },
    ]
    expect(executed).toHaveLength(3)
    expect(executed).toEqual(expect.arrayContaining(expected))
    const calls = events.filter((event) => event.type === EventType.TOOL_CALL_ARGS) as Array<BaseEvent & { toolCallId: string; delta: string }>
    for (const call of calls) expect(() => JSON.parse(call.delta)).not.toThrow()
    expect(Object.fromEntries(calls.map((event) => [event.toolCallId, JSON.parse(event.delta)]))).toEqual({
      "call-a": expected[0], "call-b": expected[1], "call-c": expected[2],
    })
    expect(calls).toHaveLength(3)
    const results = events.filter((event) => event.type === EventType.TOOL_CALL_RESULT) as Array<BaseEvent & { toolCallId: string; content: string }>
    expect(results).toHaveLength(3)
    for (const result of results) {
      expect(result.content).toBe(calls.find((call) => call.toolCallId === result.toolCallId)?.delta)
      const index = events.indexOf(result)
      expect(events.slice(index - 3, index).map((event) => event.type)).toEqual([EventType.TOOL_CALL_START, EventType.TOOL_CALL_ARGS, EventType.TOOL_CALL_END])
    }
    expect(answerText(events)).toBe("正在检查。检查完成。")
    expect(events.filter((event) => event.type === EventType.REASONING_MESSAGE_CONTENT).map((event) => (event as BaseEvent & { delta: string }).delta)).toEqual(["先读", "两个位置", "已核对"])
    const firstAnswer = events.findIndex((event) => event.type === EventType.TEXT_MESSAGE_START)
    expect(events[firstAnswer - 1]?.type).toBe(EventType.REASONING_END)
    const lastAnswer = events.findLastIndex((event) => event.type === EventType.TEXT_MESSAGE_START)
    expect(events[lastAnswer - 1]?.type).toBe(EventType.REASONING_END)
  })

  it("streams a fragmented delegation and expert draft without leaking it into the answer", async () => {
    const draft = "专家内部草稿：" + "只供主代理综合。".repeat(150)
    const lead = new StreamingModel([delegation(), [reasoning("综合专家结果", "openai"), text("最终"), text("回答")]])
    const expert = new StreamingModel([[reasoning("专家内部推理", "openai"), text(draft.slice(0, 100)), text(draft.slice(100))]])
    const runtime = createLeadRuntime({ model: lead, tools: [], team: {
      team: team(), toolRegistry: new ToolRegistry([]), toolsFor: () => [], modelFor: () => expert,
    } })
    const events = await collect(toAguiEvents(runtime({ threadId: "team-stream", prompt: "交给专家" }), { threadId: "team-stream", runId: "run" }))
    assertLifecycle(events)
    expect(lead.calls).toBe(2)
    expect(expert.calls).toBe(1)
    expect(expert.emitted).toBe(3)
    expect(answerText(events)).toBe("先请专家检查。最终回答")
    const thoughts = events.filter((event) => event.type === EventType.REASONING_MESSAGE_CONTENT)
    expect(thoughts.map((event) => (event as BaseEvent & { delta: string }).delta)).toEqual(["综合专家结果"])
    const rows = events.filter((event) => event.type === EventType.ACTIVITY_SNAPSHOT) as Array<BaseEvent & { messageId: string; activityType: string; content: Record<string, unknown> }>
    expect(rows.length).toBeGreaterThanOrEqual(2)
    expect(new Set(rows.map((row) => row.messageId))).toEqual(new Set(["hop-hop-1"]))
    expect(rows[0]?.content.status).toBe("running")
    const done = rows.at(-1)!
    expect(done).toMatchObject({ activityType: AGENT_TASK_ACTIVITY, content: { hopId: "hop-1", agentId: "terra", status: "done", chars: draft.length } })
    const args = events.find((event) => event.type === EventType.TOOL_CALL_ARGS) as BaseEvent & { delta: string }
    expect(() => JSON.parse(args.delta)).not.toThrow()
    expect(JSON.parse(args.delta)).toEqual({ agent: "terra", brief: "检查中文路径", handles: [] })
    const result = events.find((event) => event.type === EventType.TOOL_CALL_RESULT) as BaseEvent & { content: string }
    expect(result.content).toContain(draft)
    expect(events.indexOf(done)).toBeLessThan(events.indexOf(result))
    expect(events.indexOf(result)).toBeLessThan(events.findIndex((event) => event.type === EventType.REASONING_START))
  })

  it.each(["allow", "deny", "dismissed"] as const)("reopens a SQLite approval, applies %s through LeadAgent, and replays the terminal activity", async (decision) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-flow-")))
    const workspace = path.join(root, "ws")
    fs.mkdirSync(workspace)
    const database = path.join(root, "checkpoints.sqlite")
    const target = path.join(workspace, "effect.txt")
    const threadId = `approval-${decision}`
    const savers = new Set<NodeSqliteSaver>()
    const open = () => { const saver = NodeSqliteSaver.fromFilePath(database, workspace); savers.add(saver); return saver }
    const close = (saver: NodeSqliteSaver) => { saver.close(); savers.delete(saver) }
    const executed: unknown[] = []
    const effect: ToolDefinition = {
      name: "shell", description: "Countable local effect, never spawns a process",
      parameters: z.object({ note: z.string() }), risk: { name: "shell", floor: "execute", pathArgs: [] },
      async execute(args) { executed.push(args); fs.writeFileSync(target, String(args.note)); return "effect completed" },
    }
    const wire = (saver: NodeSqliteSaver, lead: StreamingModel, expert: StreamingModel) => new LeadAgent(createLeadRuntime({
      model: lead, tools: [], checkpointer: saver, team: {
        team: team(["shell"]), toolRegistry: new ToolRegistry([effect]), modelFor: () => expert,
        toolsFor: (registry) => adaptTools(registry, (scope) => ({
          cwd: workspace, policy: defaultPolicy([workspace], path.join(root, "home")), ...scopeIdentity(scope),
          requestApproval: (request) => interrupt({ reason: "tool-approval", message: `${request.toolName}: ${request.summary}`, metadata: { ...request } }),
        })),
      },
    })).clone()
    const input = (runId: string): RunAgentInput => ({ threadId, runId, state: {}, messages: [], tools: [], context: [], forwardedProps: {} })
    const replay = (saver: NodeSqliteSaver) => collect(new CheckpointBackedRunner(async (id) => ({
      messages: historyMessages(await saver.readMessageLog(id)),
      interrupts: (await saver.readPendingInterrupts(id)).map(toAguiInterrupt),
    })).connect({ threadId }))
    try {
      const initial = open()
      const lead = new StreamingModel([delegation()])
      const expert = new StreamingModel([[argsChunk(0, '{"note":"获', "effect-1", "shell"), argsChunk(0, '批后写入"}')]])
      const first = await collect(wire(initial, lead, expert).run({ ...input("ask"), messages: [{ id: "u1", role: "user", content: "请专家执行" }] }))
      assertLifecycle(first)
      const paused = first.at(-1) as BaseEvent & { outcome: { type: string; interrupts: Array<{ id: string }> } }
      expect(paused.outcome.type).toBe("interrupt")
      expect(paused.outcome.interrupts).toHaveLength(1)
      expect(executed).toEqual([])
      expect(fs.existsSync(target)).toBe(false)
      expect(lead.calls).toBe(1)
      expect(expert.calls).toBe(1)
      close(initial)

      const restarted = open()
      const restored = await replay(restarted)
      expect(restored.map((event) => event.type)).toEqual([EventType.MESSAGES_SNAPSHOT, EventType.RUN_STARTED, EventType.RUN_FINISHED])
      const card = (restored.at(-1) as typeof paused).outcome
      expect(card).toEqual(paused.outcome)
      expect(card.interrupts[0]?.id).toBeTruthy()
      expect(executed).toEqual([])
      const resumedLead = new StreamingModel([[text("主代理收尾")]])
      const resumedExpert = new StreamingModel([[text("专家内部完成说明")]])
      const resumed = await collect(wire(restarted, resumedLead, resumedExpert).run({
        ...input("resume"),
        resume: [{
          interruptId: card.interrupts[0]!.id,
          status: decision === "dismissed" ? "cancelled" : "resolved",
          // Cancellation must deny even if a stale affirmative payload remains.
          payload: { outcome: decision === "dismissed" ? "allow" : decision },
        }],
      }))
      assertLifecycle(resumed)
      expect((resumed.at(-1) as { outcome?: unknown }).outcome).toBeUndefined()
      expect(answerText(resumed)).toBe("主代理收尾")
      expect(resumedLead.calls).toBe(1)
      expect(resumedExpert.calls).toBe(1)
      expect(resumedExpert.toolResults).toHaveLength(1)
      expect(resumedExpert.toolResults[0]).toContain(decision === "allow" ? "effect completed" : "DENIED shell:")
      const resumedCall = resumed.find((event) => event.type === EventType.TOOL_CALL_START) as BaseEvent & { toolCallId: string; toolCallName: string }
      // Hop results are named after the expert; their original arguments belong to delegate.
      expect(resumedCall).toMatchObject({ toolCallId: "hop-1", toolCallName: "terra" })
      const resumedArgs = resumed.find((event) => event.type === EventType.TOOL_CALL_ARGS) as BaseEvent & { delta: string }
      expect(JSON.parse(resumedArgs.delta)).toEqual({ agent: "terra", brief: "检查中文路径", handles: [] })
      expect(executed).toEqual(decision === "allow" ? [{ note: "获批后写入" }] : [])
      expect(fs.existsSync(target)).toBe(decision === "allow")
      if (decision === "allow") expect(fs.readFileSync(target, "utf8")).toBe("获批后写入")
      close(restarted)

      const final = open()
      expect(await final.readPendingInterrupts(threadId)).toEqual([])
      const replayed = await replay(final)
      expect(replayed.map((event) => event.type)).toEqual([EventType.MESSAGES_SNAPSHOT])
      const messages = (replayed[0] as BaseEvent & { messages: Message[] }).messages
      expect(messages.filter((message) => message.role === "user")).toHaveLength(1)
      expect(new Set(messages.map((message) => message.id)).size).toBe(messages.length)
      const row = messages.filter((message) => message.role === "activity")
      expect(row).toHaveLength(1)
      const live = resumed.findLast((event) => event.type === EventType.ACTIVITY_SNAPSHOT) as BaseEvent & { messageId: string; activityType: string; content: Record<string, unknown> }
      expect(row[0]).toMatchObject({ id: live.messageId, activityType: live.activityType, content: live.content })
      expect(live.content).toMatchObject({ status: "done", agentId: "terra" })
      expect(messages.filter((message) => message.role === "assistant").map((message) => message.content ?? "").join("")).toBe("先请专家检查。主代理收尾")
      const delegated = messages.flatMap((message) => message.role === "assistant" ? message.toolCalls ?? [] : [])
      expect(delegated).toHaveLength(1)
      expect(JSON.parse(delegated[0]!.function.arguments)).toEqual(JSON.parse(resumedArgs.delta))
      const toolMessages = messages.filter((message) => message.role === "tool")
      expect(toolMessages).toHaveLength(1)
      expect(toolMessages[0]!.toolCallId).toBe(delegated[0]!.id)
      const again = (await replay(final))[0] as BaseEvent & { messages: Message[] }
      expect(again.messages).toEqual(messages)
      expect(executed).toHaveLength(decision === "allow" ? 1 : 0)
    } finally {
      for (const saver of savers) saver.close()
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  })
})
