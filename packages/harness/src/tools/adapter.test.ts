import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultPolicy } from "../permissions/defaults"
import { NEEDS_APPROVAL, adaptTools, renderOutcome } from "./adapter"
import { readFileTool, writeFileTool } from "./fs"
import { ToolRegistry, type ToolContext } from "./registry"
import type { ToolOutcome } from "./registry"

let tmpRoot: string
let workspace: string
let outside: string

function ctx(): ToolContext {
  return { cwd: workspace, policy: defaultPolicy([workspace], tmpRoot) }
}

const registry = new ToolRegistry([readFileTool, writeFileTool])

// The context factory runs per call, so reading `workspace` here is safe: it is
// filled by beforeAll before any test invokes a tool.
const tools = adaptTools(registry, () => ctx())

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-adapter-")))
  workspace = path.join(tmpRoot, "proj")
  outside = path.join(tmpRoot, "elsewhere")
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(workspace, "src", "a.ts"), "alpha\n")
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("renderOutcome", () => {
  it("passes a string result through and JSON-encodes everything else", () => {
    expect(renderOutcome({ status: "ok", tool: "t", data: "plain" })).toBe("plain")
    expect(renderOutcome({ status: "ok", tool: "t", data: { n: 1 } })).toBe('{"n":1}')
  })

  it("marks an approval-pending call so the loop can recognise it", () => {
    const text = renderOutcome({
      status: "needs-approval",
      tool: "shell",
      request: {
        callId: "c1",
        toolName: "shell",
        level: "execute",
        gate: "ask",
        reason: "command runs",
        summary: "command=rm -rf x",
        args: {},
      },
    })

    expect(text.startsWith(NEEDS_APPROVAL)).toBe(true)
    expect(text).toContain("level=execute")
    expect(text).toContain("effect=command=rm -rf x")
    expect(text).toContain("was not performed")
  })

  it("separates a human denial from a policy block", () => {
    expect(
      renderOutcome({ status: "refused", tool: "t", reason: "user denied: no", level: "egress", by: "human" }),
    ).toContain("DENIED")
    expect(
      renderOutcome({ status: "refused", tool: "t", reason: "denied path rule", level: "read", by: "policy" }),
    ).toContain("REFUSED")
    expect(renderOutcome({ status: "error", tool: "t", message: "boom" })).toContain("ERROR")
  })
})

/**
 * `tool()` returns an overloaded union whose members TS will not let you call
 * through a `find()` result. The cast is confined to the test's call site so
 * production typing stays whatever `adaptTools` infers.
 */
async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  const found = tools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`tool ${name} missing from the adapter`)
  const invoke = found.invoke as (input: Record<string, unknown>) => Promise<unknown>
  return String(await invoke.call(found, args))
}

describe("adaptTools", () => {
  it("exposes one LangChain tool per registered tool", () => {
    expect(tools.map((tool) => tool.name)).toEqual(["read_file", "write_file"])
  })

  it("actually reads through the registry when the path is allowed", async () => {
    expect(await callTool("read_file", { path: "src/a.ts" })).toContain("alpha")
  })

  it("returns the approval marker rather than writing when the path escapes", async () => {
    const result = await callTool("write_file", { path: path.join(outside, "sneaky.ts"), content: "x" })

    expect(result.startsWith(NEEDS_APPROVAL)).toBe(true)
    expect(fs.existsSync(path.join(outside, "sneaky.ts"))).toBe(false)
  })

  it("surfaces a policy block as REFUSED, not as a silent empty result", async () => {
    expect(await callTool("read_file", { path: "src/.env" })).toContain("REFUSED")
  })

  it("keeps the outcome union exhaustive", () => {
    const statuses = [
      { status: "ok", tool: "t", data: 1 },
      { status: "refused", tool: "t", reason: "r", level: "read", by: "policy" },
      { status: "error", tool: "t", message: "m" },
    ] satisfies ToolOutcome[]

    expect(statuses.map(renderOutcome)).toHaveLength(3)
  })
})
