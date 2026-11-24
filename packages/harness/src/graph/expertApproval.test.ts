import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { AIMessage } from "@langchain/core/messages"
import type { ChatGeneration, ChatResult } from "@langchain/core/outputs"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { MemorySaver, interrupt } from "@langchain/langgraph"
import type { BaseCheckpointSaver } from "@langchain/langgraph"
import { defaultTeam, type TeamConfig } from "@orrery/shared"
import { NodeSqliteSaver } from "../persistence/checkpointer"
import { adaptTools } from "../tools/adapter"
import { ToolRegistry, type ToolDefinition } from "../tools/registry"
import { scopeIdentity } from "./bootstrap"
import { defaultPolicy } from "../permissions/defaults"
import { z } from "zod"
import type { ModelEvent } from "../agui/translate"
import { createLeadRuntime } from "./lead"

/**
 * An approval raised *inside an expert* has to become a card, and answering it has to
 * let that one call proceed - which is the part §8.2 accepted as a cost and this run
 * found unpayable.
 *
 * Measured before this test existed (real gateways, `scripts/probe-expert-write.mts`
 * scenario 3, three runs the same): the nested `graph.stream` threw the interrupt into
 * the hop node's `catch`, the lead was handed `Terra 执行失败：[{…"reason":"tool-approval"…}]`
 * and kept talking, and `pendingInterrupts` answered zero cards - so nobody was ever
 * asked, and an expert could not perform any gated action at all.
 *
 * Stub models and a stub tool here, for two reasons. The contract is about the graph, the
 * checkpointer and the resume map, none of which a real model changes; and the side effect
 * has to be *countable* - "exactly once, after the click" is the whole claim, and no
 * vendor's prose could show it.
 */

let workspace: string
let root: string

/** Calls that actually reached the effect, with the decision that unlocked each. */
const executed: string[] = []

const gatedTool: ToolDefinition = {
  name: "shell",
  description: "Stub of an execute-level tool.",
  parameters: z.object({ note: z.string().optional() }),
  risk: { name: "shell", floor: "execute", pathArgs: [] },

  async execute(args) {
    executed.push(String(args.note ?? "unnamed"))
    return { ran: true, note: args.note ?? "" }
  },
}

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
    return this
  }

  async _generate(): Promise<ChatResult> {
    this.calls += 1
    const turn = this.turns[this.index] ?? new AIMessage({ content: "TURN-EXHAUSTED" })
    this.index += 1

    return { generations: [{ text: "", message: turn, type: "ChatGeneration" } as ChatGeneration] }
  }
}

function teamWithTerra(): TeamConfig {
  const base = defaultTeam()
  base.enabled = true
  for (const expert of base.experts) {
    // Only terra runs and only terra holds the gated tool; the roster still satisfies
    // `beforeDelivery` exactly once, which is what makes validation accept the file.
    expert.enabled = expert.id === "terra"
    expert.capabilities = expert.id === "terra" ? ["shell"] : []
  }

  return base
}

const hop = (note: string) => new AIMessage({ content: "", tool_calls: [{ id: "h1", name: "delegate", args: { agent: "terra", brief: `跑一下 ${note}`, handles: [] }, type: "tool_call" }] })
const gatedCall = (note: string) => new AIMessage({ content: "", tool_calls: [{ id: `t-${note}`, name: "shell", args: { note }, type: "tool_call" }] })

async function collect(events: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const seen: ModelEvent[] = []
  for await (const event of events) seen.push(event)

  return seen
}

/**
 * One checkpointer for the whole file, the way the sidecar holds one: a paused round and
 * the resume round have to find the same state, and a fresh instance per call would make
 * "resume" mean "start over" and hide exactly the bug under test.
 */
const saver = new MemorySaver()
const savers: NodeSqliteSaver[] = []

function wired(threadId: string, note: string, checkpointer?: BaseCheckpointSaver, models?: { lead: ScriptedModel; expert: ScriptedModel }) {
  const registry = new ToolRegistry([gatedTool])
  const leadModel = models?.lead ?? new ScriptedModel([hop(note), new AIMessage({ content: "收尾" })])
  const expertModel = models?.expert ?? new ScriptedModel([gatedCall(note), new AIMessage({ content: `${note} 做完了` })])

  const runtime = createLeadRuntime({
    model: leadModel,
    tools: [],
    checkpointer: checkpointer ?? saver,
    team: {
      team: teamWithTerra(),
      toolRegistry: registry,
      // The production shape: the same context factory, whose `requestApproval` is
      // `askHuman`, which is what calls `interrupt()` inside the tool.
      toolsFor: (subset) =>
        adaptTools(subset, (scope) => ({
          cwd: workspace,
          policy: defaultPolicy([workspace], path.join(root, "home")),
          ...scopeIdentity(scope),
          requestApproval: (request) =>
            interrupt({ reason: "tool-approval", message: `${request.toolName}: ${request.summary}`, metadata: { ...request } }),
        })),
      modelFor: () => expertModel,
      maxHops: 3,
    },
  })

  return { runtime, leadModel, expertModel }
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-expert-approval-")))
  workspace = path.join(root, "ws")
  fs.mkdirSync(workspace, { recursive: true })
})

afterAll(() => {
  for (const instance of savers) instance.close()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("an approval raised inside an expert", () => {
  it("pauses the run and asks the person, instead of failing the hop", async () => {
    executed.length = 0
    const threadId = "expert-ask"
    const { runtime } = wired(threadId, "ask-1")

    const events = await collect(runtime({ threadId, prompt: "让专家跑一条命令" }))

    const cards = events.filter((event) => event.kind === "interrupt")
    // The card is the whole feature: without it the user sees an answer that quietly
    // contains "the expert could not do the thing".
    expect(cards).toHaveLength(1)
    if (cards[0]?.kind !== "interrupt") return
    const request = cards[0].interrupt.metadata as { toolName?: string; level?: string; args?: Record<string, unknown> }
    expect(request.toolName).toBe("shell")
    expect(request.level).toBe("execute")
    // Asking is not doing.
    expect(executed).toEqual([])
    // And the failure prose must not be what the lead was handed.
    expect(JSON.stringify(events)).not.toContain("执行失败")
  })

  it("runs exactly the call that was approved, once", async () => {
    executed.length = 0
    const threadId = "expert-allow"
    const { runtime, expertModel } = wired(threadId, "allow-1")

    const first = await collect(runtime({ threadId, prompt: "让专家跑一条命令" }))
    const card = first.find((event) => event.kind === "interrupt")
    if (card?.kind !== "interrupt") throw new Error("第一轮没有问出问题")

    const second = await collect(runtime({ threadId, prompt: "", resume: { [card.interrupt.id as string]: { outcome: "allow" } } }))

    expect(executed).toEqual(["allow-1"])
    // One model turn for the effect and one for the answer: a re-run from the top would
    // show up here as the tool call asking again, which is the duplicate this guards.
    expect(expertModel.calls).toBe(2)
    expect(JSON.stringify(second)).not.toContain("执行失败")
    expect(second.some((event) => event.kind === "tool-call" && event.result.includes("allow-1 做完了"))).toBe(true)
    // Answering must finish the question, not queue the next one: a resume that the
    // nested graph could not match would re-raise, and the user would be asked twice for
    // the same call.
    expect(second.filter((event) => event.kind === "interrupt")).toHaveLength(0)
  })

  it("a denial denies that one call, and the expert still answers", async () => {
    executed.length = 0
    const threadId = "expert-deny"
    const { runtime } = wired(threadId, "deny-1")

    const first = await collect(runtime({ threadId, prompt: "让专家跑一条命令" }))
    const card = first.find((event) => event.kind === "interrupt")
    if (card?.kind !== "interrupt") throw new Error("第一轮没有问出问题")

    const second = await collect(
      runtime({ threadId, prompt: "", resume: { [card.interrupt.id as string]: { outcome: "deny", note: "不要跑这条" } } }),
    )

    expect(executed).toEqual([])
    expect(second.some((event) => event.kind === "tool-call" && event.result.includes("deny-1 做完了"))).toBe(true)
  })

  it("survives a restart as the same question, and is still answerable", async () => {
    /*
     * The claim §8.3 recorded as measured ("a subgraph's interrupt is readable after
     * rebuilding the saver") was measured on compiled nodes. This nesting is a hand
     * invoked `graph.stream`, so it had to be checked again with the durable saver:
     * two `NodeSqliteSaver` instances over one file is what a sidecar restart is - the
     * second one has never seen this run in memory.
     */
    executed.length = 0
    const threadId = "expert-restart"
    const database = path.join(root, "restart-checkpoints.sqlite")
    const expert = new ScriptedModel([gatedCall("restart-1"), new AIMessage({ content: "restart-1 做完了" })])
    const lead = new ScriptedModel([hop("restart-1"), new AIMessage({ content: "收尾" })])

    // Held so `afterAll` can release the file handles: on Windows an open sqlite handle
    // makes the temp directory undeletable, which is a cleanup problem, not a result.
    const paused = NodeSqliteSaver.fromFilePath(database, workspace)
    savers.push(paused)
    const first = await collect(wired(threadId, "restart-1", paused, { lead, expert }).runtime({ threadId, prompt: "让专家跑一条命令" }))
    const card = first.find((event) => event.kind === "interrupt")
    if (card?.kind !== "interrupt") throw new Error("第一轮没有问出问题")

    const reopened = NodeSqliteSaver.fromFilePath(database, workspace)
    savers.push(reopened)
    const restored = await reopened.readPendingInterrupts(threadId)

    // Read back as one question, with the id the resume has to name - not as nothing,
    // which is what this path answered before the fix, and not as two.
    expect(restored).toHaveLength(1)
    expect((restored[0] as { id?: string }).id).toBe(card.interrupt.id)
    expect((restored[0] as { value?: { metadata?: { toolName?: string } } }).value?.metadata?.toolName).toBe("shell")

    const again = await collect(
      wired(threadId, "restart-1", reopened, { lead, expert }).runtime({
        threadId,
        prompt: "",
        resume: { [card.interrupt.id as string]: { outcome: "allow" } },
      }),
    )

    // The question the restart showed is the question the restart can answer.
    expect(executed).toEqual(["restart-1"])
    expect(again.filter((event) => event.kind === "interrupt")).toHaveLength(0)
    expect(JSON.stringify(again)).not.toContain("执行失败")
  })
})
