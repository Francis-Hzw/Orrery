import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { emptyCheckpoint } from "@langchain/langgraph"
import { describe, expect, it, vi } from "vitest"
import { createApp } from "./app"
import * as bootstrap from "../graph/bootstrap"
import { NodeSqliteSaver } from "../persistence/checkpointer"
import type { HarnessConfig } from "../config"
import type { RunningTasksResponse } from "@orrery/shared"

describe("cross-workspace running tasks API", () => {
  it("lists live runs across selections and stops only the requested conversation without deleting history", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orrery-running-tasks-")))
    const a = join(root, "A"), b = join(root, "B"), data = join(root, "data")
    mkdirSync(a); mkdirSync(b)
    const saver = NodeSqliteSaver.fromFilePath(join(data, "checkpoints.sqlite"), a)
    for (const [thread, workspace] of [["task-A", a], ["task-B", b]]) {
      saver.recordWorkspace(thread!, workspace)
      await saver.put({ configurable: { thread_id: thread } }, emptyCheckpoint(), { source: "input", step: 0, parents: {} }, {})
    }
    saver.close()
    const config: HarnessConfig = { host: "127.0.0.1", port: 0, token: "fixture-token", tokenEphemeral: false, allowedOrigins: [], dataDir: data, workspaceRoots: [a], supervised: true }
    const service = bootstrap.tryCreateHarness(config)
    const aborted: string[] = []
    const lead = service.workspaces.runtime(() => async function* (request) {
      yield { kind: "text", delta: "working" }
      await new Promise<void>(resolve => {
        if (request.signal?.aborted) { resolve(); return }
        request.signal?.addEventListener("abort", () => { aborted.push(request.threadId); resolve() }, { once: true })
      })
    })
    const mock = vi.spyOn(bootstrap, "tryCreateHarness").mockReturnValue({ ...service, lead, leadUnavailable: null })
    const app = createApp(config)
    const headers = { authorization: "Bearer fixture-token", "content-type": "application/json" }
    const snapshots = async () => await (await app.request("/api/runs", { headers })).json() as RunningTasksResponse
    const stop = (thread: string) => app.request(`/api/threads/${thread}/stop`, { method: "POST", headers })
    const bodies: Promise<string>[] = []
    try {
      expect((await app.request("/api/runs")).status).toBe(401)
      expect((await app.request("/api/threads/task-A/stop", { method: "POST" })).status).toBe(401)
      for (const threadId of ["task-A", "task-B"]) {
        const response = await app.request("/copilotkit/agent/lead/run", { method: "POST", headers, body: JSON.stringify({
          threadId, runId: threadId + "-run", state: {}, messages: [{ id: "m", role: "user", content: "wait" }], tools: [], context: [], forwardedProps: {},
        }) })
        expect(response.status).toBe(200)
        bodies.push(response.text())
      }
      await vi.waitFor(async () => expect((await snapshots()).tasks).toHaveLength(2))
      await app.request("/api/workspace", { method: "POST", headers, body: JSON.stringify({ workspace: b }) })
      expect((await snapshots()).tasks.map(task => [task.threadId, task.workspace])).toEqual([["task-A", a], ["task-B", b]])
      const historyBefore = await (await app.request("/api/threads", { headers })).json()
      expect(await (await stop("task-A")).json()).toEqual({ aborted: 1, unsettled: 0 })
      expect(aborted).toEqual(["task-A"])
      expect((await snapshots()).tasks.map(task => task.threadId)).toEqual(["task-B"])
      expect(await (await app.request("/api/threads", { headers })).json()).toEqual(historyBefore)
      expect(await (await stop("task-A")).json()).toEqual({ aborted: 0, unsettled: 0 })
      expect((await app.request("/api/threads/bad!id/stop", { method: "POST", headers })).status).toBe(400)
    } finally {
      await stop("task-A"); await stop("task-B")
      await Promise.allSettled(bodies)
      await app.dispose(); mock.mockRestore(); rmSync(root, { recursive: true, force: true })
    }
  }, 20_000)
})
