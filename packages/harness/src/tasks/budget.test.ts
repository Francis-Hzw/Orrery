import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { budgetFetch, TaskBudgets, taskLimits } from "./budget"
import { currentTask, taskScope } from "./scope"
import { createAnswerModel } from "../models/registry"
import { z } from "zod"
import { blocksText } from "../models/content"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"

describe("shared task admission", () => {
  let root: string; let db: string; let budgets: TaskBudgets
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "orrery-budget-")); db = path.join(root, "tasks.sqlite"); budgets = new TaskBudgets(db, { calls: 3, tokens: 20000, output: 100 }) })
  afterEach(async () => { budgets.close(); await fs.rm(root, { force: true, recursive: true }) })
  it("shares model and network calls and does not reset on approval/restart", () => {
    const scope = budgets.start("thread", false, new AbortController()); scope.modelCall(10, 10); scope.searchCall(); budgets.finish(scope.id, "waiting-or-complete")
    budgets.close(); budgets = new TaskBudgets(db)
    const resumed = budgets.start("thread", true, new AbortController()); expect(resumed.id).toBe(scope.id); resumed.searchCall()
    expect(() => resumed.modelCall(10, 10)).toThrow("上限"); expect(resumed.signal.aborted).toBe(true)
    expect(budgets.list("thread")[0]).toMatchObject({ calls: 3, models: 1, searches: 2, status: "limited" })
    expect(() => budgets.start("thread", true, new AbortController())).toThrow("额度")
  })
  it("reserves before parallel requests, counts failed attempts, blocks excessive tokens", async () => {
    const fetch = vi.fn(async () => new Response("{}"))
    const call = budgetFetch(fetch)
    const scope = budgets.start("thread", false, new AbortController())
    const results = await taskScope.run(scope, () => Promise.allSettled(Array.from({ length: 8 }, () => call("https://fixture.invalid", { method: "POST", body: JSON.stringify({ messages: ["hello"], max_tokens: 10 }) }))))
    expect(fetch).toHaveBeenCalledTimes(3); expect(results.filter(r => r.status === "rejected")).toHaveLength(5)
    const next = budgets.start("new", false, new AbortController())
    expect(() => next.modelCall(20001, 0)).toThrow("上限")
  })
  it("clamps output and attaches the task cancellation signal", async () => {
    const transport = vi.fn<typeof fetch>(async () => new Response("{}")); const scope = budgets.start("thread", false, new AbortController())
    await taskScope.run(scope, () => budgetFetch(transport)("https://fixture.invalid", { body: JSON.stringify({ max_tokens: 999999 }) }))
    expect(JSON.parse(transport.mock.calls[0]![1]!.body as string).max_tokens).toBe(taskLimits().output)
    expect(transport.mock.calls[0]![1]!.signal).toBeDefined()
    await taskScope.run(scope, () => budgetFetch(transport)("https://fixture.invalid/responses", { body: JSON.stringify({ input: "hello", max_output_tokens: 10 }) }))
    expect(JSON.parse(transport.mock.calls[1]![1]!.body as string)).toEqual({ input: "hello", max_output_tokens: 10 })
  })
  it("propagates scope through generator execution and keeps resume counters", async () => {
    const ids: string[] = []
    const runtime = budgets.wrap(async function* () { const task = currentTask()!; ids.push(task.id); task.searchCall(); yield { kind: "text", delta: "ok" } })
    for await (const _ of runtime({ threadId: "t", prompt: "test" })) { /* drain */ }
    for await (const _ of runtime({ threadId: "t", prompt: "", resume: {} })) { /* drain */ }
    expect(ids[0]).toBe(ids[1]); expect(budgets.list("t")[0]!.calls).toBe(2)
    for await (const _ of runtime({ threadId: "t", prompt: "new task" })) { /* drain */ }
    expect(budgets.list("t")[0]!.id).not.toBe(ids[0])
  })
  it("never contacts network for unknown body or an already cancelled task", async () => {
    const transport = vi.fn(); const controller = new AbortController(); const scope = budgets.start("t", false, controller)
    await expect(taskScope.run(scope, () => budgetFetch(transport)("https://fixture.invalid"))).rejects.toThrow("额度")
    controller.abort(); await expect(taskScope.run(scope, () => budgetFetch(transport)("https://fixture.invalid"))).rejects.toThrow()
    expect(transport).not.toHaveBeenCalled()
  })
  it.each(["openai", "anthropic", "deepseek"] as const)("gates the real %s SDK after bindTools", async protocol => {
    budgets.close(); budgets = new TaskBudgets(db, { calls: 1, tokens: 20000, output: 100 })
    const response = protocol === "anthropic"
      ? { id: "fixture", type: "message", role: "assistant", content: [{ type: "text", text: "OK" }], model: "fixture", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }
      : { id: "fixture", object: "chat.completion", model: "fixture", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
    const transport = vi.fn<typeof fetch>(async (_url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as { stream?: boolean } : {}
      if (!body.stream) return Response.json(response)
      const events = protocol === "anthropic" ? [
        ["message_start", { type: "message_start", message: { id: "fixture", type: "message", role: "assistant", model: "fixture", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }],
      ].map(([name, data]) => "event: " + String(name) + "\ndata: " + JSON.stringify(data) + "\n\n").join("")
        : "data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "\n\ndata: [DONE]\n\n"
      return new Response(events, { headers: { "content-type": "text/event-stream" } })
    })
    vi.stubGlobal("fetch", transport)
    const tokenizer = vi.spyOn(BaseChatModel.prototype, "getNumTokens").mockResolvedValue(1)
    try {
      const model = createAnswerModel({ provider: protocol === "deepseek" ? "deepseek" : "custom", protocol: protocol === "anthropic" ? "anthropic" : "openai", apiKey: "fixture-only", baseURL: "https://fixture.invalid", model: protocol === "deepseek" ? "deepseek-v4-flash" : "fixture", timeoutMs: 1000, maxRetries: 0, maxTokens: 100 })
      const bound = model.bindTools!([{ name: "fixture", description: "fixture tool", schema: z.object({ q: z.string() }) }])
      const scope = budgets.start("sdk", false, new AbortController())
      const answer = await taskScope.run(scope, () => bound.invoke("Reply OK"))
      expect(blocksText(answer.content, "text")).toBe("OK")
      await expect(taskScope.run(scope, () => bound.invoke("Again"))).rejects.toThrow()
      expect(transport).toHaveBeenCalledTimes(1); expect(budgets.list("sdk")[0]!.models).toBe(1)
    } finally { tokenizer.mockRestore(); vi.unstubAllGlobals() }
  })
})
