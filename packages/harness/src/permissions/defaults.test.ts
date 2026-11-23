import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { assess, type ToolRiskSpec } from "./risk"
import { defaultPolicy, DENY_HOME_RELATIVE_DIRS } from "./defaults"

let tmpRoot: string
let fakeHome: string
let workspace: string

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-defaults-")))
  fakeHome = path.join(tmpRoot, "home")
  workspace = path.join(tmpRoot, "proj")
  fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true })
  fs.mkdirSync(workspace, { recursive: true })
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

const readSpec: ToolRiskSpec = { name: "read_file", floor: "read", pathArgs: ["path"] }
const shellSpec: ToolRiskSpec = { name: "shell", floor: "execute", commandArgs: ["command"] }

function read(p: string) {
  return assess(readSpec, { path: p }, defaultPolicy([workspace], fakeHome))
}

describe("defaultPolicy", () => {
  it("expands the deny prefixes under the supplied home, not the real one", () => {
    const policy = defaultPolicy([workspace], fakeHome)
    expect(policy.denyPathPrefixes?.[0]).toBe(path.resolve(fakeHome, DENY_HOME_RELATIVE_DIRS[0] as string))
    expect(policy.denyPathPrefixes).toHaveLength(DENY_HOME_RELATIVE_DIRS.length)
  })

  it("blocks a key under the fake home's .ssh", () => {
    expect(read(path.join(fakeHome, ".ssh", "id_ed25519")).gate).toBe("block")
  })

  it("blocks the project's own .env.local", () => {
    expect(read(path.join(workspace, ".env.local")).gate).toBe("block")
  })

  it("blocks a browser cookie database", () => {
    const policy = defaultPolicy([workspace], fakeHome)
    const target = path.join(fakeHome, "AppData", "Local", "Google", "Chrome", "User Data", "Default", "Cookies")
    expect(assess(readSpec, { path: target }, policy).gate).toBe("block")
  })

  it("leaves ordinary source readable", () => {
    expect(read(path.join(workspace, "src", "index.ts")).gate).toBe("auto")
  })

  it("still auto-allows a read-only git command", () => {
    // cwd is the repository the command would run in. Leaving it unset makes the
    // verdict depend on whichever repository the suite happens to run from, and
    // the rule now preflights repository state.
    const decision = assess(shellSpec, { command: "git status" }, { ...defaultPolicy([workspace], fakeHome), cwd: workspace })
    expect(decision.gate).toBe("auto")
    expect(decision.execArgv).toEqual(["git", "--no-pager", "-c", "core.fsmonitor=false", "status"])
  })

  it("does not treat a home-relative pattern as a match inside the workspace by accident", () => {
    // `~/.ssh` must not block a project file that merely shares a name.
    expect(read(path.join(workspace, "ssh", "notes.md")).gate).toBe("auto")
  })
})
