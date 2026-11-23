import { describe, expect, it } from "vitest"
import { ToolMessage, type BaseMessage } from "@langchain/core/messages"
import type { RunnableConfig } from "@langchain/core/runnables"
import { buildSupervisor, refusalText, routeAfterLead, routeAfterRefusal, type HopRequest, type SupervisorState } from "./supervisor"

/**
 * The stubs stand in for compiled agents. What these tests are about is the
 * parent's behaviour - where control goes, which tool call gets closed, and when
 * the loop stops - and none of that needs a model. Whether a `delegate` tool can
 * actually end the lead's own graph is a separate question and was measured
 * against the installed library (ToolNode passes a tool's `Command` through,
 * `tool_node.js:209`), not assumed here.
 */
function hop(overrides: Partial<HopRequest> = {}): HopRequest {
  return { agentId: "terra", brief: "把 a.ts 改掉", handles: ["conclusion:8f2a"], callId: "call-1", ...overrides }
}

function toolMessages(messages: readonly unknown[]): ToolMessage[] {
  return messages.filter((message): message is ToolMessage => message instanceof ToolMessage)
}

describe("routeAfterLead", () => {
  it("ends when the lead is simply answering", () => {
    expect(routeAfterLead({ pending: null, hops: 0 }, ["terra"], 6)).toBe("answer")
    expect(routeAfterLead({ pending: hop({ agentId: "" }), hops: 0 }, ["terra"], 6)).toBe("answer")
  })

  it("routes a known expert and refuses an unknown one", () => {
    expect(routeAfterLead({ pending: hop(), hops: 0 }, ["terra"], 6)).toBe("expert")
    expect(routeAfterLead({ pending: hop({ agentId: "ghost" }), hops: 0 }, ["terra"], 6)).toBe("refuse")
  })

  it("refuses once the hop budget is spent", () => {
    expect(routeAfterLead({ pending: hop(), hops: 6 }, ["terra"], 6)).toBe("refuse")
  })
})

describe("routeAfterRefusal", () => {
  it("hands back to the lead once, then stops", () => {
    expect(routeAfterRefusal({ refusals: 0 }, 2)).toBe("lead")
    expect(routeAfterRefusal({ refusals: 1 }, 2)).toBe("lead")
    expect(routeAfterRefusal({ refusals: 2 }, 2)).toBe("end")
  })
})

describe("refusalText", () => {
  it("names the experts that do exist", () => {
    expect(refusalText(hop({ agentId: "ghost" }), ["terra", "saturn"], 6, 0)).toMatch(/terra、saturn/)
  })

  it("says so plainly when there is nobody at all", () => {
    expect(refusalText(hop({ agentId: "ghost" }), [], 6, 0)).toMatch(/没有启用中的专家/)
  })

  it("states the budget rather than pretending the expert is unavailable", () => {
    expect(refusalText(hop(), ["terra"], 2, 2)).toMatch(/上限（2，已用 2）/)
  })
})

describe("the supervisor graph", () => {
  it("goes lead -> expert -> lead, and closes the tool call the lead left open", async () => {
    const log: string[] = []

    const graph = buildSupervisor({
      experts: {
        terra: async (state) => {
          log.push(`expert:${state.pending?.agentId}`)
          return {
            messages: [new ToolMessage({ tool_call_id: state.pending?.callId ?? "", content: "改了 src/a.ts" })],
            lastOutcome: { agentId: "terra", text: "改了 src/a.ts", ok: true },
          }
        },
      },
      lead: async () => {
        log.push("lead")
        if (log.filter((entry) => entry === "lead").length === 1) return { pending: hop() }
        // The real lead subgraph never writes this channel: clearing the hop is the
        // expert node job, and a stub that "helpfully" returns null here would hide it.
        return {}
      },
    })

    const final = await graph.invoke({ messages: [], hops: 0 }, { configurable: { thread_id: "s1" } } as RunnableConfig)

    // An assertion on the order rather than on completion: a graph whose START edge
    // is missing returns the input state with no error and no work done.
    expect(log).toEqual(["lead", "expert:terra", "lead"])
    expect(final.pending).toBeNull()
    expect(final.hops).toBe(1)
    expect(toolMessages(final.messages).map((message) => message.tool_call_id)).toEqual(["call-1"])
    expect(String(toolMessages(final.messages)[0]?.content)).toContain("改了 src/a.ts")
  })

  it("keeps a single outcome after two hops instead of accumulating a list", async () => {
    const graph = buildSupervisor({
      experts: {
        terra: async (state) => ({
          messages: [new ToolMessage({ tool_call_id: state.pending?.callId ?? "", content: "第一次" })],
          lastOutcome: { agentId: "terra", text: "第一次", ok: true },
        }),
      },
      lead: async (state) => {
        const asked = toolMessages(state.messages).length
        if (asked === 0) return { pending: hop({ callId: "c1" }) }
        if (asked === 1) return { pending: hop({ callId: "c2" }) }
        return {}
      },
    })

    const final = await graph.invoke({ messages: [], hops: 0 }, { configurable: { thread_id: "s2" } } as RunnableConfig)

    expect(final.hops).toBe(2)
    expect(toolMessages(final.messages)).toHaveLength(2)
    // The regression this guards: an append reducer here produced the same hop
    // twice across the boundary, which would show up as an expert appearing two
    // rows in the board.
    expect(final.lastOutcome).toEqual({ agentId: "terra", text: "第一次", ok: true })
  })

  it("sends an unknown expert back to the lead as a refusal, not a crash", async () => {
    const log: string[] = []
    const graph = buildSupervisor({
      experts: { terra: async () => ({}) },
      lead: async (state) => {
        log.push("lead")
        return toolMessages(state.messages).length === 0 ? { pending: hop({ agentId: "ghost" }) } : {}
      },
    })

    const final = await graph.invoke({ messages: [], hops: 0 }, { configurable: { thread_id: "s3" } } as RunnableConfig)

    expect(log).toEqual(["lead", "lead"])
    expect(String(toolMessages(final.messages)[0]?.content)).toMatch(/没有名为 "ghost"/)
  })

  it("stops looping at the hop budget and ends after a bounded number of refusals", async () => {
    const graph = buildSupervisor({
      maxHops: 2,
      maxRefusals: 2,
      experts: {
        terra: async (state) => ({
          messages: [new ToolMessage({ tool_call_id: state.pending?.callId ?? "", content: "干活" })],
        }),
      },
      // A lead that never accepts the refusal: without the refusal ceiling the only
      // thing stopping it would be the graph-wide recursion limit, which aborts
      // *after* leaving an unanswered tool call in the checkpoint.
      lead: async (state) => ({ pending: hop({ callId: `c${toolMessages(state.messages).length + 1}` }) }),
    })

    const final = await graph.invoke({ messages: [], hops: 0, refusals: 0 }, { configurable: { thread_id: "s4" } } as RunnableConfig)

    expect(final.hops).toBe(4)
    expect(final.refusals).toBe(2)
    expect(final.pending).toBeNull()

    const closed = toolMessages(final.messages)
    expect(closed).toHaveLength(4)
    expect(String(closed.at(-1)?.content)).toMatch(/上限（2，已用 3）/)
    // Nothing may end with a tool call nobody answered - the next request would be
    // rejected by the provider for a reason that points nowhere near here.
    expect(closed.map((message) => message.tool_call_id)).toEqual(["c1", "c2", "c3", "c4"])
  })

  it("runs a team with no experts at all without delegating anywhere", async () => {
    const graph = buildSupervisor({
      experts: {},
      lead: async () => ({}),
    })

    const final = await graph.invoke({ messages: [], hops: 0 }, { configurable: { thread_id: "s5" } } as RunnableConfig)

    expect(final.hops).toBe(0)
    expect((final.messages as BaseMessage[]).length).toBe(0)
  })
})
