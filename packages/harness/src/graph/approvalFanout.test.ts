import { describe, expect, it } from "vitest"
import { Annotation, Command, MemorySaver, StateGraph, START, END, interrupt, messagesStateReducer } from "@langchain/langgraph"

/**
 * Two approvals open at once - the case a team makes ordinary.
 *
 * This is the property the whole permission model rests on: **a yes is only a yes to
 * the thing that was shown.** Two parallel experts asking to write means two pending
 * interrupts, and a resume value that reaches both is one click authorising a write
 * nobody read.
 *
 * The bare-value form was measured to do exactly that before the fix; these tests
 * pin both the failure (strict mode refuses it) and the correct shape (per-id map,
 * the other question still pending, its node not advanced).
 */

const State = Annotation.Root({
  messages: Annotation({ reducer: messagesStateReducer, default: () => [] }),
  answers: Annotation<Record<string, string>>({ reducer: (a, b) => ({ ...a, ...b }), default: () => ({}) }),
  ran: Annotation<string[]>({ reducer: (a, b) => [...(a ?? []), ...(b ?? [])], default: () => [] }),
})

function askNode(name: string, level: string) {
  return async () => {
    const answer = interrupt<{ tool: string; level: string }>({ tool: name, level })

    // Only reached if this specific question was answered.
    return { answers: { [name]: JSON.stringify(answer) }, ran: [`${name}:after-interrupt`] }
  }
}

function twoAskGraph() {
  return new StateGraph(State)
    .addNode("terra", askNode("terra", "workspace-write"))
    .addNode("saturn", askNode("saturn", "outside-write"))
    .addEdge(START, "terra")
    .addEdge(START, "saturn")
    .addEdge("terra", END)
    .addEdge("saturn", END)
    .compile({ checkpointer: new MemorySaver() })
}

async function pendingIds(graph: ReturnType<typeof twoAskGraph>, config: { configurable: Record<string, unknown> }): Promise<string[]> {
  const state = await graph.getState(config)
  const ids: string[] = []

  for (const task of state.tasks) for (const item of task.interrupts ?? []) if (item.id) ids.push(item.id)

  return ids
}

describe("two approvals pending at once", () => {
  it("refuses a bare resume value instead of answering both", async () => {
    const graph = twoAskGraph()
    const config = { configurable: { thread_id: "fanout-strict", __pregel_strict_resume: true } }

    const first = await graph.invoke({}, config)
    expect(((first as { __interrupt__?: unknown[] }).__interrupt__ ?? []).length).toBe(2)

    // One "allow" for a workspace-write must not become an allow for an
    // outside-write queued in the same step.
    await expect(graph.invoke(new Command({ resume: { outcome: "allow" } }), config)).rejects.toThrow(/interrupt id/i)

    const after = await graph.getState(config)
    const stillPending: string[] = []
    for (const task of after.tasks) for (const item of task.interrupts ?? []) if (item.id) stillPending.push(item.id)
    expect(stillPending).toHaveLength(2)
  })

  it("answers exactly the one interrupt a map names, and leaves the other paused", async () => {
    const graph = twoAskGraph()
    const config = { configurable: { thread_id: "fanout-map", __pregel_strict_resume: true } }

    const first = (await graph.invoke({}, config)) as {
      __interrupt__?: Array<{ id: string; value?: { tool?: string } }>
    }
    const pending = first.__interrupt__ ?? []
    const terra = pending.find((item) => item.value?.tool === "terra")
    const saturn = pending.find((item) => item.value?.tool === "saturn")
    if (terra === undefined || saturn === undefined) throw new Error("探针没拿到两个问题")

    const afterOne = (await graph.invoke(new Command({ resume: { [terra.id]: { outcome: "allow" } } }), config)) as {
      __interrupt__?: Array<{ id: string; value?: { tool?: string } }>
      answers?: Record<string, string>
      ran?: string[]
    }

    // terra proceeded with the answer it was given...
    expect(afterOne.answers?.terra).toContain("allow")
    expect(afterOne.ran ?? []).toContain("terra:after-interrupt")
    // ...and saturn did not proceed at all, with its question still open.
    expect(afterOne.answers?.saturn).toBeUndefined()
    expect(afterOne.ran ?? []).not.toContain("saturn:after-interrupt")
    expect((afterOne.__interrupt__ ?? []).map((item) => item.value?.tool)).toEqual(["saturn"])

    // Answering the rest with an explicit denial lets the run finish, and the
    // denial is what the node sees - not silence, and not the other answer.
    const settled = await graph.invoke(
      new Command({ resume: { [saturn.id]: { outcome: "deny", note: "不越界" } } }),
      config,
    )

    expect((await pendingIds(graph, config)).length).toBe(0)
    expect((settled as { answers: Record<string, string> }).answers.saturn).toContain("deny")
  })

  it("treats a dismissal as a denial for that id only", async () => {
    const graph = twoAskGraph()
    const config = { configurable: { thread_id: "fanout-dismiss", __pregel_strict_resume: true } }

    const pending = ((await graph.invoke({}, config)) as { __interrupt__?: Array<{ id: string; value?: { tool?: string } }> })
      .__interrupt__ ?? []

    const terra = pending.find((item) => item.value?.tool === "terra")
    if (terra === undefined) throw new Error("没有 terra 的问题")

    const result = await graph.invoke(new Command({ resume: { [terra.id]: { outcome: "deny", note: "user dismissed the approval prompt" } } }), config)

    expect((result as { answers: Record<string, string> }).answers.terra).toContain("dismissed")
    expect((result as { ran?: string[] }).ran ?? []).not.toContain("saturn:after-interrupt")
  })
})
