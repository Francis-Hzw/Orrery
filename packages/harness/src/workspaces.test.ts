import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { emptyCheckpoint, interrupt } from "@langchain/langgraph"
import { AIMessage, type BaseMessage } from "@langchain/core/messages"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import type { ChatResult } from "@langchain/core/outputs"
import { Workspaces } from "./workspaces"
import { NodeSqliteSaver } from "./persistence/checkpointer"
import { defaultPolicy } from "./permissions/defaults"
import { adaptTools } from "./tools/adapter"
import { readFileTool, writeFileTool } from "./tools/fs"
import { ToolRegistry, invokeTool } from "./tools/registry"
import { createLeadRuntime } from "./graph/lead"
import type { LeadRuntime } from "./graph/lead"
import { scopeIdentity } from "./graph/bootstrap"
import { tryCreateHarness } from "./graph/bootstrap"
import * as models from "./models/registry"

class WorkspaceModel extends BaseChatModel {
  constructor() { super({}) }
  _llmType() { return "workspace-fixture" }
  bindTools() { return this }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const results = messages.filter(message => message.getType() === "tool")
    const message = results.length === 0
      ? new AIMessage({ content: "", tool_calls: [{ id: "write", name: "write_file", args: { path: "../approved.txt", content: "approved" } }] })
      : results.length === 1
        ? new AIMessage({ content: "", tool_calls: [{ id: "read", name: "read_file", args: { path: "marker.txt" } }] })
        : new AIMessage({ content: String(results.at(-1)!.content) })
    return { generations: [{ text: String(message.content), message }] }
  }
}

const fixtures: string[] = []
const savers: NodeSqliteSaver[] = []
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orrery-workspaces-")))
  fixtures.push(root)
  const a = join(root, "项目 A"), b = join(root, "项目 B")
  mkdirSync(a); mkdirSync(b)
  writeFileSync(join(a, "marker.txt"), "A"); writeFileSync(join(b, "marker.txt"), "B")
  return { root, a, b }
}
async function collect(run: LeadRuntime, threadId: string) {
  const events = []
  for await (const event of run({ threadId, prompt: "read" })) events.push(event)
  return events
}
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  for (const saver of savers.splice(0)) saver.close()
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("live workspace selection", () => {
  it("refuses to execute in a removed directory and leaves another workspace usable", async () => {
    const { a, b } = fixture()
    const workspaces = new Workspaces([a])
    workspaces.forThread("A")
    rmSync(a, { recursive: true })
    expect(() => workspaces.forThread("A")).toThrow("工作区文件夹已失效")
    expect(existsSync(a)).toBe(false)
    workspaces.select(b)
    expect(workspaces.forThread("B").cwd).toBe(b)
    expect(() => workspaces.forThread("A")).toThrow("工作区文件夹已失效")
  })
  it("keeps in-flight and resumed conversations on their roots and scopes actual file permissions", async () => {
    const { root, a, b } = fixture()
    const workspaces = new Workspaces([a])
    const registry = new ToolRegistry([readFileTool, writeFileTool])
    const run = workspaces.runtime(scope => async function* () {
      const ctx = { cwd: scope.cwd, policy: defaultPolicy(scope.workspaceRoots, root) }
      const read = async () => invokeTool(registry, { callId: crypto.randomUUID(), name: "read_file", args: { path: "marker.txt" } }, ctx)
      yield { kind: "text", delta: JSON.stringify(await read()) }
      const other = scope.cwd === a ? b : a
      const write = await invokeTool(registry, { callId: "write", name: "write_file", args: { path: join(other, "new.txt"), content: "never" } }, ctx)
      expect(write.status).toBe("needs-approval")
      yield { kind: "text", delta: JSON.stringify(await read()) }
    })
    const pending = run({ threadId: "A", prompt: "read" })[Symbol.asyncIterator]()
    expect((await pending.next()).value).toMatchObject({ delta: expect.stringContaining('"content":"A"') })
    expect(workspaces.select(b)).toBe(b)
    expect((await collect(run, "B"))[0]).toMatchObject({ delta: expect.stringContaining('"content":"B"') })
    expect((await pending.next()).value).toMatchObject({ delta: expect.stringContaining('"content":"A"') })
    await pending.return?.()
    expect((await collect(run, "A"))[0]).toMatchObject({ delta: expect.stringContaining('"content":"A"') })
    workspaces.select(a)
    expect(workspaces.forThread("B").cwd).toBe(b)
    expect(process.cwd()).not.toBe(b)
  })

  it("persists bindings before the first checkpoint and restores them after restart, including experts", async () => {
    const { root, a, b } = fixture()
    const file = join(root, "checkpoints.sqlite")
    let saver = NodeSqliteSaver.fromFilePath(file, a)
    const workspaces = new Workspaces([a], saver)
    workspaces.select(b)
    expect(workspaces.forThread("B").cwd).toBe(b)
    expect(saver.workspaceFor("B")).toBe(b)
    await saver.put({ configurable: { thread_id: "B" } }, emptyCheckpoint(), { source: "input", step: 0, parents: {} }, {})
    await saver.put({ configurable: { thread_id: "B#terra", orrery_conversation: "B" } }, emptyCheckpoint(), { source: "input", step: 0, parents: {} }, {})
    saver.close()
    saver = NodeSqliteSaver.fromFilePath(file, a); savers.push(saver)
    const restored = new Workspaces([a], saver)
    expect(restored.current).toBe(a)
    expect(restored.forThread("B")).toEqual({ cwd: b, workspaceRoots: [b] })
    expect(saver.recordWorkspace("B", a)).toBe(b)
    expect(saver.workspaceFor("B#terra")).toBe(b)
    expect((await saver.listThreads()).find(thread => thread.threadId === "B")?.workspace).toBe(b)
    await saver.deleteThread("B"); restored.forget("B")
    expect(restored.forThread("B").cwd).toBe(a)
  })

  it("rejects invalid selections without changing the active root", () => {
    const { a, root } = fixture()
    const workspaces = new Workspaces([a])
    for (const value of [null, {}, "", "relative", join(root, "missing"), join(a, "marker.txt")]) expect(() => workspaces.select(value)).toThrow()
    expect(workspaces.current).toBe(a)
  })

  it("does not infer a project for legacy checkpoints that have no workspace record", async () => {
    const { root, a, b } = fixture()
    const saver = NodeSqliteSaver.fromFilePath(join(root, "legacy.sqlite")); savers.push(saver)
    await saver.put({ configurable: { thread_id: "legacy" } }, emptyCheckpoint(), { source: "input", step: 0, parents: {} }, {})
    const workspaces = new Workspaces([a], saver)
    workspaces.select(b)
    expect(() => workspaces.forThread("legacy")).toThrow("没有工作区记录")
    expect(saver.workspaceFor("legacy")).toBeUndefined()
  })

  it("wires live selection through the actual harness tools, context and persisted history", async () => {
    const { root, a, b } = fixture()
    class ReadModel extends BaseChatModel {
      constructor() { super({}) }
      _llmType() { return "workspace-read-fixture" }
      bindTools() { return this }
      async _generate(messages: BaseMessage[]): Promise<ChatResult> {
        const last = messages.at(-1)!
        const message = last.getType() === "human"
          ? new AIMessage({ content: "", tool_calls: [{ id: crypto.randomUUID(), name: "read_file", args: { path: "marker.txt" } }] })
          : new AIMessage({ content: String(last.content) })
        return { generations: [{ text: String(message.content), message }] }
      }
    }
    vi.stubEnv("ORRERY_PROVIDER", "deepseek"); vi.stubEnv("DEEPSEEK_API_KEY", "fixture-unused-key"); vi.stubEnv("ORRERY_DISTILL", "0")
    const factory = vi.spyOn(models, "createChatModel").mockReturnValue(new ReadModel())
    const service = tryCreateHarness({ host: "127.0.0.1", port: 0, token: "fixture", tokenEphemeral: false, allowedOrigins: [], dataDir: join(root, "data"), workspaceRoots: [a], supervised: true })
    try {
      expect(service.lead, service.leadUnavailable ?? "").not.toBeNull()
      await collect(service.lead!, "A")
      service.workspaces.select(b)
      await collect(service.lead!, "B")
      await collect(service.lead!, "A")
      for (const [thread, content, path] of [["A", "A", a], ["B", "B", b]]) {
        const log = await service.messageLog(thread!)
        const reads = log.filter(message => message.kind === "tool" && message.name === "read_file")
        expect(reads.length).toBeGreaterThan(0)
        for (const read of reads) expect(JSON.parse(read.text)).toMatchObject({ content, path: join(path!, "marker.txt") })
      }
      expect(factory).toHaveBeenCalledTimes(1)
      expect((await service.listThreads()).map(thread => [thread.threadId, thread.workspace])).toEqual([["A", a], ["B", b]])
    } finally { await service.dispose?.() }
  })

  it("resumes a real graph approval in its original workspace after selecting another root", async () => {
    const { root, a, b } = fixture()
    const saver = NodeSqliteSaver.fromFilePath(join(root, "approval.sqlite"), a); savers.push(saver)
    const workspaces = new Workspaces([a], saver)
    const registry = new ToolRegistry([readFileTool, writeFileTool])
    const run = workspaces.runtime(scope => createLeadRuntime({
      model: new WorkspaceModel(), checkpointer: saver,
      tools: adaptTools(registry, call => ({
        cwd: scope.cwd, policy: defaultPolicy(scope.workspaceRoots, root), ...scopeIdentity(call),
        requestApproval: request => interrupt({ reason: "tool-approval", message: request.summary, metadata: request }),
      })),
    }))
    const events = await collect(run, "approval-A")
    const paused = events.find(event => event.kind === "interrupt")
    expect(paused?.kind).toBe("interrupt")
    expect(existsSync(join(root, "approved.txt"))).toBe(false)
    workspaces.select(b)
    if (paused?.kind !== "interrupt") throw new Error("approval missing")
    for await (const _event of run({ threadId: "approval-A", prompt: "", resume: { [paused.interrupt.id]: { outcome: "allow" } } })) { /* consume */ }
    const log = await saver.readMessageLog("approval-A")
    expect(existsSync(join(root, "approved.txt")), JSON.stringify(log)).toBe(true)
    expect(readFileSync(join(root, "approved.txt"), "utf8")).toBe("approved")
    expect(JSON.parse(log.find(message => message.kind === "tool" && message.name === "read_file")!.text).content).toBe("A")
    expect(workspaces.current).toBe(b)
  })
})
