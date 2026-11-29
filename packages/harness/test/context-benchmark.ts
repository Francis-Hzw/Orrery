import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import { fileSubject } from "../src/context/coverage"
import { renderForModel, textContent } from "../src/context/offload"
import type { OffloadOptions } from "../src/context/offload"
import { ContextStore } from "../src/context/store"
import { estimateTokens } from "../src/context/tokens"

// Explicit source-only allowlist: never scan user sessions, .env or provider settings.
const FILES = [
  "packages/shared/src/errors.ts",
  "packages/shared/src/moa.ts",
  "packages/harness/src/permissions/argv.ts",
  "packages/harness/src/permissions/defaults.ts",
  "packages/shared/src/permissions.ts",
  "packages/shared/src/providers.ts",
  "packages/harness/src/permissions/paths.ts",
  "packages/harness/src/context/coverage.ts",
  "packages/shared/src/review.ts",
  "packages/harness/src/tools/fs.ts",
  "packages/harness/src/context/offload.ts",
  "packages/harness/src/team/runtime.ts",
]

function turn(index: number, name: string, args: Record<string, unknown>, body: string): BaseMessage[] {
  const id = `call-${index}`
  return [
    new AIMessage({ content: "", tool_calls: [{ id, name, args, type: "tool_call" }] }),
    new ToolMessage({ content: body, name, tool_call_id: id }),
  ]
}

// Payload estimate only; no provider framing, hidden reasoning, real system prompt or usage.
export function payloadTokens(messages: BaseMessage[]): number {
  return messages.reduce((total, message) => total + estimateTokens(textContent(message.content)) +
    (message instanceof AIMessage && message.tool_calls?.length
      ? estimateTokens(JSON.stringify(message.tool_calls)) : 0), 0)
}

export function measureContext(
  repoRoot: string,
  filter: { scenarios?: readonly string[]; policies?: readonly string[] } = {},
) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-context-bench-")))
  const store = ContextStore.fromFilePath(path.join(cwd, "context.sqlite"))
  try {
    const corpus = FILES.map((file, index) => {
      const content = fs.readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/g, "\n")
      const lines = content.split("\n").length
      return { file, path: `src/f${index}.ts`, body: JSON.stringify({
        content, fromLine: 1, toLine: lines, totalLines: lines, truncated: false,
      }) }
    })
    const read = (index: number, call: number) => {
      const file = corpus[index]!
      return turn(call, "read_file", { path: file.path }, file.body)
    }
    const sequence = (indices: number[]) => indices.map((index, call) => read(index, call))
    const scenarios = [
      { name: "short", turns: sequence([2, 3, 2]), whole: [2, 3] },
      { name: "medium-repeats", turns: sequence([1, 2, 3, 4, 5, 6, 1, 3, 5]), whole: [1, 2, 3, 4, 5, 6] },
      { name: "unique-files", turns: sequence(corpus.map((_, i) => i)), whole: corpus.map((_, i) => i) },
      { name: "long-repeats", turns: sequence([...corpus.keys(), ...corpus.keys(), ...corpus.keys()]), whole: corpus.map((_, i) => i) },
      { name: "large-shell", turns: Array.from({ length: 6 }, (_, i) =>
        turn(i, "shell", { command: `build-${i}` }, JSON.stringify({ stdout: `build ${i}\n` + "diagnostic line\n".repeat(1200), exitCode: 0 }))), whole: [] },
      { name: "whole-then-window", turns: [read(9, 0), turn(1, "read_file",
        { path: corpus[9]!.path, offset: 0, limit: 10 }, JSON.stringify({
          content: "partial\n".repeat(10), fromLine: 1, toLine: 10, truncated: true,
        })), ...sequence([2, 3, 4, 5])], whole: [2, 3, 4, 5] },
    ]
    const policies: Array<{ name: string; options: Partial<OffloadOptions> }> = [
      { name: "old-1500-3", options: { thresholdTokens: 1500, liveWindow: 3 } },
      { name: "candidate-512-3", options: { thresholdTokens: 512, liveWindow: 3 } },
      { name: "candidate-512-1", options: { thresholdTokens: 512, liveWindow: 1 } },
      { name: "aggressive-150-0", options: { thresholdTokens: 150, liveWindow: 0 } },
      { name: "unprotected-512-3", options: { thresholdTokens: 512, liveWindow: 3, protectNewestPerSubject: false } },
      { name: "expert-verbatim", options: { verbatim: true } },
      { name: "production-default", options: {} },
    ]
    const rows = scenarios
      .filter((scenario) => filter.scenarios === undefined || filter.scenarios.includes(scenario.name))
      .flatMap((scenario) => policies
        .filter((policy) => filter.policies === undefined || filter.policies.includes(policy.name))
        .map((policy) => {
      const threadId = `${scenario.name}/${policy.name}`
      const messages: BaseMessage[] = [new HumanMessage("核对这些文件并报告结论；仅在需要原文时取回。")]
      let rawTotal = 0
      let viewTotal = 0
      const curve = scenario.turns.map((step, index) => {
        messages.push(...step)
        const before = JSON.stringify(messages)
        const report = renderForModel(messages, store, { cwd, threadId, runId: "bench", ...policy.options })
        assert.equal(JSON.stringify(messages), before, "render must not rewrite checkpoint messages")
        const raw = payloadTokens(messages)
        const view = payloadTokens(report.messages)
        rawTotal += raw
        viewTotal += view
        return { results: index + 1, raw, view, replaced: report.replaced, whole: [...report.coverage.values()].filter((c) => c.whole).length }
      })
      const last = renderForModel(messages, store, { cwd, threadId, runId: "bench", ...policy.options })
      if (policy.options.protectNewestPerSubject !== false) {
        for (const index of scenario.whole) {
          assert.equal(last.coverage.get(fileSubject(path.join(cwd, corpus[index]!.path)))?.whole, true)
        }
      }
      assert.equal(last.blindWrites, 0)
      const stats = store.stats(threadId)
      return { scenario: scenario.name, policy: policy.name, rawTotal, viewTotal,
        savedTotal: rawTotal - viewTotal,
        savedPercent: rawTotal === 0 ? 0 : Math.round((rawTotal - viewTotal) / rawTotal * 10_000) / 100,
        final: curve.at(-1)!,
        stored: stats.stored, duplicates: last.duplicates,
        // These are candidates, NOT actual distiller calls or billed tokens.
        distillCandidates: new Set(last.distillPending).size, curve }
        }))
    return { units: "estimated message payload tokens; no model calls, no provider usage",
      corpus: corpus.map((c) => ({ file: c.file, tokens: estimateTokens(c.body) })), rows }
  } finally {
    store.close()
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
