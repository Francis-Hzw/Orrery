import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { AIMessage, ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { ChatResult } from "@langchain/core/outputs"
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
    expect(distiller.seen[0]?.ids.length).toBeGreaterThan(0)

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

    // The distiller is fire-and-forget by design, so the wait is on the observable, not
    // on a guessed number of microtasks: fixed `tick()` counts pass by luck and fail by
    // scheduling.
    for (let attempt = 0; attempt < 50 && store.stats("conv-4").distillCalls < 2; attempt += 1) await tick()

    const stats = store.stats("conv-4")
    expect(stats.offloaded).toBe(2)
    // The whole point of the pass-through: one ledger, still readable apart. A bill the
    // store cannot split is a cost nobody can switch off.
    expect(stats.distillBy.map((spend) => spend.producer)).toEqual([LEAD_PRODUCER, "terra"])
    expect(stats.distillInputTokens).toBe(1800)
    expect(stats.distillCalls).toBe(2)
  })
})
