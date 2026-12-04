import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultPolicy } from "../permissions/defaults"
import { AIMessage, ToolMessage } from "@langchain/core/messages"
import { CoverageLedger, fileSubject } from "../context/coverage"
import { applyContextView } from "../context/view"
import { contentHash } from "../context/tokens"
import { writeFileTool } from "./fs"
import { ContextStore } from "../context/store"
import { createReadConclusionTool, createSearchConclusionsTool } from "./context"
import { invokeTool, ToolRegistry, type ToolContext } from "./registry"

let tmpRoot: string
let store: ContextStore
let registry: ToolRegistry
let ctx: ToolContext

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-conclusion-tool-")))
  store = ContextStore.fromFilePath(path.join(tmpRoot, "context.sqlite"))
  registry = new ToolRegistry([createReadConclusionTool(store), createSearchConclusionsTool(store)])
  ctx = { cwd: tmpRoot, threadId: "t", policy: defaultPolicy([tmpRoot], tmpRoot) }

  store.upsert({
    threadId: "t",
    kind: "tool-result",
    producer: "lead",
    title: 'read_file path="src/auth.ts"',
    summary: "checks the session cookie before rendering",
    body: "the full file contents",
    tool: "read_file",
    argsJson: '{"path":"src/auth.ts"}',
    resourceKey: "file:/auth.ts:0-all",
    subject: "file:/auth.ts",
    contentHash: "h",
    tokensBody: 6,
  })
  // Same store, different conversation.
  store.upsert({
    threadId: "elsewhere",
    kind: "tool-result",
    producer: "lead",
    title: 'read_file path="src/other.ts"',
    summary: "belongs to a session nobody is asking about",
    body: "NOT YOURS",
    tool: "read_file",
    resourceKey: "file:/other.ts:0-all",
    subject: "file:/other.ts",
    contentHash: "h2",
    tokensBody: 3,
  })
})

afterAll(() => {
  store.close()
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

const ownId = () => store.search({ threadId: "t" })[0]?.id ?? ""
const otherThreadId = () => store.search({ threadId: "elsewhere" })[0]?.id ?? ""

async function call(name: string, args: Record<string, unknown>, context: ToolContext = ctx) {
  return invokeTool(registry, { callId: "c1", name, args }, context)
}

describe("read_conclusion", () => {
  it("returns the stored body, and who produced it", async () => {
    const outcome = await call("read_conclusion", { id: ownId() })

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({
      producedBy: "read_file",
      body: "the full file contents",
      args: { path: "src/auth.ts" },
    })
  })

  it("answers an unknown handle with a hint rather than an exception", async () => {
    const outcome = await call("read_conclusion", { id: "does-not-exist" })

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ error: expect.stringContaining("does-not-exist") })
  })

  it("will not read another thread's body from a leaked id", async () => {
    // The id is not a capability. Without this the agent could pull a stale
    // reading of a different project into this conversation, invisibly.
    const outcome = await call("read_conclusion", { id: otherThreadId() })

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ error: expect.stringContaining("in this thread") })
    expect(JSON.stringify(outcome)).not.toContain("NOT YOURS")
  })

  it("refuses rather than searching unscoped when there is no thread id", async () => {
    const outcome = await call("read_conclusion", { id: ownId() }, {
      cwd: tmpRoot,
      policy: defaultPolicy([tmpRoot], tmpRoot),
    })

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ error: expect.stringContaining("thread id") })
  })

  it("rejects an empty id before running", async () => {
    expect((await call("read_conclusion", { id: "" })).status).toBe("error")
  })
})

/**
 * With experts allowed to offload (`ORRERY_AGENT_OFFLOAD=1`), one conversation's index
 * holds bodies read by more than one agent. The answer is not a hidden partition - that
 * would break the handles case above - it is that every entry says whose reading it was,
 * and that can be asked for.
 */
describe("who produced an entry", () => {
  const mixed = "t-mixed"
  const asTerra: ToolContext = {
    cwd: tmpRoot,
    threadId: `${mixed}#terra`,
    conversationId: mixed,
    agentId: "terra",
    policy: defaultPolicy([tmpRoot], tmpRoot),
  }

  const hitsOf = async (args: Record<string, unknown>, context: ToolContext) => {
    const outcome = await call("search_conclusions", args, context)
    if (outcome.status !== "ok") throw new Error(`search failed: ${JSON.stringify(outcome)}`)

    return (outcome.data as { hits: Array<{ title: string; producer: string }> }).hits
  }

  beforeAll(() => {
    store.upsert({
      threadId: mixed,
      producer: "lead",
      kind: "tool-result",
      title: 'read_file path="src/lead.ts"',
      summary: "lead 读过的那份",
      body: "lead 的正文",
      tool: "read_file",
      resourceKey: `file:/${mixed}-lead.ts:0-all`,
      subject: `file:/src/lead.ts`,
      contentHash: "mix-1",
      tokensBody: 4,
    })
    store.upsert({
      threadId: mixed,
      producer: "terra",
      kind: "tool-result",
      title: 'read_file path="src/expert.ts"',
      summary: "专家读过的那份",
      body: "专家的正文",
      tool: "read_file",
      resourceKey: `file:/${mixed}-terra.ts:0-all`,
      subject: `file:/src/expert.ts`,
      contentHash: "mix-2",
      tokensBody: 4,
    })
  })

  it("lists both agents' entries to either of them, and says whose each one is", async () => {
    const hits = await hitsOf({}, asTerra)

    expect(hits.map((hit) => hit.producer).sort()).toEqual(["lead", "terra"])
    // The other half of the same fact: an expert searching the conversation is not being
    // shown a list it cannot attribute, which is what makes the shared index usable.
    expect(hits.every((hit) => typeof hit.producer === "string")).toBe(true)
  })

  it("narrows to one agent when asked, which is the only thing the label was for", async () => {
    const only = await hitsOf({ producer: "terra" }, asTerra)

    expect(only.map((hit) => hit.title)).toEqual(['read_file path="src/expert.ts"'])
    // Control: the unfiltered list above really is longer, so the filter did the work
    // rather than the fixture happening to hold one row.
    expect((await hitsOf({}, asTerra)).length).toBeGreaterThan(only.length)
  })
})

describe("the conversation scope, when the writer is not the conversation", () => {
  /**
   * An expert's checkpoint thread is `t#terra` while the conclusions the lead stored -
   * the ones it named in the delegation - live under `t`. Read through the thread alone
   * the expert is searching its own empty patch of ground, which is the failure
   * `conversationId` exists to prevent.
   *
   * Each case comes as a pair, and the pair is the point: the second half is a control
   * that the fixture really is invisible on the thread. Without it, a tool that ignored
   * `conversationId` and queried the thread would still answer "one hit" for any id the
   * store happened to return, and the assertion would be about nothing. This is the
   * shape of the test the previous commit's mutation survived.
   */
  const expert = (conversationId?: string): ToolContext => ({
    cwd: tmpRoot,
    threadId: "t#terra",
    ...(conversationId === undefined ? {} : { conversationId }),
    agentId: "terra",
    policy: defaultPolicy([tmpRoot], tmpRoot),
  })

  it("finds the lead's entry by text when told which conversation it belongs to", async () => {
    const outcome = await call("search_conclusions", { query: "session cookie" }, expert("t"))

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    const payload = JSON.parse(JSON.stringify(outcome.data)) as { hits: Array<{ title: string }>; totalStored: number }

    expect(payload.hits).toHaveLength(1)
    expect(payload.hits[0]?.title).toContain("src/auth.ts")
    // Counted on the same scope: a search that found the hit while `totalStored`
    // reported the agent's empty thread would be a number nobody can act on.
    expect(payload.totalStored).toBe(1)
  })

  it("finds nothing on the agent's own thread, which is what makes the above an assertion", async () => {
    const outcome = await call("search_conclusions", { query: "session cookie" }, expert())

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(JSON.stringify(outcome.data)).toContain('"hits":[]')
  })

  it("opens a handle the conversation holds, not one its thread holds", async () => {
    const opened = await call("read_conclusion", { id: ownId() }, expert("t"))

    expect(opened.status).toBe("ok")
    if (opened.status !== "ok") return
    expect(opened.data).toMatchObject({ body: "the full file contents" })

    // Same id, same agent, no conversation named: the control, so the line above
    // cannot pass by falling back to whatever the thread happens to hold.
    const blind = await call("read_conclusion", { id: ownId() }, expert())
    expect(blind.status).toBe("ok")
    if (blind.status !== "ok") return
    expect(blind.data).toMatchObject({ error: expect.stringContaining("in this thread") })
  })
})

describe("search_conclusions", () => {
  it("returns summaries and ids, never bodies", async () => {
    const outcome = await call("search_conclusions", { query: "session cookie" })

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    const payload = JSON.parse(JSON.stringify(outcome.data)) as {
      hits: Array<{ id: string; title: string; summary: string }>
      totalStored: number
    }

    expect(payload.hits).toHaveLength(1)
    expect(payload.hits[0]?.title).toContain("src/auth.ts")
    expect(payload.hits[0]?.id).toBeTruthy()
    expect(payload.totalStored).toBe(1)
    expect(JSON.stringify(payload.hits)).not.toContain("the full file contents")
  })

  it("only ever sees the calling thread's index", async () => {
    const outcome = await call("search_conclusions", {})

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(JSON.stringify(outcome.data)).not.toContain("NOT YOURS")
    expect(JSON.stringify(outcome.data)).not.toContain("elsewhere")
  })

  it("is registered by defaultToolRegistry only when a store exists", async () => {
    const { defaultToolRegistry } = await import("./index")
    const without = defaultToolRegistry().list().map((tool) => tool.name)
    const withStore = defaultToolRegistry({ store }).list().map((tool) => tool.name)

    expect(without).not.toContain("read_conclusion")
    expect(without).not.toContain("search_conclusions")
    expect(withStore).toContain("read_conclusion")
    expect(withStore).toContain("search_conclusions")
  })
})


describe("bounded recovery and coverage", () => {
  it("pages file contents without granting whole-file write permission", async () => {
    const threadId = "t-paged-file"
    const file = path.join(tmpRoot, "paged.ts")
    const original = "one\ntwo\nthree\nfour"
    fs.writeFileSync(file, original)
    const id = store.upsert({ threadId, producer: "lead", kind: "tool-result", title: file, summary: "four lines",
      tool: "read_file", body: JSON.stringify({ path: file, content: original, fromLine: 1, toLine: 4, truncated: false }),
      resourceKey: "file:" + file + ":all", subject: fileSubject(file), contentHash: "file-hash", tokensBody: 20 }).id
    const coverage = new CoverageLedger()
    const viewer = { ...ctx, threadId, coverage }
    const args = { id, offset: 1, limit: 2 }
    const outcome = await call("read_conclusion", args, viewer)
    if (outcome.status !== "ok") throw new Error("read failed")
    const data = outcome.data as { body: string; partial: boolean; nextCursor: number }
    expect(data.partial).toBe(true)
    expect(JSON.parse(data.body)).toMatchObject({ content: "two\nthree\n", fromLine: 2, toLine: 3, truncated: true })
    const messages = (body: unknown, input: Record<string, unknown>) => [
      new AIMessage({ content: "", tool_calls: [{ id: "slice", name: "read_conclusion", args: input, type: "tool_call" }] }),
      new ToolMessage({ content: JSON.stringify(body), tool_call_id: "slice" }),
    ]
    applyContextView({ store, cwd: tmpRoot, coverage }, messages(data, args), { conversationId: threadId, runId: "slice", verbatim: true })
    expect(coverage.peek({ conversationId: threadId }, fileSubject(file))).toMatchObject({ whole: false, windows: ["2-3"] })
    const writes = new ToolRegistry([writeFileTool])
    const refused = await invokeTool(writes, { callId: "write", name: "write_file", args: { path: file, content: "lost" } }, viewer)
    expect(refused.status).toBe("error")
    expect(fs.readFileSync(file, "utf8")).toBe(original)

    const full = await call("read_conclusion", { id }, viewer)
    if (full.status !== "ok") throw new Error("full read failed")
    applyContextView({ store, cwd: tmpRoot, coverage }, messages(full.data, { id }), { conversationId: threadId, runId: "full", verbatim: true })
    expect(coverage.peek({ conversationId: threadId }, fileSubject(file))).toMatchObject({ whole: true, seenHash: contentHash(original) })
    const accepted = await invokeTool(writes, { callId: "write-full", name: "write_file", args: { path: file, content: "complete" } }, viewer)
    expect(accepted.status).toBe("ok")
  })

  it("bounds long single lines and uses cursors without losing Unicode", async () => {
    const threadId = "t-cursor"
    const text = "开始" + "😀abcdef".repeat(2300) + "结束"
    const id = store.upsert({ threadId, producer: "lead", kind: "tool-result", title: "huge", summary: "huge", body: text, tokensBody: 5000 }).id
    const viewer = { ...ctx, threadId }
    let cursor = 0
    let recovered = ""
    do {
      const result = await call("read_conclusion", { id, cursor, maxChars: 101 }, viewer)
      if (result.status !== "ok") throw new Error("read failed")
      const data = result.data as { body: string; nextCursor?: number }
      expect(data.body.length).toBeLessThanOrEqual(102)
      expect(data.body).not.toMatch(/[\uD800-\uDBFF]$/)
      recovered += data.body
      cursor = data.nextCursor ?? 0
    } while (cursor !== 0)
    expect(recovered).toBe(text)
    const result = await call("read_conclusion", { id }, viewer)
    if (result.status !== "ok") throw new Error("read failed")
    expect((result.data as { body: string; partial: boolean }).body.length).toBeLessThanOrEqual(12001)
    expect((result.data as { partial: boolean }).partial).toBe(true)
    expect((await call("read_conclusion", { id, cursor: 0, offset: 1 }, viewer)).status).toBe("error")
  })

  it("ranks keyword and path matches before recency, even with a small limit", async () => {
    const threadId = "t-ranked-search"
    const put = (title: string, summary: string, subject: string) => store.upsert({ threadId, producer: "lead", kind: "tool-result",
      title, summary, subject, body: "private body", tokensBody: 3 }).id
    const relevant = put("read_file src/auth.ts", "cookie validation", "file:/src/auth.ts")
    for (let i = 0; i < 12; i += 1) put("noise " + i, "cookie", "file:/unrelated/" + i)
    const result = await call("search_conclusions", { query: "auth cookie", limit: 1 }, { ...ctx, threadId })
    if (result.status !== "ok") throw new Error("search failed")
    const hits = (result.data as { hits: Array<{ id: string }> }).hits
    expect(hits.map((hit) => hit.id)).toEqual([relevant])
    expect(JSON.stringify(result.data)).not.toContain("private body")
    expect(store.search({ threadId, query: "%" })).toHaveLength(0)
    expect(store.search({ threadId, query: "auth cookie", producer: "terra" })).toHaveLength(0)
  })
})
