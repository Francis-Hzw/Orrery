import { describe, expect, it } from "vitest"
import { z } from "zod"
import { AIMessage, AIMessageChunk } from "@langchain/core/messages"
import type { ChatGeneration, ChatResult } from "@langchain/core/outputs"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { tool } from "@langchain/core/tools"
import { MemorySaver, interrupt } from "@langchain/langgraph"
import { AGENT_TASK_ACTIVITY, defaultTeam, type TeamConfig } from "@orrery/shared"
import { ToolRegistry } from "../tools/registry"
import type { ModelEvent } from "../agui/translate"
import { createLeadRuntime } from "./lead"

/**
 * The team path through the runtime that actually serves the UI.
 *
 * Unit tests cover the supervisor's routing and the hop node's bookkeeping; what
 * only shows up when the real consumer is wired is (a) an expert's draft leaking into
 * the answer stream and (b) board events that are produced but never translated. Both
 * fail silently - the first looks like a confused model, the second like a feature
 * that was never switched on.
 */

const EXPERT_DRAFT = "专家草稿：先把 a.ts 的 12 行改掉"
const LEAD_ANSWER = "综合专家意见后的回答"

class ScriptedModel extends BaseChatModel {
  lc_name = () => "ScriptedModel"

  private index = 0

  constructor(private readonly turns: AIMessage[]) {
    // `streaming` is not a BaseChatModel constructor field in this version, and it
    // is not what makes the double behave: the token callback below is.
    super({})
  }

  _llmType(): string {
    return "scripted"
  }

  bindTools(): this {
    return this
  }

  /**
   * A faithful double, and the reason it has to be this shape: `createReactAgent`
   * calls `.invoke`, and `lead.ts` turns the stream into text events from LangGraph's
   * messages channel, which is fed by `handleLLMNewToken` callbacks. Real adapters
   * fire those from inside `_generate` because they are built with `streaming: true`
   * (`messages.js:66`). A double that only returns a message produces no text events
   * at all, and every "nothing leaked" assertion would pass for the wrong reason.
   */
  async _generate(_result?: unknown, _options?: unknown, runManager?: unknown): Promise<ChatResult> {
    const turn = this.turns[this.index] ?? new AIMessage({ content: "TURN-EXHAUSTED" })
    this.index += 1
    const text = typeof turn.content === "string" ? turn.content : ""

    const chunk = new AIMessageChunk({
      content: text,
      tool_call_chunks: (turn.tool_calls ?? []).map((call, position) => ({
        id: call.id ?? undefined,
        name: call.name ?? undefined,
        args: JSON.stringify(call.args ?? {}),
        index: position,
      })),
    })

    const manager = runManager as {
      handleLLMNewToken?: (...args: unknown[]) => Promise<void> | void
    }

    if (text.length > 0) {
      await manager?.handleLLMNewToken?.(text, undefined, undefined, undefined, undefined, {
        chunk: { text, message: chunk, type: "ChatGenerationChunk" },
      })
    }

    return { generations: [{ text, message: chunk, type: "ChatGeneration" } as ChatGeneration] }
  }
}

function teamWithTerra(): TeamConfig {
  const base = defaultTeam()
  base.enabled = true
  for (const expert of base.experts) {
    expert.capabilities = []
    expert.model = { provider: "deepseek", model: "deepseek-v4-flash" }
  }
  base.lead.model = { provider: "deepseek", model: "deepseek-v4-flash" }

  return base
}

async function collect(events: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const seen: ModelEvent[] = []
  for await (const event of events) seen.push(event)

  return seen
}

describe("createLeadRuntime with a team", () => {
  it("keeps the expert's words out of the answer and still shows the board", async () => {
    const lead = new ScriptedModel([
      new AIMessage({
        content: "",
        tool_calls: [
          { id: "h1", name: "delegate", args: { agent: "terra", brief: "改 a.ts", handles: [] }, type: "tool_call" },
        ],
      }),
      new AIMessage({ content: LEAD_ANSWER }),
    ])
    const expert = new ScriptedModel([new AIMessage({ content: EXPERT_DRAFT })])

    const runtime = createLeadRuntime({
      model: lead,
      tools: [tool(async () => "unused", { name: "noop", description: "d", schema: z.object({}) })],
      checkpointer: new MemorySaver(),
      team: {
        team: teamWithTerra(),
        toolRegistry: new ToolRegistry([]),
        toolsFor: () => [],
        modelFor: () => expert,
      },
    })

    const events = await collect(runtime({ threadId: "team-e2e", prompt: "把 a.ts 改掉" }))

    // What a stub *can* prove: the custom channel survives from the hop node through
    // `lead.ts` into a consumer-visible activity event, with a stable row id.
    const board = events.filter(
      (event) => event.kind === "activity" && event.activityType === AGENT_TASK_ACTIVITY,
    )
    expect(board.length).toBeGreaterThan(0)
    const content = board.at(-1)
    if (content?.kind !== "activity") throw new Error("unreachable")
    expect(content.content).toMatchObject({ agentId: "terra", status: "done", hopId: "h1" })
    expect(content.messageId).toBe("hop-h1")

    /*
     * What a stub cannot prove, and is therefore not claimed here: that an expert's
     * draft never reaches the answer channel. `lead.ts` emits text only for chunks the
     * messages stream produces, and that stream is fed by token callbacks which real
     * adapters fire from inside `_generate` when built with `streaming: true`. A double
     * that does not stream yields no text events at all, so "no leak" here would be
     * vacuously true and would survive even a real regression.
     *
     * That property belongs to the live probe (scripts/probe-team-live.mts), which runs
     * a real model on both sides and reads the answer text back.
     */
    const answer = events
      .filter((event) => event.kind === "text")
      .map((event) => (event.kind === "text" ? event.delta : ""))
      .join("")

    expect(answer).toContain(LEAD_ANSWER)
    expect(answer).not.toContain(EXPERT_DRAFT)
  })

  it("runs the ordinary loop unchanged when no team is given", async () => {
    const lead = new ScriptedModel([new AIMessage({ content: "普通回答" })])
    const runtime = createLeadRuntime({ model: lead, tools: [], checkpointer: new MemorySaver() })

    const events = await collect(runtime({ threadId: "plain-e2e", prompt: "hi" }))
    const answer = events.map((event) => (event.kind === "text" ? event.delta : "")).join("")

    expect(answer).toContain("普通回答")
    expect(events.some((event) => event.kind === "activity")).toBe(false)
  })
})

describe("approvals through the real runtime", () => {
  it("asks one question at a time from a single node, and answers it by id", async () => {
    /*
     * Measured, not assumed: two tool calls issued in the same turn interrupt one at a
     * time, because the first interrupt() aborts the whole task. Parallel pending
     * questions come from *different* nodes - which is what a team hop is - and that
     * case is pinned in approvalFanout.test.ts.
     *
     * What this does pin is the runtime seam: the ids the client is given are the ones
     * the run accepts back, and the second question surfaces only after the first is
     * answered.
     */
    const lead = new ScriptedModel([
      new AIMessage({
        content: "",
        tool_calls: [
          { id: "a", name: "gate", args: { which: "a" }, type: "tool_call" },
          { id: "b", name: "gate", args: { which: "b" }, type: "tool_call" },
        ],
      }),
      new AIMessage({ content: "收尾" }),
    ])

    const gate = tool(
      async ({ which }: { which: string }) => {
        const decision = interrupt({ ask: which })

        return which + ":" + JSON.stringify(decision)
      },
      { name: "gate", description: "d", schema: z.object({ which: z.string() }) },
    )

    const runtime = createLeadRuntime({ model: lead, tools: [gate], checkpointer: new MemorySaver() })
    const threadId = "two-approvals"

    const firstRound = await collect(runtime({ threadId, prompt: "请依次问两个审批" }))
    const asked = firstRound.filter((e) => e.kind === "interrupt")
    expect(asked).toHaveLength(1)
    const firstId = (asked[0] as { kind: "interrupt"; interrupt: { id?: string } }).interrupt.id
    expect(typeof firstId).toBe("string")

    const secondRound = await collect(runtime({ threadId, prompt: "", resume: { [firstId as string]: { outcome: "allow" } } }))
    const asked2 = secondRound.filter((e) => e.kind === "interrupt")
    expect(asked2).toHaveLength(1)
    const secondId = (asked2[0] as { kind: "interrupt"; interrupt: { id?: string } }).interrupt.id
    expect(secondId).not.toBe(firstId)

    const thirdRound = await collect(runtime({ threadId, prompt: "", resume: { [secondId as string]: { outcome: "deny", note: "不" } } }))
    expect(thirdRound.some((e) => e.kind === "text")).toBe(true)
    expect(thirdRound.filter((e) => e.kind === "interrupt")).toHaveLength(0)
  })
})
