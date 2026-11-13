import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { ApprovalRequest } from "@orrery/shared"
import { defaultPolicy } from "../permissions/defaults"
import { adaptTools } from "./adapter"
import { readFileTool, writeFileTool } from "./fs"
import { ToolRegistry, type ToolContext } from "./registry"

let tmpRoot: string
let workspace: string
let outside: string

const registry = new ToolRegistry([readFileTool, writeFileTool])

/**
 * `adaptTools` returns a union of tool classes that is awkward to name, and all
 * this file needs is `name` plus a bound `invoke`.
 */
type CallableTool = {
  name: string
  invoke: (input: Record<string, unknown>) => Promise<unknown>
}

async function call(tools: CallableTool[], name: string, args: Record<string, unknown>): Promise<string> {
  const found = tools.find((tool) => tool.name === name)
  if (!found) throw new Error(`tool ${name} missing`)
  return String(await found.invoke(args))
}

function contextWith(
  asked: ApprovalRequest[],
  answer: () => "allow" | "deny",
): ToolContext {
  return {
    cwd: workspace,
    policy: defaultPolicy([workspace], tmpRoot),
    requestApproval: (request) => {
      asked.push(request)
      return { outcome: answer() }
    },
  }
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-approval-")))
  workspace = path.join(tmpRoot, "proj")
  outside = path.join(tmpRoot, "elsewhere")
  fs.mkdirSync(workspace, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("the approval hook", () => {
  it("is not consulted for a call the policy blocks - there is nothing to ask", async () => {
    const asked: ApprovalRequest[] = []
    const tools = adaptTools(registry, () => contextWith(asked, () => "allow"))

    const result = await call(tools, "read_file", { path: ".env" })

    expect(asked).toHaveLength(0)
    expect(result).toContain("REFUSED")
  })

  it("asks once for a write outside the roots and performs it when allowed", async () => {
    const asked: ApprovalRequest[] = []
    const tools = adaptTools(registry, () => contextWith(asked, () => "allow"))
    const target = path.join(outside, "allowed.ts")

    const result = await call(tools, "write_file", { path: target, content: "written" })

    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ toolName: "write_file", level: "outside-write", gate: "ask" })
    expect(asked[0]!.summary).toContain("path=")
    expect(result).not.toContain("NEEDS_APPROVAL")
    expect(fs.readFileSync(target, "utf8")).toBe("written")
  })

  it("writes nothing when the human says no", async () => {
    const asked: ApprovalRequest[] = []
    const tools = adaptTools(registry, () => contextWith(asked, () => "deny"))
    const target = path.join(outside, "denied.ts")

    const result = await call(tools, "write_file", { path: target, content: "written" })

    expect(asked).toHaveLength(1)
    expect(result).toContain("DENIED")
    expect(result).not.toContain("REFUSED")
    expect(fs.existsSync(target)).toBe(false)
  })

  it("does not ask for a workspace write at all", async () => {
    const asked: ApprovalRequest[] = []
    const tools = adaptTools(registry, () => contextWith(asked, () => "deny"))

    await call(tools, "write_file", { path: "inside.ts", content: "x" })

    expect(asked).toHaveLength(0)
    expect(fs.existsSync(path.join(workspace, "inside.ts"))).toBe(true)
  })

  it("reports a pending call when nobody can answer, rather than running it", async () => {
    const tools = adaptTools(registry, () => ({
      cwd: workspace,
      policy: defaultPolicy([workspace], tmpRoot),
    }))
    const target = path.join(outside, "unanswered.ts")

    const result = await call(tools, "write_file", { path: target, content: "x" })

    expect(result.startsWith("NEEDS_APPROVAL")).toBe(true)
    expect(fs.existsSync(target)).toBe(false)
  })
})
