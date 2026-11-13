import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultPolicy } from "../permissions/defaults"
import { ContextStore } from "../context/store"
import { createReadConclusionTool } from "./context"
import { invokeTool, ToolRegistry, type ToolContext } from "./registry"

let tmpRoot: string
let store: ContextStore
let registry: ToolRegistry
let ctx: ToolContext

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-conclusion-tool-")))
  store = ContextStore.fromFilePath(path.join(tmpRoot, "context.sqlite"))
  registry = new ToolRegistry([createReadConclusionTool(store)])
  ctx = { cwd: tmpRoot, policy: defaultPolicy([tmpRoot], tmpRoot) }
})

afterAll(() => {
  store.close()
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

async function read(id: string) {
  return invokeTool(registry, { callId: "c1", name: "read_conclusion", args: { id } }, ctx)
}

describe("read_conclusion", () => {
  it("returns the stored body, and who produced it", async () => {
    const { id } = store.upsert({
      threadId: "t",
      kind: "tool-result",
      title: "read_file src/a.ts",
      summary: "s",
      body: "the full file contents",
      tool: "read_file",
      argsJson: '{"path":"src/a.ts"}',
      resourceKey: "file:/a.ts:0-all",
      subject: "file:/a.ts",
      contentHash: "h",
      tokensBody: 6,
    })

    const outcome = await read(id)

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({
      id,
      producedBy: "read_file",
      body: "the full file contents",
      args: { path: "src/a.ts" },
    })
  })

  it("answers an unknown handle with a hint rather than an exception", async () => {
    const outcome = await read("does-not-exist")

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ error: expect.stringContaining("does-not-exist") })
  })

  it("rejects an empty id before running", async () => {
    const outcome = await invokeTool(
      registry,
      { callId: "c1", name: "read_conclusion", args: { id: "" } },
      ctx,
    )

    expect(outcome.status).toBe("error")
  })

  it("is registered by defaultToolRegistry only when a store exists", async () => {
    const { defaultToolRegistry } = await import("./index")

    expect(defaultToolRegistry().list().map((tool) => tool.name)).not.toContain("read_conclusion")
    expect(defaultToolRegistry(store).list().map((tool) => tool.name)).toContain("read_conclusion")
  })
})
