import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { assess, maxRisk, RISK_ORDER, type PermissionPolicy, type ToolRiskSpec } from "./risk"

let tmpRoot: string
let workspace: string
let outside: string
let secrets: string

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-risk-")))
  workspace = path.join(tmpRoot, "proj")
  outside = path.join(tmpRoot, "outside")
  secrets = path.join(tmpRoot, "secrets")
  for (const dir of [workspace, outside, secrets]) fs.mkdirSync(dir, { recursive: true })
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

function policy(overrides: Partial<PermissionPolicy> = {}): PermissionPolicy {
  return { workspaceRoots: [workspace], ...overrides }
}

function spec(overrides: Partial<ToolRiskSpec> & { name: string }): ToolRiskSpec {
  return { floor: "read", ...overrides } as ToolRiskSpec
}

describe("maxRisk", () => {
  it("orders the levels from least to most dangerous", () => {
    expect(RISK_ORDER.read).toBeLessThan(RISK_ORDER["workspace-write"])
    expect(RISK_ORDER["workspace-write"]).toBeLessThan(RISK_ORDER["outside-write"])
    expect(RISK_ORDER["outside-write"]).toBeLessThan(RISK_ORDER.execute)
    expect(RISK_ORDER.execute).toBeLessThan(RISK_ORDER.egress)
  })

  it("never lowers", () => {
    expect(maxRisk("read", "egress")).toBe("egress")
    expect(maxRisk("execute", "read")).toBe("execute")
    expect(maxRisk("read")).toBe("read")
  })
})

describe("assess", () => {
  it("blocks a tool that is not registered", () => {
    const decision = assess(undefined, { anything: 1 }, policy())
    expect(decision.gate).toBe("block")
    expect(decision.reason).toContain("not registered")
  })

  it("auto-allows a read inside the workspace", () => {
    const decision = assess(
      spec({ name: "read_file", floor: "read", pathArgs: ["path"] }),
      { path: path.join(workspace, "a.ts") },
      policy(),
    )
    expect(decision.level).toBe("read")
    expect(decision.gate).toBe("auto")
  })

  it("keeps a write inside the workspace at workspace-write", () => {
    const decision = assess(
      spec({ name: "write_file", floor: "workspace-write", pathArgs: ["path"] }),
      { path: path.join(workspace, "sub", "b.ts") },
      policy(),
    )
    expect(decision.level).toBe("workspace-write")
    expect(decision.gate).toBe("auto")
  })

  it("raises a write that escapes the roots to outside-write and asks", () => {
    const decision = assess(
      spec({ name: "write_file", floor: "workspace-write", pathArgs: ["path"] }),
      { path: path.join(outside, "c.ts") },
      policy(),
    )
    expect(decision.level).toBe("outside-write")
    expect(decision.gate).toBe("ask")
    expect(decision.reason).toContain("outside the workspace roots")
  })

  it("catches the sibling-prefix case a naive startsWith would wave through", () => {
    const decision = assess(
      spec({ name: "write_file", floor: "workspace-write", pathArgs: ["path"] }),
      { path: path.join(tmpRoot, "proj-evil", "c.ts") },
      policy(),
    )
    expect(decision.level).toBe("outside-write")
  })

  it("flags a read outside the roots as context leakage rather than a write", () => {
    const decision = assess(
      spec({ name: "read_file", floor: "read", pathArgs: ["path"] }),
      { path: path.join(outside, "notes.md") },
      policy(),
    )
    expect(decision.level).toBe("read")
    expect(decision.reason).toContain("model context")
  })

  it("hard-blocks a denied path prefix even for a read", () => {
    const decision = assess(
      spec({ name: "read_file", floor: "read", pathArgs: ["path"] }),
      { path: path.join(secrets, "id_ed25519") },
      policy({ denyPathPrefixes: [secrets] }),
    )
    expect(decision.gate).toBe("block")
    expect(decision.reason).toContain("denied path prefix")
  })

  it("forces execute when a command argument is present", () => {
    const decision = assess(
      spec({ name: "shell", floor: "read", commandArgs: ["command"] }),
      { command: "git status" },
      policy(),
    )
    expect(decision.level).toBe("execute")
    expect(decision.gate).toBe("ask")
  })

  it("forces egress when a destination URL is present", () => {
    const decision = assess(
      spec({ name: "fetch", floor: "read", urlArgs: ["url"] }),
      { url: "https://example.com/api" },
      policy(),
    )
    expect(decision.level).toBe("egress")
    expect(decision.gate).toBe("ask")
  })

  it("lets a tool raise its own level but never lower below its floor", () => {
    const raised = assess(
      spec({
        name: "apply_patch",
        floor: "workspace-write",
        elevate: () => ({ level: "execute", reason: "patch deletes files" }),
      }),
      {},
      policy(),
    )
    expect(raised.level).toBe("execute")

    const cannotLower = assess(
      spec({
        name: "write_file",
        floor: "workspace-write",
        elevate: () => ({ level: "read", reason: "claims to be harmless" }),
      }),
      {},
      policy(),
    )
    expect(cannotLower.level).toBe("workspace-write")
  })

  it("honours a user override that tightens a gate", () => {
    const decision = assess(
      spec({ name: "write_file", floor: "workspace-write", pathArgs: ["path"] }),
      { path: path.join(workspace, "a.ts") },
      policy({ gates: { "workspace-write": "ask" } }),
    )
    expect(decision.level).toBe("workspace-write")
    expect(decision.gate).toBe("ask")
  })

  it("renders a summary from the arguments so the prompt is not empty", () => {
    const decision = assess(
      spec({ name: "write_file", floor: "workspace-write", pathArgs: ["path"] }),
      { path: path.join(workspace, "a.ts"), content: "x".repeat(500) },
      policy(),
    )
    expect(decision.summary).toContain("path=")
    expect(decision.summary.length).toBeLessThan(900)
  })
})
