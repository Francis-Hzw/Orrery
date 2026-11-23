import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { defaultPolicy } from "../permissions/defaults"
import { invokeTool, ToolRegistry, type ToolDefinition } from "./registry"

const okTool: ToolDefinition = {
  name: "peek",
  description: "test tool",
  parameters: z.object({ path: z.string() }),
  risk: { name: "peek", floor: "read", pathArgs: ["path"] },
  async execute(args) {
    return { saw: String(args.path) }
  },
}

const writeTool: ToolDefinition = {
  ...okTool,
  name: "poke",
  risk: { name: "poke", floor: "workspace-write", pathArgs: ["path"] },
}

const dangerousTool: ToolDefinition = {
  ...okTool,
  name: "danger",
  risk: { name: "danger", floor: "execute", commandArgs: ["command"] },
}

function ctx(cwd: string) {
  return { cwd, policy: defaultPolicy([cwd]) }
}

describe("ToolRegistry", () => {
  it("refuses to register the same name twice", () => {
    expect(() => new ToolRegistry([okTool, okTool])).toThrow(/already registered/)
  })
})

describe("invokeTool", () => {
  const registry = new ToolRegistry([okTool, writeTool, dangerousTool])

  it("refuses a tool that is not registered, without running anything", async () => {
    const outcome = await invokeTool(registry, { callId: "1", name: "ghost", args: { path: "a" } }, ctx("/tmp"))

    expect(outcome.status).toBe("refused")
    if (outcome.status !== "refused") return
    expect(outcome.reason).toContain("not registered")
    expect(outcome.by).toBe("policy")
  })

  it("validates arguments before touching the filesystem", async () => {
    const outcome = await invokeTool(registry, { callId: "1", name: "peek", args: {} }, ctx("/tmp"))

    expect(outcome.status).toBe("error")
    if (outcome.status !== "error") return
    expect(outcome.message).toContain("path")
  })

  it("runs an auto-gated call", async () => {
    const outcome = await invokeTool(registry, { callId: "1", name: "peek", args: { path: "src/a.ts" } }, ctx("/w"))
    expect(outcome).toMatchObject({ status: "ok", data: { saw: "src/a.ts" } })
  })

  it("stops at needs-approval rather than guessing", async () => {
    const outcome = await invokeTool(
      registry,
      { callId: "call-9", name: "poke", args: { path: "D:\\elsewhere\\f.ts" } },
      ctx(process.cwd()),
    )

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    expect(outcome.request).toMatchObject({
      callId: "call-9",
      toolName: "poke",
      level: "outside-write",
      gate: "ask",
    })
    expect(outcome.request.summary).toContain("path=")
  })

  it("honours a denial and never executes", async () => {
    const outcome = await invokeTool(
      registry,
      { callId: "1", name: "poke", args: { path: "D:\\elsewhere\\f.ts" } },
      ctx(process.cwd()),
      { outcome: "deny", note: "not my project" },
    )

    expect(outcome.status).toBe("refused")
    if (outcome.status !== "refused") return
    expect(outcome.reason).toContain("not my project")
    expect(outcome.by).toBe("human")
  })

  it("runs once a human has allowed it", async () => {
    const outcome = await invokeTool(
      registry,
      { callId: "1", name: "poke", args: { path: "D:\\elsewhere\\f.ts" } },
      ctx(process.cwd()),
      { outcome: "allow" },
    )
    expect(outcome.status).toBe("ok")
  })

  it("cannot be talked past a block by an approval", async () => {
    // The whole point: approval answers `ask`, never `block`.
    const outcome = await invokeTool(
      registry,
      { callId: "1", name: "peek", args: { path: ".ssh/id_ed25519" } },
      { cwd: process.cwd(), policy: { ...defaultPolicy([process.cwd()]), denyPathPrefixes: [".ssh"] } },
      { outcome: "allow" },
    )

    expect(outcome.status).toBe("refused")
  })

  it("auto-allows a read-only git command and hands the tool the argv", async () => {
    const seen: string[] = []
    const spy: ToolDefinition = {
      name: "gitprobe",
      description: "test tool",
      parameters: z.object({ command: z.string() }),
      risk: { name: "gitprobe", floor: "execute", commandArgs: ["command"] },
      async execute(_args, _ctx, decision) {
        seen.push(...(decision.execArgv ?? []))
        return decision.execArgv
      },
    }

    const outcome = await invokeTool(
      new ToolRegistry([spy]),
      { callId: "1", name: "gitprobe", args: { command: "git log -n 1" } },
      // A bare temporary directory rather than the repository the suite runs from:
      // the rule now preflights repository state, and a unit test must not change
      // verdict because someone added a `.gitattributes` to the source tree.
      ctx(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-gitprobe-")))),
    )

    expect(outcome.status).toBe("ok")
    expect(seen).toEqual(["git", "--no-pager", "-c", "core.fsmonitor=false", "log", "--no-ext-diff", "--no-textconv", "-n", "1"])
  })
})
