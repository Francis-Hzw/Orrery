import { describe, expect, it } from "vitest"
import { z } from "zod"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import type { ChatGeneration, ChatResult } from "@langchain/core/outputs"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { tool } from "@langchain/core/tools"
import { Command, MemorySaver, interrupt } from "@langchain/langgraph"
import { DELEGATE_TOOL, buildLeadGraph, routeAfterModel, type LeadState } from "./agentGraph"

/**
 * The hand-built lead loop, driven by a scripted model rather than a network.
 *
 * These tests exist because the graph is now ours: whoever breaks a rule here
 * breaks the transcript for every run. The load-bearing ones are the tool-call
 * pairing (an unanswered call is a malformed next request) and the approval pause
 * inside a tool - the failure mode of the second is an agent that never asks.
 */

class ScriptedModel extends BaseChatModel {
  lc_name = () => "ScriptedModel"

  calls = 0

  private index = 0

  constructor(private readonly turns: AIMessage[]) {
    super({})
  }

  _llmType(): string {
    return "scripted"
  }

  bindTools(): this {
    // The test's interest is the loop, not whether a provider would accept the
    // schema - the real adapters are covered by the live probe.
    return this
  }

  async _generate(): Promise<ChatResult> {
    this.calls += 1
    const turn = this.turns[this.index] ?? new AIMessage({ content: "TURN-EXHAUSTED" })
    this.index += 1

    // `ChatGeneration` is an interface in this version, not a class.
    return { generations: [{ text: "", message: turn, type: "ChatGeneration" } as ChatGeneration] }
  }
}

function calling(id: string, name: string, args: Record<string, unknown>): AIMessage {
  return new AIMessage({ content: "", tool_calls: [{ id, name, args, type: "tool_call" }] })
}

const echoTool = tool(async () => "ECHOED", { name: "echo_tool", description: "d", schema: z.object({}) })

const delegateTool = tool(async () => "DELEGATE-ACK", {
  name: DELEGATE_TOOL,
  description: "d",
  schema: z.object({ agent: z.string().optional(), brief: z.string().optional() }),
})

const approvalTool = tool(
  async () => {
    const decision = interrupt({ ask: "may I write this?" })

    return `DECISION:${JSON.stringify(decision)}`
  },
  { name: "approval_tool", description: "d", schema: z.object({}) },
)

function graph(model: ScriptedModel, tools: Parameters<typeof buildLeadGraph>[0]["tools"], delegateTo: readonly string[] = ["terra"]) {
  const seen: string[][] = []

  return {
    seen,
    built: buildLeadGraph({
      model,
      tools,
      delegateTo,
      checkpointer: new MemorySaver(),
      buildMessages: (state) => {
        seen.push(state.messages.map((message) => message.getType?.() ?? "?"))
        return state.messages
      },
    }),
  }
}

const thread = (id: string) => ({ configurable: { thread_id: id } })

/** The graph's input channel is `BaseMessage[]`, so a plain object will not type. */
const turn = (text: string) => ({ messages: [new HumanMessage({ content: text })] })

function toolMessages(state: { messages: readonly unknown[] }): ToolMessage[] {
  return state.messages.filter((m): m is ToolMessage => m instanceof ToolMessage)
}

describe("routeAfterModel", () => {
  const stateWith = (calls: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>): LeadState =>
    ({
      messages: [
        new AIMessage({
          content: "",
          // `AIMessage` wants complete tool calls; the test writes only what it cares about.
          tool_calls: calls.map((call) => ({ type: "tool_call", args: {}, ...call })) as never,
        }),
      ],
    }) as unknown as LeadState

  it("ends when the model called nothing", () => {
    expect(routeAfterModel({ messages: [new AIMessage({ content: "done" })] } as unknown as LeadState, ["terra"])).toBe("end")
  })

  it("runs ordinary tools", () => {
    expect(routeAfterModel(stateWith([{ id: "1", name: "echo_tool" }]), ["terra"])).toBe("tools")
  })

  it("hops only to a team member", () => {
    expect(routeAfterModel(stateWith([{ id: "1", name: DELEGATE_TOOL, args: { agent: "terra" } }]), ["terra"])).toBe("hop")
    expect(routeAfterModel(stateWith([{ id: "1", name: DELEGATE_TOOL, args: { agent: "ghost" } }]), ["terra"])).toBe("tools")
  })

  it("prefers the hop over other calls in the same turn", () => {
    const mixed = stateWith([
      { id: "1", name: "echo_tool" },
      { id: "2", name: DELEGATE_TOOL, args: { agent: "terra" } },
    ])

    expect(routeAfterModel(mixed, ["terra"])).toBe("hop")
  })
})

describe("the hand-built lead loop", () => {
  it("ends on a plain answer without touching the tool node", async () => {
    const model = new ScriptedModel([new AIMessage({ content: "就是这两个数字" })])
    const { built, seen } = graph(model, [echoTool, delegateTool])

    const final = await built.invoke(turn("比一下"), thread("plain"))

    expect(model.calls).toBe(1)
    expect(seen).toHaveLength(1)
    expect(final.messages.map((m) => m.getType?.())).toEqual(["human", "ai"])
    expect(final.pending).toBeNull()
  })

  it("runs a tool and returns to the model with its result", async () => {
    const model = new ScriptedModel([calling("c1", "echo_tool", {}), new AIMessage({ content: "结果是 ECHOED" })])
    const { built } = graph(model, [echoTool, delegateTool])

    const final = await built.invoke(turn("跑一下"), thread("tool"))

    expect(model.calls).toBe(2)
    expect(final.messages.map((m) => m.getType?.())).toEqual(["human", "ai", "tool", "ai"])
    expect(String(toolMessages(final)[0]?.content)).toBe("ECHOED")
  })

  it("ends the turn on a known delegation, leaving that call for the expert", async () => {
    const model = new ScriptedModel([
      new AIMessage({
        content: "",
        tool_calls: [
          { id: "c-echo", name: "echo_tool", args: {}, type: "tool_call" },
          { id: "c-hop", name: DELEGATE_TOOL, args: { agent: "terra", brief: "改 a.ts", handles: ["conclusion:9a", ""] }, type: "tool_call" },
        ],
      }),
      new AIMessage({ content: "不该到这" }),
    ])
    const { built } = graph(model, [echoTool, delegateTool])

    const final = await built.invoke(turn("改文件"), thread("hop"))

    // One model call: the run leaves the graph at the decision, so the expert's
    // answer cannot arrive after the lead already concluded.
    expect(model.calls).toBe(1)

    expect(final.pending).toEqual({ agentId: "terra", brief: "改 a.ts", handles: ["conclusion:9a"], callId: "c-hop" })

    // The sibling call is closed with an explanation, and the hop's call is the
    // only one left open - the expert answers it.
    expect(toolMessages(final).map((m) => m.tool_call_id)).toEqual(["c-echo"])
    expect(String(toolMessages(final)[0]?.content)).toMatch(/先处理委派/)
  })

  it("tells the model about an unknown expert and keeps going", async () => {
    const model = new ScriptedModel([
      calling("c1", DELEGATE_TOOL, { agent: "ghost", brief: "x" }),
      new AIMessage({ content: "那我自己来" }),
    ])
    const { built } = graph(model, [echoTool, delegateTool])

    const final = await built.invoke(turn("交给鬼"), thread("ghost"))

    expect(final.pending).toBeNull()
    expect(model.calls).toBe(2)
    // The delegate tool itself answered, so the transcript has no dangling call.
    expect(String(toolMessages(final)[0]?.content)).toBe("DELEGATE-ACK")
  })

  it("pauses on an approval raised inside a tool and resumes with the answer", async () => {
    const model = new ScriptedModel([
      calling("c1", "approval_tool", {}),
      new AIMessage({ content: "写好了" }),
    ])
    const { built } = graph(model, [approvalTool, delegateTool])
    const config = thread("approval")

    const paused = await built.invoke(turn("写文件"), config)
    const pending = (paused as { __interrupt__?: Array<{ id: string; value?: unknown }> }).__interrupt__

    expect(pending ?? []).toHaveLength(1)
    expect((pending?.[0]?.value as { ask?: string }).ask).toBe("may I write this?")

    const resumed = await built.invoke(new Command({ resume: { outcome: "allow" } }), config)

    expect(model.calls).toBe(2)
    expect(String(toolMessages(resumed)[0]?.content)).toContain('"outcome":"allow"')
    expect(String(resumed.messages.at(-1)?.content)).toContain("写好了")
  })
})

describe("an inherited checkpoint_id", () => {
  it("is ignored rather than loaded, which is measured - not relied on", async () => {
    /*
     * This test exists because a comment once claimed the opposite. Time travel
     * sets `configurable.checkpoint_id`; if a hop forwarded the parent's config, one
     * could assume the expert would try to load an id that only exists in the lead's
     * thread and blow up. It does not: an unknown id starts the run fresh, no error.
     *
     * Recorded so nobody designs a guard against a failure that does not happen, and
     * so the claim "config forwarding is safe here" rests on a run rather than on
     * reading the source.
     */
    const model = new ScriptedModel([new AIMessage({ content: "照常答完" })])
    const { built } = graph(model, [echoTool, delegateTool])

    const final = await built.invoke(turn("时间旅行"), {
      configurable: { thread_id: "borrow", checkpoint_id: "019e-does-not-belong" },
    })

    expect(String(final.messages.at(-1)?.content)).toContain("照常答完")
  })
})
