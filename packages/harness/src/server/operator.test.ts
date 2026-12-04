import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { emptyCheckpoint } from "@langchain/langgraph"
import { HumanMessage, AIMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"
import { createApp } from "./app"
import { ChangeJournal } from "../tasks/changes"
import { TaskBudgets } from "../tasks/budget"
import { NodeSqliteSaver } from "../persistence/checkpointer"
import { defaultPolicy } from "../permissions/defaults"

describe("operator routes", () => {
  let dir: string; let app: ReturnType<typeof createApp>
  const headers = { authorization: "Bearer fixture-token", "content-type": "application/json" }
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "orrery-operator-"))
    const saver = NodeSqliteSaver.fromFilePath(path.join(dir, "checkpoints.sqlite"), dir)
    const checkpoint = { ...emptyCheckpoint(), id: "fixture-1", channel_values: { messages: [new SystemMessage("private-system"), new HumanMessage("User text"), new AIMessage("Assistant text"), new ToolMessage({ content: "private-tool", tool_call_id: "x" })] } }
    await saver.put({ configurable: { thread_id: "t", checkpoint_ns: "" } }, checkpoint, { step: 1, source: "loop", parents: {} }, {})
    saver.close()
    const journal = new ChangeJournal(path.join(dir, "changes.sqlite"))
    const file = path.join(dir, "fixture.txt"); await writeFile(file, "old")
    await journal.write({ cwd: dir, policy: defaultPolicy([dir]), threadId: "t" }, file, "old", "new", () => writeFile(file, "new")); journal.close()
    const budgets = new TaskBudgets(path.join(dir, "tasks.sqlite")); const task = budgets.start("t", false, new AbortController()); task.searchCall(); budgets.finish(task.id, "stopped"); budgets.close()
    app = createApp({ host: "127.0.0.1", port: 0, token: "fixture-token", tokenEphemeral: false, allowedOrigins: [], dataDir: dir, workspaceRoots: [dir], supervised: false })
  })
  afterEach(async () => { await app.dispose(); await rm(dir, { recursive: true, force: true }) })
  it("authenticates new endpoints and exposes no configuration values", async () => {
    for (const url of ["/api/runtime-config", "/api/threads/t/tasks", "/api/threads/t/changes", "/api/threads/t/export"]) expect((await app.request(url)).status).toBe(401)
    const res = await app.request("/api/runtime-config", { headers }); expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ limits: { calls: expect.any(Number), tokens: expect.any(Number), output: expect.any(Number) }, proxyConfigured: expect.any(Boolean) })
    expect((await app.request("/api/diagnostics/unknown", { method: "POST", headers })).status).toBe(400)
  })
  it("exports visible turns and omits tools and system messages", async () => {
    const res = await app.request("/api/threads/t/export", { headers }); expect(res.status).toBe(200)
    const body = await res.json() as { markdown: string }
    expect(body.markdown).toContain("## 用户\n\nUser text"); expect(body.markdown).toContain("Assistant text"); expect(body.markdown).not.toMatch(/private-tool|private-system/)
    expect((await app.request("/api/threads/absent/export", { headers })).status).toBe(404)
  })
  it("stops mutation and new runs during maintenance and can leave maintenance", async () => {
    expect((await app.request("/api/maintenance", { method: "POST", headers, body: '{"enabled":true}' })).status).toBe(200)
    expect((await app.request("/api/threads/t", { method: "DELETE", headers })).status).toBe(409)
    expect((await app.request("/api/diagnostics/model", { method: "POST", headers })).status).toBe(409)
    expect((await app.request("/copilotkit/agent/lead/run", { method: "POST", headers, body: "{}" })).status).toBe(409)
    expect((await app.request("/api/maintenance", { method: "POST", headers, body: '{"enabled":false}' })).status).toBe(200)
    expect((await app.request("/api/threads/t/tasks", { headers })).status).toBe(200)
  })
  it("safely undoes recorded writes and clears journals when deleting the conversation", async () => {
    const res = await app.request("/api/threads/t/changes", { headers }); const { changes } = await res.json() as { changes: { id: string }[] }
    expect((await app.request("/api/threads/t/changes/" + changes[0]!.id + "/undo", { method: "POST", headers, body: "{}" })).status).toBe(200)
    expect(await readFile(path.join(dir, "fixture.txt"), "utf8")).toBe("old")
    expect((await app.request("/api/threads/t", { method: "DELETE", headers })).status).toBe(200)
    expect(await (await app.request("/api/threads/t/changes", { headers })).json()).toEqual({ changes: [] })
    expect(await (await app.request("/api/threads/t/tasks", { headers })).json()).toEqual({ tasks: [] })
  })
})
