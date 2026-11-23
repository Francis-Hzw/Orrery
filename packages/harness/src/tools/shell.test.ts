import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { RiskDecision } from "../permissions/risk"
import { defaultPolicy } from "../permissions/defaults"
import { invokeTool, ToolRegistry, type ToolContext } from "./registry"
import { shellTool } from "./shell"

let tmpRoot: string
let workspace: string
let outside: string
let registry: ToolRegistry

function ctx(): ToolContext {
  return { cwd: workspace, policy: defaultPolicy([workspace], os.homedir()) }
}

function run(command: string, extra: Record<string, unknown> = {}, approved = true) {
  return invokeTool(
    registry,
    { callId: "c1", name: "shell", args: { command, ...extra } },
    ctx(),
    approved ? { outcome: "allow" } : undefined,
  )
}

const autoDecision: RiskDecision = { level: "execute", gate: "auto", reason: "", summary: "" }

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-shell-")))
  workspace = path.join(tmpRoot, "proj")
  outside = path.join(tmpRoot, "elsewhere")
  fs.mkdirSync(workspace, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })

  // A secret that must never reach a child process.
  process.env.FAKE_PROVIDER_SECRET = "should-not-be-inherited"

  fs.writeFileSync(
    path.join(workspace, "probe-env.js"),
    'console.log(JSON.stringify({ secret: process.env.FAKE_PROVIDER_SECRET ?? null, pager: process.env.GIT_PAGER ?? null }))\n',
  )
  fs.writeFileSync(path.join(workspace, "argv.js"), "console.log(JSON.stringify(process.argv.slice(2)))\n")
  fs.writeFileSync(path.join(workspace, "sleep.js"), "setTimeout(() => {}, 30000)\n")
  fs.writeFileSync(path.join(workspace, "noise.js"), 'console.log("x".repeat(400000))\n')

  execFileSync("git", ["init", "-q"], { cwd: workspace })
  registry = new ToolRegistry([shellTool])
})

afterAll(() => {
  delete process.env.FAKE_PROVIDER_SECRET
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("shell auto path", () => {
  it("runs a read-only git command with no approval and the injected flags", async () => {
    const outcome = await invokeTool(
      registry,
      { callId: "c1", name: "shell", args: { command: "git status" } },
      ctx(),
    )

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ command: "git --no-pager -c core.fsmonitor=false status", exitCode: 0 })
  })

  it("does not auto-allow a chained command, because the rule reads argv", async () => {
    const outcome = await invokeTool(
      registry,
      { callId: "c1", name: "shell", args: { command: "git status && node noise.js" } },
      ctx(),
    )
    expect(outcome.status).toBe("needs-approval")
  })

  it("does not auto-allow a mutating git subcommand", async () => {
    const outcome = await invokeTool(
      registry,
      { callId: "c1", name: "shell", args: { command: "git push origin main" } },
      ctx(),
    )
    expect(outcome.status).toBe("needs-approval")
  })

  it("spawns argv rather than a shell string when auto-allowed", async () => {
    // A shell would split `a b` into two arguments; direct spawn must not.
    const result = await shellTool.execute(
      { command: "node argv.js a b" },
      ctx(),
      { ...autoDecision, execArgv: ["node", "argv.js", "a b"] },
    )

    expect(result).toMatchObject({ exitCode: 0 })
    const captured = JSON.parse(String((result as { stdout: string }).stdout))
    expect(captured).toEqual(["a b"])
  })
})

describe("shell approved path", () => {
  it("does not hand the parent's provider secret to the child", async () => {
    const outcome = await run("node probe-env.js")

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    const captured = JSON.parse(String((outcome.data as { stdout: string }).stdout))
    expect(captured.secret).toBeNull()
  })

  it("asks before running anything that is not on the rule", async () => {
    const outcome = await run("node probe-env.js", {}, false)
    expect(outcome.status).toBe("needs-approval")
  })

  it("asks when the working directory is outside the roots", async () => {
    const outcome = await invokeTool(
      registry,
      { callId: "c1", name: "shell", args: { command: "git status", cwd: outside } },
      ctx(),
    )
    expect(outcome.status).toBe("needs-approval")
  })

  it("kills a command that overruns its timeout", async () => {
    const outcome = await run("node sleep.js", { timeoutMs: 400 })

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ timedOut: true })
  })

  it("caps captured output instead of buffering without bound", async () => {
    const outcome = await run("node noise.js")

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    const data = outcome.data as { stdout: string; truncated: boolean }
    expect(data.truncated).toBe(true)
    expect(data.stdout.length).toBeLessThanOrEqual(256 * 1024)
  })

  it("reports a command that cannot be spawned without hanging", async () => {
    const outcome = await run("definitely-not-a-real-binary-xyz")

    // cmd.exe answers the failure itself rather than rejecting the spawn, so it
    // arrives as a completed run with a non-zero code instead of an error.
    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    const data = outcome.data as { exitCode: number | null; timedOut: boolean }
    expect(data.exitCode).not.toBe(0)
    expect(data.timedOut).toBe(false)
  })

  it("stops the whole process tree when the run is aborted", async () => {
    const controller = new AbortController()
    const started = Date.now()

    const pending = invokeTool(
      registry,
      { callId: "c1", name: "shell", args: { command: "node sleep.js", timeoutMs: 30_000 } },
      { ...ctx(), signal: controller.signal },
      { outcome: "allow" },
    )
    setTimeout(() => controller.abort(), 300)

    const outcome = await pending
    const elapsed = Date.now() - started

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    const data = outcome.data as { aborted: boolean; timedOut: boolean; exitCode: number | null }
    expect(data.aborted).toBe(true)
    expect(data.timedOut).toBe(false)
    // Returning in well under the 30s timeout is the proof that the tree died
    // rather than the wrapper simply stopping its output.
    expect(elapsed).toBeLessThan(5_000)
  })

  it("rejects an empty command before any decision is made", async () => {
    const outcome = await run("")
    expect(outcome.status).toBe("error")
  })
})
