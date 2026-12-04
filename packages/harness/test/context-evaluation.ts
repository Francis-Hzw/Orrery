import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { ContextStore } from "../src/context/store"
import { applyContextView } from "../src/context/view"
import { estimateMessagesTokens, estimateTokens } from "../src/context/tokens"
import { readStoredSlice } from "../src/context/retrieval"

const elapsed = (start: number) => Math.round((performance.now() - start) * 1000) / 1000
const percentile = (values: number[], fraction: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * fraction))] ?? 0

/** Synthetic source corpus only: task checks are deterministic evidence recovery, not real model accuracy. */
export function evaluateContext() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "orrery-context-evaluation-"))
  const store = ContextStore.fromFilePath(path.join(directory, "context.sqlite"))
  try {
    const rows = ["中文长会话", "mixed-code"].map((scenario) => {
      const threadId = scenario
      const messages: BaseMessage[] = [new HumanMessage("约束：保留用户原文；不要覆盖未完整读取的文件。")]
      const timings: number[] = []
      let rawInput = 0, managedInput = 0, accepted = 0
      let final: BaseMessage[] = []
      for (let turn = 0; turn < 32; turn += 1) {
        const fact = "fact_" + (turn % 8) + "=verified_" + (turn % 8)
        const padding = scenario === "中文长会话" ? "这是本地合成的代码说明。" : "const localValue = true; // source only\n"
        const content = padding.repeat(90) + "\n" + fact + "\n" + padding.repeat(90)
        const body = JSON.stringify({ content, fromLine: 1, toLine: content.split("\n").length, truncated: false })
        messages.push(new HumanMessage("检查步骤 " + turn),
          new AIMessage({ content: "读取证据", tool_calls: [{ id: "call-" + turn, name: "read_file", args: { path: "fixture-" + (turn % 8) + ".ts" }, type: "tool_call" }] }),
          new ToolMessage({ content: body, name: "read_file", tool_call_id: "call-" + turn }))
        const start = performance.now()
        final = applyContextView({ store, cwd: directory, contextWindowTokens: 16384, responseReserveTokens: 2048 }, messages,
          { conversationId: threadId, runId: "run-" + turn })
        timings.push(elapsed(start))
        rawInput += estimateMessagesTokens(messages)
        managedInput += estimateMessagesTokens(final)
        accepted += 1
        messages.push(new AIMessage("完成步骤 " + turn))
      }
      let recovered = 0
      for (let fact = 0; fact < 8; fact += 1) {
        const expected = "fact_" + fact + "=verified_" + fact
        if (final.some((message) => String(message.content).includes(expected))) { recovered += 1; continue }
        const hit = store.search({ threadId, tool: "read_file", path: "fixture-" + fact, limit: 1 })[0]
        if (!hit) continue
        const result = readStoredSlice(store.get(threadId, hit.id)!, { maxChars: 24000 })
        // Count the same recovery event that a subsequent model view would observe.
        store.record({ threadId, runId: "evaluation", kind: "dereference", dedupeKey: hit.id })
        if (result.body.includes(expected)) recovered += 1
      }
      const stats = store.stats(threadId)
      return { scenario, requests: accepted, recoveredChecks: recovered, totalChecks: 8,
        userConstraintPreserved: final.some((message) => message instanceof HumanMessage && String(message.content).startsWith("约束：")),
        baselineEstimatedInput: rawInput, managedEstimatedInput: managedInput,
        repeatedObservations: stats.duplicateObservations, recoveries: stats.dereferences,
        viewP50Ms: percentile(timings, .5), viewP95Ms: percentile(timings, .95) }
    })
    const messages = Array.from({ length: 40 }, (_, index) => new HumanMessage("代码与说明 ".repeat(1000) + index))
    const uncached = () => messages.reduce((sum, message) => sum + 8 + estimateTokens(String(message.content)), 0)
    estimateMessagesTokens(messages) // Warm immutable-message cache.
    const baselineStart = performance.now()
    let before = 0
    for (let i = 0; i < 12; i += 1) before = uncached()
    const baselineMs = elapsed(baselineStart)
    const cachedStart = performance.now()
    let after = 0
    for (let i = 0; i < 12; i += 1) after = estimateMessagesTokens(messages)
    const cachedMs = elapsed(cachedStart)

    const text = Array.from({ length: 20000 }, (_, i) => "line-" + i + " context benchmark").join("\n")
    const id = store.upsert({ threadId: "performance", producer: "lead", kind: "tool-result", title: "fixture", summary: "fixture", body: text, tool: "shell", tokensBody: estimateTokens(text) }).id
    const record = store.get("performance", id)!
    const referenceStart = performance.now()
    const reference: string[] = []
    for (let i = 0; i < 80; i += 1) reference.push(text.split("\n").slice(i * 200, i * 200 + 200).join("\n"))
    const splitMs = elapsed(referenceStart)
    const indexedStart = performance.now()
    const slices: string[] = []
    for (let i = 0; i < 80; i += 1) slices.push(readStoredSlice(record, { offset: i * 200, limit: 200, maxChars: 24000 }).body.replace(/\n$/, ""))
    const indexedMs = elapsed(indexedStart)
    return { kind: "synthetic-offline; no model calls, no provider usage; timings are informational", rows,
      performance: { tokenEstimate: { baselineMs, cachedMs, identical: before === after },
        paging: { splitMs, indexedMs, identical: JSON.stringify(reference) === JSON.stringify(slices) } } }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
}
