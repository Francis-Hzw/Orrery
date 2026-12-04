import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { ChatResult } from "@langchain/core/outputs"
import { estimateMessagesTokens } from "./tokens"
import { ContextBudgetExceeded } from "./budget"
import { applyContextView, type LeadContext } from "./view"
import { ContextStore, LEAD_PRODUCER } from "./store"
import { CoverageLedger, fileSubject } from "./coverage"
import { createDistiller, type Distiller } from "./distiller"

/**
 * The view is the one function two different callers must share - the lead's prompt and an
 * expert's - and until this file nothing in the repo drove it directly. That gap is how
 * `conversationId`/`agentId` reached the tools in a test factory and not in `bootstrap`'s
 * production one, twice in one day. Every case here asserts on what the view *sent to its
 * collaborators*, because that is the contract the rest of the system relies on and the one
 * thing a fixture-shaped test cannot see.
 */

let tmpRoot: string
let cwd: string
let store: ContextStore

const TEXT = "line of code that is long enough to matter\n".repeat(60)

/**
 * What `read_file` actually answers with. The envelope matters twice over: eligibility is
 * measured on the body the tool returned, and `fileCoverage` reads `fromLine`/`truncated`
 * out of it - hand the view a bare string and it correctly reports that the model was shown
 * no file at all, which is a different test than the one being written here.
 */
function envelope(content: string): string {
  return JSON.stringify({ fromLine: 1, toLine: content.split("\n").length, truncated: false, content })
}

const BODY = envelope(TEXT)

let counter = 0

function turn(tool: string, args: Record<string, unknown>, body: string): BaseMessage[] {
  counter += 1
  const callId = `call-${counter}`

  return [
    new AIMessage({ content: "", tool_calls: [{ name: tool, args, id: callId, type: "tool_call" }] }),
    new ToolMessage({ content: body, tool_call_id: callId, name: tool }),
  ]
}

function shown(messages: BaseMessage[], index: number): string {
  return String((messages[index] as ToolMessage).content)
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

interface EnqueueCall {
  threadId: string
  ids: readonly string[]
  scope?: { runId?: string; producer?: string }
}

function recording(): Distiller & { seen: EnqueueCall[] } {
  const seen: EnqueueCall[] = []

  return {
    seen,
    enqueue(threadId, ids, scope) {
      seen.push({ threadId, ids, ...(scope === undefined ? {} : { scope }) })
    },
  }
}

/**
 * `protectNewestPerSubject` is off *in this file only*. Protection keeps the one newest
 * live view of every subject verbatim, so a fixture with a single read would offload
 * nothing and the assertions below would be about an empty list. The production default
 * stays on - `offload.test.ts` covers that path and §9.1 pins the trade - and the coverage
 * case switches it back on because that is the shape the lead really runs in.
 */
function context(over: Partial<LeadContext> = {}): LeadContext {
  return {
    store,
    cwd,
    thresholdTokens: 40,
    liveWindow: 0,
    protectNewestPerSubject: false,
    coverage: new CoverageLedger(),
    ...over,
  }
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-view-")))
  cwd = path.join(tmpRoot, "proj")
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true })
  store = ContextStore.fromFilePath(path.join(tmpRoot, "context.sqlite"))
})

afterAll(() => {
  store.close()
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it("calibrates only a matched previous prompt and keeps model/agent budgets separate", () => {
  const lead = context({ agentModels: { lead: "vendor:calibrated", terra: "vendor:expert" },
    profiles: { models: { "vendor:expert": { contextWindowTokens: 6000, responseReserveTokens: 1000 } } } })
  const user = new HumanMessage({ id: "calibration-user", content: "hello" })
  applyContextView(lead, [user], { conversationId: "calibration", runId: "first" })
  const raw = store.latestView("calibration", "lead")!.rawAfterTokens!
  const response = new AIMessage({ id: "calibration-reply", content: "done", usage_metadata: { input_tokens: raw * 2, output_tokens: 1, total_tokens: raw * 2 + 1 } })
  const messages = [user, response, new HumanMessage("continue")]
  applyContextView(lead, messages, { conversationId: "calibration", runId: "second" })
  expect(store.latestView("calibration", "lead")!.estimateScale).toBe(2)
  applyContextView(lead, messages, { conversationId: "calibration", runId: "rerender" })
  expect(store.calibration("vendor:calibrated").samples).toHaveLength(1)
  applyContextView(lead, [user], { conversationId: "calibration", runId: "expert", agentId: "terra" })
  expect(store.latestView("calibration", "terra")).toMatchObject({ estimateScale: 1, contextWindowTokens: 6000, responseReserveTokens: 1000 })
  store.calibrate("vendor:calibrated", "invalid", raw, Number.NaN)
  expect(store.calibration("vendor:calibrated").samples).toHaveLength(1)
})

describe("what the view hands to its collaborators", () => {
  it("tells the distiller which agent's view asked, because the bill is per knob", () => {
    const distiller = recording()

    applyContextView(context({ distiller }), turn("read_file", { path: "src/a.ts" }, BODY), {
      conversationId: "conv-1",
      agentId: "terra",
      runId: "run-terra",
    })

    expect(distiller.seen).toHaveLength(1)
    expect(distiller.seen[0]).toMatchObject({
      threadId: "conv-1",
      scope: { runId: "run-terra", producer: "terra" },
    })
    expect(distiller.seen[0]?.ids).toHaveLength(0)
    applyContextView(context({ distiller }), turn("read_file", { path: "src/a.ts" }, BODY), {
      conversationId: "conv-1", agentId: "terra", runId: "run-terra-next",
    })
    expect(distiller.seen[1]?.ids.length).toBeGreaterThan(0)

    // The lead's own render is charged to the lead rather than left undefined for someone
    // to guess at: absence in this field means "nobody knows who spent this".
    const leadOnly = recording()
    applyContextView(context({ distiller: leadOnly }), turn("read_file", { path: "src/b.ts" }, BODY), {
      conversationId: "conv-1",
      runId: "run-lead",
    })
    expect(leadOnly.seen[0]?.scope).toEqual({ runId: "run-lead", producer: LEAD_PRODUCER })
  })

  it("publishes coverage under the agent that was shown the file, not the conversation alone", () => {
    const coverage = new CoverageLedger()

    applyContextView(context({ coverage, protectNewestPerSubject: true }), turn("read_file", { path: "src/c.ts" }, BODY), {
      conversationId: "conv-2",
      agentId: "terra",
      runId: "run-1",
    })

    const subject = fileSubject(path.join(cwd, "src", "c.ts"))
    expect(coverage.peek({ conversationId: "conv-2", agentId: "terra" }, subject)?.whole).toBe(true)
    // The control that makes the line above about attribution rather than about a ledger
    // that answers for anybody: the same conversation, a different agent.
    expect(coverage.peek({ conversationId: "conv-2" }, subject)).toBeUndefined()
  })

  it("stores nothing when the caller asked for a verbatim view", () => {
    const before = store.count("conv-3")

    const messages = applyContextView(context(), turn("read_file", { path: "src/d.ts" }, BODY), {
      conversationId: "conv-3",
      agentId: "terra",
      runId: "run-1",
      verbatim: true,
    })

    // The body stays whole in front of the model - the expert's default, and the reason
    // its coverage answer is exact rather than inferred.
    expect(shown(messages, 1)).toBe(BODY)
    expect(store.count("conv-3")).toBe(before)
  })

  it("reaches one store under the conversation, billed back apart by agent", async () => {
    /*
     * A real subclass rather than an object cast to `BaseChatModel`. The cast is how this
     * test first failed silently: the fake defined `_generate`, production calls `invoke`,
     * and `createDistiller`'s `catch` swallowed the resulting "invoke is not a function"
     * into a log line - leaving a test that asserted on a bill nobody had paid. Extending
     * the class makes TypeScript check the same surface the harness uses.
     */
    class PricedModel extends BaseChatModel {
      lc_name = () => "PricedModel"

      _llmType(): string {
        return "priced-fake"
      }

      override async _generate(): Promise<ChatResult> {
        const reply = '{"summary":"一个文件的整份内容","condition":"要逐字核对时"}'

        return {
          generations: [
            {
              text: reply,
              message: new AIMessage({
                content: reply,
                usage_metadata: { input_tokens: 900, output_tokens: 30, total_tokens: 930 },
              }),
            },
          ],
        }
      }
    }

    const distiller = createDistiller({ model: new PricedModel({}), store })

    // Two views of one conversation: the lead's render offloads first, the expert's second.
    applyContextView(context({ distiller }), turn("read_file", { path: "src/e.ts" }, BODY), {
      conversationId: "conv-4",
      runId: "run-lead",
    })
    applyContextView(context({ distiller }), turn("read_file", { path: "src/f.ts" }, BODY), {
      conversationId: "conv-4",
      agentId: "terra",
      runId: "run-terra",
    })

    // A one-off index entry stays mechanical. Reusing it in another prompt earns a summary.
    applyContextView(context({ distiller }), turn("read_file", { path: "src/e.ts" }, BODY), {
      conversationId: "conv-4", runId: "run-lead-next",
    })
    applyContextView(context({ distiller }), turn("read_file", { path: "src/f.ts" }, BODY), {
      conversationId: "conv-4", agentId: "terra", runId: "run-terra-next",
    })

    // The distiller is fire-and-forget by design, so the wait is on the observable, not
    // on a guessed number of microtasks: fixed `tick()` counts pass by luck and fail by
    // scheduling.
    for (let attempt = 0; attempt < 50 && store.stats("conv-4").distilled < 2; attempt += 1) await tick()

    const stats = store.stats("conv-4")
    expect(stats.offloaded).toBe(2)
    // The whole point of the pass-through: one ledger, still readable apart. A bill the
    // store cannot split is a cost nobody can switch off.
    expect(stats.distillBy.map((spend) => spend.producer)).toEqual([LEAD_PRODUCER, "terra"])
    expect(stats.distillInputTokens).toBe(1800)
    expect(stats.distillCalls).toBe(2)
  })
})


describe("total context budget", () => {
  const scope = (conversationId: string) => ({ conversationId, runId: "budget-run", promptOverheadTokens: 100 })

  it("evicts old unique reads under pressure while retaining recent tool results", () => {
    const coverage = new CoverageLedger()
    const body = envelope("x".repeat(8000))
    const messages = [new HumanMessage("目标及约束必须保留"),
      ...Array.from({ length: 8 }, (_, i) => turn("read_file", { path: "src/budget-" + i + ".ts" }, body)).flat()]
    const before = messages.map((message) => message.content)
    const shown = applyContextView(context({ coverage, thresholdTokens: 100000, liveWindow: 3,
      protectNewestPerSubject: true, contextWindowTokens: 10000, responseReserveTokens: 500 }), messages, scope("budget-files"))
    expect(estimateMessagesTokens(shown)).toBeLessThanOrEqual(8400)
    expect(shown.slice(-6).filter((message) => message instanceof ToolMessage).every((message) => message.content === body)).toBe(true)
    expect(shown[0]?.content).toBe("目标及约束必须保留")
    expect(coverage.peek({ conversationId: "budget-files" }, fileSubject(path.join(cwd, "src/budget-0.ts")))).toMatchObject({ whole: false })
    expect(coverage.peek({ conversationId: "budget-files" }, fileSubject(path.join(cwd, "src/budget-7.ts")))).toMatchObject({ whole: true })
    expect(messages.map((message) => message.content)).toEqual(before)
    const latest = store.stats("budget-files").latestViews?.[0]
    expect(latest).toMatchObject({ afterTokens: estimateMessagesTokens(shown) + 100, overBudget: false,
      reductionTokens: estimateMessagesTokens(messages) - estimateMessagesTokens(shown) })
  })

  it("archives complete old exchanges without deleting user constraints or creating orphan results", () => {
    const coverage = new CoverageLedger()
    const messages = [new SystemMessage("系统规则"), new HumanMessage("原始目标：不要修改配置"),
      ...turn("read_file", { path: "src/archived.ts" }, BODY), new AIMessage("旧过程".repeat(4000)),
      new HumanMessage("接下来继续测试"), ...turn("read_file", { path: "src/current.ts" }, BODY)]
    const shown = applyContextView(context({ coverage, liveWindow: 3, protectNewestPerSubject: true, contextWindowTokens: 4000, responseReserveTokens: 400 }), messages, scope("budget-history"))
    expect(estimateMessagesTokens(shown)).toBeLessThanOrEqual(3100)
    expect(shown.filter((message) => message instanceof HumanMessage).map((message) => message.content))
      .toEqual(["原始目标：不要修改配置", "接下来继续测试"])
    expect(shown[0]?.content).toBe("系统规则")
    expect(shown.filter((message) => message instanceof ToolMessage)).toHaveLength(1)
    const archived = store.search({ threadId: "budget-history", tool: "conversation_history" })
    expect(archived).toHaveLength(1)
    expect(store.get("budget-history", archived[0]!.id)?.body).toContain("旧过程")
    expect(coverage.peek({ conversationId: "budget-history" }, fileSubject(path.join(cwd, "src/archived.ts")))).toMatchObject({ whole: false })
    expect(coverage.peek({ conversationId: "budget-history" }, fileSubject(path.join(cwd, "src/current.ts")))).toMatchObject({ whole: true })
  })

  it("refuses over-budget user or current-turn content instead of silently truncating", () => {
    const view = context({ liveWindow: 3, protectNewestPerSubject: true, contextWindowTokens: 2000, responseReserveTokens: 400 })
    expect(() => applyContextView(view, [new HumanMessage("约束".repeat(3000))], scope("budget-user")))
      .toThrow(ContextBudgetExceeded)
    expect(store.stats("budget-user").latestViews?.[0]?.overBudget).toBe(true)
    expect(() => applyContextView(view, [new HumanMessage("继续"), ...turn("read_file", { path: "src/large.ts" }, envelope("x".repeat(12000)))], scope("budget-current")))
      .toThrow(ContextBudgetExceeded)
  })

  it("charges prompt overhead and preserves the expert's opt-out", () => {
    const view = context({ contextWindowTokens: 4000, responseReserveTokens: 400 })
    expect(() => applyContextView(view, [new HumanMessage("a".repeat(8000))], { ...scope("budget-tools"), promptOverheadTokens: 1500 }))
      .toThrow(ContextBudgetExceeded)
    expect(() => applyContextView(view, [new HumanMessage("继续"), new AIMessage("旧".repeat(4000)), new HumanMessage("当前")],
      { ...scope("budget-expert"), agentId: "terra", verbatim: true })).toThrow(ContextBudgetExceeded)
    expect(store.count("budget-expert")).toBe(0)
  })
})
