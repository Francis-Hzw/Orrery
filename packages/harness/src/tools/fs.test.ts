import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defaultPolicy } from "../permissions/defaults"
import { invokeTool, ToolRegistry, type ToolContext } from "./registry"
import { readFileTool, writeFileTool, PermissionViolation } from "./fs"
import { guardPath } from "./fs"

let tmpRoot: string
let fakeHome: string
let workspace: string
let outside: string
let registry: ToolRegistry

function ctx(): ToolContext {
  return { cwd: workspace, policy: defaultPolicy([workspace], fakeHome) }
}

function call(name: string, args: Record<string, unknown>, callId = "c1") {
  return { callId, name, args }
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-tools-")))
  fakeHome = path.join(tmpRoot, "home")
  workspace = path.join(tmpRoot, "proj")
  outside = path.join(tmpRoot, "elsewhere")
  fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true })
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
  fs.mkdirSync(outside, { recursive: true })

  fs.writeFileSync(path.join(workspace, "src", "a.ts"), "l1\nl2\nl3\nl4\n", { encoding: "utf8" })
  fs.writeFileSync(path.join(workspace, ".env"), "SECRET=leak\n", { encoding: "utf8" })
  fs.writeFileSync(path.join(fakeHome, ".ssh", "id_ed25519"), "PRIVATE\n", { encoding: "utf8" })
  // Created here rather than left over from another test's write.
  fs.writeFileSync(path.join(outside, "c.ts"), "outside\n", { encoding: "utf8" })
  fs.writeFileSync(path.join(workspace, "blob.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x00]))

  registry = new ToolRegistry([readFileTool, writeFileTool])
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe("read_file", () => {
  it("reads a file inside the workspace", async () => {
    const outcome = await invokeTool(registry, call("read_file", { path: "src/a.ts" }), ctx())

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    // "l1\nl2\nl3\nl4\n" splits into five parts, the last one empty.
    expect(outcome.data).toMatchObject({ content: "l1\nl2\nl3\nl4\n", totalLines: 5, truncated: false })
  })

  it("windows by offset and limit and reports the truncation", async () => {
    const outcome = await invokeTool(registry, call("read_file", { path: "src/a.ts", offset: 1, limit: 2 }), ctx())

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ content: "l2\nl3", fromLine: 2, toLine: 3, truncated: true })
  })

  it("refuses the project's own .env before executing, so nothing is read", async () => {
    const outcome = await invokeTool(registry, call("read_file", { path: ".env" }), ctx())
    expect(outcome.status).toBe("refused")
  })

  it("refuses a key under home", async () => {
    const outcome = await invokeTool(
      registry,
      call("read_file", { path: path.join(fakeHome, ".ssh", "id_ed25519") }),
      ctx(),
    )
    expect(outcome.status).toBe("refused")
  })

  it("reports a missing file as an error, not a crash", async () => {
    const outcome = await invokeTool(registry, call("read_file", { path: "nope.ts" }), ctx())
    expect(outcome.status).toBe("error")
  })

  it("refuses to hand binary bytes to the model as if they were text", async () => {
    const outcome = await invokeTool(registry, call("read_file", { path: "blob.bin" }), ctx())

    expect(outcome.status).toBe("error")
    if (outcome.status !== "error") return
    expect(outcome.message).toContain("binary")
  })

  it("refuses to read a directory as text", async () => {
    const outcome = await invokeTool(registry, call("read_file", { path: "src" }), ctx())
    expect(outcome.status).toBe("error")
    if (outcome.status !== "error") return
    expect(outcome.message).toContain("directory")
  })
})

describe("write_file", () => {
  it("writes inside the workspace without asking", async () => {
    const outcome = await invokeTool(
      registry,
      call("write_file", { path: "src/new/b.ts", content: "hello" }),
      ctx(),
    )

    expect(outcome.status).toBe("ok")
    expect(fs.readFileSync(path.join(workspace, "src", "new", "b.ts"), "utf8")).toBe("hello")
  })

  it("asks before writing outside the roots, then does it once allowed", async () => {
    const target = path.join(outside, "c.ts")

    const asked = await invokeTool(registry, call("write_file", { path: target, content: "x" }), ctx())
    expect(asked.status).toBe("needs-approval")

    const done = await invokeTool(registry, call("write_file", { path: target, content: "x" }), ctx(), {
      outcome: "allow",
    })
    expect(done.status).toBe("ok")
    expect(fs.existsSync(target)).toBe(true)
  })

  it("will not write .env even when a human approves the call", async () => {
    // block answers the policy, not the user; approving cannot unlock it.
    const outcome = await invokeTool(
      registry,
      call("write_file", { path: ".env", content: "SECRET=more" }),
      ctx(),
      { outcome: "allow" },
    )
    expect(outcome.status).toBe("refused")
    expect(fs.readFileSync(path.join(workspace, ".env"), "utf8")).toBe("SECRET=leak\n")
  })

  it("does not create parents when told not to", async () => {
    const outcome = await invokeTool(
      registry,
      call("write_file", { path: "missing/deep/d.ts", content: "x", createParents: false }),
      ctx(),
    )
    expect(outcome.status).toBe("error")
  })
})

describe("guardPath", () => {
  it("throws the typed violation for a denied basename", () => {
    expect(() => guardPath(path.join(workspace, "server.pem"), ctx())).toThrow(PermissionViolation)
  })

  it("does not let a workspace-internal junction launder an outside write", async () => {
    const link = path.join(workspace, "escape-link")
    try {
      fs.symlinkSync(outside, link, "junction")
    } catch {
      // Link creation can still be refused; the containment logic itself is
      // covered by every other test here.
      return
    }

    // The claim worth testing is not about reads - reading outside the
    // workspace is auto by design. It is that resolving through the link lands
    // outside the roots, so a write there cannot pass as a workspace write.
    const outcome = await invokeTool(
      registry,
      call("write_file", { path: "escape-link/laundered.ts", content: "x" }),
      ctx(),
    )

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    expect(outcome.request.reason).toContain("outside the workspace roots")
    expect(fs.existsSync(path.join(outside, "laundered.ts"))).toBe(false)
  })
})
