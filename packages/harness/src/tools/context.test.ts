import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultPolicy } from "../permissions/defaults"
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
