import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { AIMessage, ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import { defaultTeam, writesToDisk } from "@orrery/shared"
import { CoverageLedger, fileSubject } from "../context/coverage"
import { ContextStore } from "../context/store"
import { applyContextView } from "../context/view"
import { defaultPolicy } from "../permissions/defaults"
import { expertRegistry } from "../team/experts"
import { defaultToolRegistry } from "./index"
import { adaptTools, renderOutcome } from "./adapter"
import { invokeTool, type ToolContext, type ToolOutcome } from "./registry"

let root: string
let workspace: string
let home: string
const registry = defaultToolRegistry()
const calls = [
  { name: "list_directory", args: {} },
  { name: "glob", args: { pattern: "**/*.ts" } },
  { name: "search_text", args: { query: "needle" } },
]

interface Result {
  path: string
  entries: Array<{ name: string; type: string }>
  files: string[]
  matches: Array<{ path: string; line: number; column: number; text: string; textStartColumn: number; lineTruncated: boolean }>
  truncated: boolean
  truncationReasons: string[]
  entriesScanned: number
  filesSearched: number
  bytesRead: number
  skipped: Record<string, number>
}

function ctx(): ToolContext {
  const policy = defaultPolicy([workspace], home)
  policy.denyPathPrefixes?.push(path.join(workspace, "src", "blocked"))
  return { cwd: workspace, policy }
}

function call(name: string, args: Record<string, unknown>, context = ctx()) {
  return invokeTool(registry, { name, args, callId: "discover" }, context)
}

function ok(outcome: ToolOutcome): Result {
  expect(outcome.status).toBe("ok")
  if (outcome.status !== "ok") throw new Error(JSON.stringify(outcome))
  return outcome.data as Result
}

function write(base: string, name: string, content: string | Buffer): void {
  const file = path.join(base, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-discovery-")))
  workspace = path.join(root, "project")
  home = path.join(root, "home")
  write(workspace, "README.md", "needle root\n")
  write(workspace, "src/a.ts", "alpha\r\nconst token = 'needle';\r\nNeedle upper\r\nneedle needle\r\n")
  write(workspace, "src/b.tsx", "export const b = 'needle';\n")
  write(workspace, "src/nested/c.ts", "needle deep\n")
  write(workspace, "src/literal.txt", "a.b [needle] (needle)\naxb [needle] (needle)\n")
  write(workspace, "docs/guide.md", "needle docs\n")
  write(workspace, ".gitignore", "ignored-by-git-only/\n")
  write(workspace, "ignored-by-git-only/a.txt", "needle git-only\n")
  write(workspace, ".env", "needle PRIVATE_ROOT\n")
  write(workspace, "src/.env.local", "needle PRIVATE_NESTED\n")
  write(workspace, "keys/server.pem", "needle PRIVATE_KEY\n")
  write(workspace, "src/blocked/private.ts", "needle PRIVATE_PREFIX\n")
  write(home, ".ssh/key", "needle PRIVATE_HOME\n")
  write(workspace, "binary.bin", Buffer.from("needle\0binary"))
  write(workspace, "large.txt", "x".repeat(1024 * 1024 + 1))
  for (const directory of [".git", "node_modules", "dist", "build", "target", ".orrery", ".venv"]) {
    write(workspace, `${directory}/ignored.ts`, "needle SHOULD_NOT_SCAN\n")
  }
  fs.mkdirSync(path.join(workspace, "empty"))
  // Windows junctions need no symlink privilege and cover both escape and cycle cases.
  fs.symlinkSync(path.join(home, ".ssh"), path.join(workspace, "secret-link"), "junction")
  fs.symlinkSync(workspace, path.join(workspace, "loop"), "junction")
})

afterEach(() => vi.restoreAllMocks())
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

describe("discovery through the real registry and permission gate", () => {
  it.each(calls)("$name is available to the lead and grantable as a read-only expert tool", async ({ name, args }) => {
    const subset = expertRegistry(registry, [name])
    const tools: Array<{ invoke: (input: Record<string, unknown>) => Promise<unknown> }> = adaptTools(subset, () => ctx())
    const result = await tools[0]!.invoke(args)
    expect(() => JSON.parse(String(result))).not.toThrow()
    expect(registry.get(name)?.risk.floor).toBe("read")
    expect(writesToDisk({ capabilities: [name as "list_directory" | "glob" | "search_text"] })).toBe(false)
    for (const expert of defaultTeam().experts) expect(expert.capabilities).toContain(name)
  })

  it.each(calls)("$name refuses an explicit secret path", async ({ name, args }) => {
    expect(await call(name, { ...args, path: ".env" })).toMatchObject({ status: "refused", by: "policy" })
    expect(await call(name, { ...args, path: "src/blocked" })).toMatchObject({ status: "refused", by: "policy" })
    expect(await call(name, { ...args, path: "secret-link" })).toMatchObject({ status: "refused", by: "policy" })
  })

  it.each(calls)("$name bounds the number of returned results", async ({ name, args }) => {
    const result = ok(await call(name, { ...args, limit: 1 }))
    expect(result.entries ?? result.files ?? result.matches).toHaveLength(1)
    expect(result).toMatchObject({ truncated: true, truncationReasons: ["result-limit"] })
  })

  it.each(calls)("$name checks cancellation before touching the filesystem", async ({ name, args }) => {
    const stat = vi.spyOn(fsp, "stat")
    const controller = new AbortController()
    controller.abort(new Error("cancelled-by-user"))
    expect(await call(name, args, { ...ctx(), signal: controller.signal })).toMatchObject({ status: "error", message: "cancelled-by-user" })
    expect(stat).not.toHaveBeenCalled()
  })

  it.each(calls)("$name does not turn an exact result limit into false truncation", async ({ name, args }) => {
    const directory = path.join(root, "exact")
    write(directory, "only.ts", "needle\n")
    const result = ok(await call(name, { ...args, path: directory, limit: 1 }))
    expect(result.entries ?? result.files ?? result.matches).toHaveLength(1)
    expect(result.truncated).toBe(false)
  })
})

describe("list_directory", () => {
  it("lists immediate names and types without reading contents or exposing denied names", async () => {
    const open = vi.spyOn(fsp, "open")
    const result = ok(await call("list_directory", {}))
    expect(result.path).toBe(workspace)
    expect(result.entries).toEqual(expect.arrayContaining([
      { name: "README.md", type: "file" }, { name: "src", type: "directory" }, { name: "empty", type: "directory" },
    ]))
    expect(result.entries.some((entry) => /.env|secret-link|loop|node_modules|a.ts/.test(entry.name))).toBe(false)
    expect(result.skipped.denied).toBeGreaterThan(0)
    expect(result.skipped.symlinks).toBe(2)
    expect(open).not.toHaveBeenCalled()
  })

  it("honours root-relative exclusions", async () => {
    const result = ok(await call("list_directory", { exclude: ["docs/**", "*.md"] }))
    expect(result.entries.some((entry) => entry.name === "docs" || entry.name === "README.md")).toBe(false)
  })

  it("errors for a missing directory or a file", async () => {
    expect(await call("list_directory", { path: "missing" })).toMatchObject({ status: "error" })
    expect(await call("list_directory", { path: "README.md" })).toMatchObject({ status: "error", message: expect.stringContaining("not a directory") })
  })
})

describe("glob", () => {
  it("finds nested files with globstar and braces, excluding denied paths", async () => {
    const result = ok(await call("glob", { pattern: "src/**/*.{ts,tsx}" }))
    expect(result.files).toEqual(["src/a.ts", "src/b.tsx", "src/nested/c.ts"])
    expect(result.skipped.denied).toBeGreaterThanOrEqual(3)
    expect(result.skipped.ignored).toBeGreaterThan(0)
    expect(result.skipped.symlinks).toBe(2)
    expect(result.truncated).toBe(false)
  })

  it("accepts Windows separators and applies exclusions to whole subtrees", async () => {
    const opendir = vi.spyOn(fsp, "opendir")
    const result = ok(await call("glob", { pattern: "src\\**\\*.ts", exclude: ["src/nested/**"] }))
    expect(result.files).toEqual(["src/a.ts"])
    expect(opendir.mock.calls.some(([directory]) => String(directory).endsWith("nested"))).toBe(false)
  })

  it("supports explicit dotfile patterns without treating .gitignore as its own configuration", async () => {
    expect(ok(await call("glob", { pattern: ".gitignore" })).files).toEqual([".gitignore"])
    expect(ok(await call("glob", { pattern: "ignored-by-git-only/**" })).files).toEqual(["ignored-by-git-only/a.txt"])
  })

  it("reports the depth ceiling instead of claiming a complete scan", async () => {
    const result = ok(await call("glob", { pattern: "**/*", maxDepth: 0 }))
    expect(result.files).toContain("README.md")
    expect(result.files.some((file) => file.startsWith("src/"))).toBe(false)
    expect(result).toMatchObject({ truncated: true, truncationReasons: ["depth-limit"] })
  })

  it("caps visited entries even when none match", async () => {
    async function* entries() {
      for (let index = 0; index < 20_001; index += 1) {
        yield { name: `link-${index}`, isDirectory: () => false, isSymbolicLink: () => true }
      }
    }
    vi.spyOn(fsp, "opendir").mockResolvedValue(entries() as unknown as Awaited<ReturnType<typeof fsp.opendir>>)
    const result = ok(await call("glob", { pattern: "**/*.ts" }))
    expect(result.files).toEqual([])
    expect(result.entriesScanned).toBe(20_000)
    expect(result).toMatchObject({ truncated: true, truncationReasons: ["entry-limit"] })
  })

  it("reports unreadable subtrees as an incomplete scan", async () => {
    const opendir = fsp.opendir.bind(fsp)
    vi.spyOn(fsp, "opendir").mockImplementation(async (directory, options) => {
      if (String(directory).endsWith("nested")) throw Object.assign(new Error("unreadable"), { code: "EACCES" })
      return opendir(directory, options)
    })
    const result = ok(await call("glob", { pattern: "**/*.ts" }))
    expect(result.files).toContain("src/a.ts")
    expect(result.files).not.toContain("src/nested/c.ts")
    expect(result).toMatchObject({ truncated: true, truncationReasons: ["unreadable"], skipped: { unreadable: 1 } })
  })
})

describe("search_text", () => {
  it("returns CRLF-aware line and column numbers, once per matching line", async () => {
    const result = ok(await call("search_text", { path: "src/a.ts", query: "needle" }))
    expect(result.matches).toEqual([
      { path: "a.ts", line: 2, column: 16, text: "const token = 'needle';", textStartColumn: 1, lineTruncated: false },
      { path: "a.ts", line: 4, column: 1, text: "needle needle", textStartColumn: 1, lineTruncated: false },
    ])
    expect(result.truncated).toBe(false)
  })

  it("supports case-insensitive literal matching without executing query regexes", async () => {
    const result = ok(await call("search_text", { path: "src/literal.txt", query: "A.B [NEEDLE]", caseSensitive: false }))
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]).toMatchObject({ line: 1, column: 1, text: "a.b [needle] (needle)" })
    expect(ok(await call("search_text", { path: "src/a.ts", query: "needle", caseSensitive: false })).matches).toHaveLength(3)
  })

  it("filters files and excluded subtrees without reading them", async () => {
    const result = ok(await call("search_text", { query: "needle", filePattern: "src/**/*.{ts,tsx}", exclude: ["src/nested/**"] }))
    expect([...new Set(result.matches.map((match) => match.path))].sort()).toEqual(["src/a.ts", "src/b.tsx"])
    expect(result.filesSearched).toBe(2)
  })

  it("never opens secrets or follows junctions, and skips binary and oversized files", async () => {
    const open = vi.spyOn(fsp, "open")
    const result = ok(await call("search_text", { query: "needle" }))
    expect(result.skipped).toMatchObject({ binary: 1, oversized: 1, symlinks: 2 })
    expect(result.matches.some((match) => /PRIVATE|SHOULD_NOT_SCAN|binary/.test(match.text))).toBe(false)
    expect(open.mock.calls.some(([file]) => /.env|server.pem|private.ts|secret-link|ignored.ts/.test(String(file)))).toBe(false)
  })

  it("keeps an excerpt around a late match and reports its actual column", async () => {
    const directory = path.join(root, "long-line")
    write(directory, "a.txt", "x".repeat(5000) + "needle" + "z".repeat(2000))
    const result = ok(await call("search_text", { path: directory, query: "needle" }))
    expect(result.matches[0]).toMatchObject({ line: 1, column: 5001, textStartColumn: 4901, lineTruncated: true })
    expect(result.matches[0]?.text).toHaveLength(1000)
    expect(result.matches[0]?.text).toContain("needle")
  })

  it("bounds output characters independently of the requested match count", async () => {
    const directory = path.join(root, "long-output")
    write(directory, "a.txt", ("needle" + "x".repeat(1000) + "\n").repeat(150))
    const result = ok(await call("search_text", { path: directory, query: "needle", limit: 500 }))
    expect(result.matches.length).toBeGreaterThan(0)
    expect(result.matches.length).toBeLessThan(150)
    expect(result).toMatchObject({ truncated: true, truncationReasons: ["output-limit"] })
  })

  it("bounds bytes read even when no file contains the query", async () => {
    const directory = path.join(root, "byte-budget")
    for (let index = 0; index < 17; index += 1) write(directory, `${index}.txt`, "x".repeat(1024 * 1024))
    const result = ok(await call("search_text", { path: directory, query: "absent" }))
    expect(result.matches).toEqual([])
    expect(result.bytesRead).toBeLessThanOrEqual(16 * 1024 * 1024)
    expect(result.filesSearched).toBe(16)
    expect(result).toMatchObject({ truncated: true, truncationReasons: ["byte-limit"] })
  })

  it("cancels an in-flight read and closes its file handle", async () => {
    const controller = new AbortController()
    const open = fsp.open.bind(fsp)
    let closed = false
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const file = await open(...args)
      const close = file.close.bind(file)
      vi.spyOn(file, "close").mockImplementation(async () => { closed = true; await close() })
      controller.abort(new Error("cancelled-during-read"))
      return file
    })
    expect(await call("search_text", { path: "README.md", query: "needle" }, { ...ctx(), signal: controller.signal }))
      .toMatchObject({ status: "error", message: "cancelled-during-read" })
    expect(closed).toBe(true)
  })

  it("does not search response metadata instead of file text", async () => {
    expect(ok(await call("search_text", { path: "README.md", query: "truncated" })).matches).toEqual([])
  })
})

describe("invalid discovery arguments", () => {
  it.each([
    { name: "glob", args: { pattern: "../**/*" } },
    { name: "glob", args: { pattern: "C:/Windows/**" } },
    { name: "glob", args: { pattern: "/etc/**" } },
    { name: "search_text", args: { query: "needle", filePattern: "../**" } },
    { name: "search_text", args: { query: "needle", exclude: ["../**"] } },
    { name: "search_text", args: { query: "" } },
    { name: "search_text", args: { query: "a\nb" } },
    { name: "list_directory", args: { limit: 501 } },
    { name: "glob", args: { pattern: "**/*", maxDepth: 33 } },
  ])("refuses invalid $name parameters: $args", async ({ name, args }) => {
    expect(await call(name, args)).toMatchObject({ status: "error" })
  })
})

describe("search results and the whole-file write guard", () => {
  it("keeps evicted and reopened search hits partial, never treating a handle as a whole-file read", async () => {
    const directory = path.join(root, "coverage-offload")
    const target = path.join(directory, "a.ts")
    const original = "keep first\nneedle middle\nkeep last\n"
    write(directory, "a.ts", original)
    const store = ContextStore.fromFilePath(path.join(root, "coverage-offload.sqlite"))
    const tools = defaultToolRegistry({ store })
    const coverage = new CoverageLedger()
    const scope = { conversationId: "search-offload", runId: "r1" }
    const context = { cwd: directory, policy: defaultPolicy([directory], home), threadId: scope.conversationId, coverage }
    const view = { store, cwd: directory, coverage, thresholdTokens: 1, liveWindow: 0, protectNewestPerSubject: false }
    const args = { query: "needle" }
    const messages: BaseMessage[] = []
    try {
      const search = await invokeTool(tools, { callId: "s1", name: "search_text", args }, context)
      expect(ok(search).matches).toHaveLength(1)
      messages.push(
        new AIMessage({ content: "", tool_calls: [{ id: "s1", name: "search_text", args, type: "tool_call" }] }),
        new ToolMessage({ content: renderOutcome(search), name: "search_text", tool_call_id: "s1" }),
      )
      const shown = applyContextView(view, messages, scope)
      expect(String(shown[1]?.content)).toContain("[offloaded #")
      expect(coverage.peek(scope, fileSubject(target))).toEqual({ whole: false, windows: [] })
      expect(await invokeTool(tools, { callId: "w1", name: "write_file", args: { path: target, content: "lost lines" } }, context))
        .toMatchObject({ status: "error", message: expect.stringContaining("整文件覆盖") })
      const cached = store.search({ threadId: scope.conversationId, tool: "search_text", limit: 1 })
      expect(cached).toHaveLength(1)
      const readArgs = { id: cached[0]!.id }
      const reopened = await invokeTool(tools, { callId: "r1", name: "read_conclusion", args: readArgs }, context)
      expect(reopened.status).toBe("ok")
      messages.push(
        new AIMessage({ content: "", tool_calls: [{ id: "r1", name: "read_conclusion", args: readArgs, type: "tool_call" }] }),
        new ToolMessage({ content: renderOutcome(reopened), name: "read_conclusion", tool_call_id: "r1" }),
      )
      applyContextView({ ...view, liveWindow: 1 }, messages, scope)
      expect(coverage.peek(scope, fileSubject(target))).toEqual({ whole: false, windows: ["2-2"] })
      expect(await invokeTool(tools, { callId: "w2", name: "write_file", args: { path: target, content: "lost lines" } }, context))
        .toMatchObject({ status: "error", message: expect.stringContaining("整文件覆盖") })
      expect(fs.readFileSync(target, "utf8")).toBe(original)
    } finally { store.close() }
  })

  it.each(["file", "directory"])("treats a %s search as partial evidence, and accepts a subsequent full read", async (kind) => {
    const directory = path.join(root, `coverage-${kind}`)
    const target = path.join(directory, "a.ts")
    const original = "keep first\nneedle middle\nkeep last\n"
    write(directory, "a.ts", original)
    const args = { path: kind === "file" ? target : directory, query: "needle" }
    const result = await call("search_text", args)
    const data = ok(result)
    expect(data.matches).toHaveLength(1)
    const coverage = new CoverageLedger()
    const store = ContextStore.fromFilePath(path.join(root, `coverage-${kind}.sqlite`))
    const scope = { conversationId: `search-${kind}`, agentId: "terra", runId: "r1" }
    const context = { cwd: directory, policy: defaultPolicy([directory], home), threadId: scope.conversationId, agentId: scope.agentId, coverage }
    const messages: BaseMessage[] = [
      new AIMessage({ content: "", tool_calls: [{ id: "s1", name: "search_text", args, type: "tool_call" }] }),
      new ToolMessage({ content: renderOutcome(result), name: "search_text", tool_call_id: "s1" }),
    ]
    try {
      applyContextView({ store, cwd: workspace, coverage }, messages, scope)
      expect(coverage.peek(scope, fileSubject(target))).toMatchObject({ whole: false, windows: ["2-2"] })
      expect(coverage.peek({ conversationId: scope.conversationId }, fileSubject(target))).toBeUndefined()
      expect(await call("write_file", { path: target, content: "lost other lines\n" }, context)).toMatchObject({ status: "error", message: expect.stringContaining("整文件覆盖") })
      expect(fs.readFileSync(target, "utf8")).toBe(original)
      const readArgs = { path: target }
      const read = await call("read_file", readArgs)
      messages.push(
        new AIMessage({ content: "", tool_calls: [{ id: "r1", name: "read_file", args: readArgs, type: "tool_call" }] }),
        new ToolMessage({ content: renderOutcome(read), name: "read_file", tool_call_id: "r1" }),
      )
      applyContextView({ store, cwd: workspace, coverage }, messages, scope)
      expect(coverage.peek(scope, fileSubject(target))?.whole).toBe(true)
      expect(await call("write_file", { path: target, content: original + "added\n" }, context)).toMatchObject({ status: "ok" })
      expect(fs.readFileSync(target, "utf8")).toBe(original + "added\n")
    } finally { store.close() }
  })
})
