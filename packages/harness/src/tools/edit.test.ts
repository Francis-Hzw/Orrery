import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { defaultPolicy } from "../permissions/defaults"
import { CoverageLedger, fileSubject } from "../context/coverage"
import { editFileTool, readFileTool, writeFileTool } from "./fs"
import { invokeTool, ToolRegistry, type ToolContext, type ToolDefinition } from "./registry"

let tmpRoot: string
let workspace: string
let outside: string
let registry: ToolRegistry

function ctx(roots: string[] = [workspace]): ToolContext {
  return { cwd: workspace, policy: defaultPolicy(roots, path.join(tmpRoot, "home")) }
}

const target = () => path.join(workspace, "src", "a.ts")

/** Written fresh per describe so no test inherits another's edit. */
function seed(content: string, file = target()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, { encoding: "utf8" })
}

function call(name: string, args: Record<string, unknown>) {
  return { callId: "c1", name, args }
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-edit-")))
  workspace = path.join(tmpRoot, "proj")
  outside = path.join(tmpRoot, "elsewhere")
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
  fs.mkdirSync(outside, { recursive: true })

  registry = new ToolRegistry([readFileTool, writeFileTool, editFileTool])
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

function listed(dir: string): string[] {
  // Only the litter matters: the directory also holds fixtures from other tests.
  return fs.readdirSync(dir).filter((name) => name.includes(".orrery-") || name.endsWith(".tmp"))
}

describe("edit_file", () => {
  it("changes only the quoted region", async () => {
    seed("l1\nl2\nl3\nl4\n")

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: "src/a.ts", old_string: "l2\nl3", new_string: "L2+3" }),
      ctx(),
    )

    expect(outcome.status).toBe("ok")
    expect(fs.readFileSync(target(), "utf8")).toBe("l1\nL2+3\nl4\n")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ replacements: 1, changed: true })
  })

  it("refuses a quote that is not in the file, and leaves the file alone", async () => {
    seed("l1\nl2\nl3\nl4\n")

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: "src/a.ts", old_string: "l2\nl9", new_string: "x" }),
      ctx(),
    )

    expect(outcome.status).toBe("error")
    if (outcome.status !== "error") return
    // The point of the failure is what the agent does next, so it names the fix.
    expect(outcome.message).toContain("read_file")
    expect(fs.readFileSync(target(), "utf8")).toBe("l1\nl2\nl3\nl4\n")
  })

  it("refuses an ambiguous quote rather than guessing which one", async () => {
    seed("dup\nkeep\ndup\n")

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: "src/a.ts", old_string: "dup", new_string: "new" }),
      ctx(),
    )

    expect(outcome.status).toBe("error")
    if (outcome.status !== "error") return
    expect(outcome.message).toContain("2 次")
    expect(outcome.message).toContain("allow_multiple")
    expect(fs.readFileSync(target(), "utf8")).toBe("dup\nkeep\ndup\n")
  })

  it("replaces every occurrence when told to", async () => {
    seed("dup\nkeep\ndup\n")

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: "src/a.ts", old_string: "dup", new_string: "new", allow_multiple: true }),
      ctx(),
    )

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ replacements: 2 })
    expect(fs.readFileSync(target(), "utf8")).toBe("new\nkeep\nnew\n")
  })

  it("matches an LF quote against a CRLF file and keeps the file's own endings", async () => {
    // This repo checks out CRLF while the model quotes LF. An exact match on the
    // bytes would report "not found" for text the agent is looking straight at.
    seed("l1\r\nl2\r\nl3\r\n")

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: "src/a.ts", old_string: "l2", new_string: "x\ny" }),
      ctx(),
    )

    expect(outcome.status).toBe("ok")
    expect(fs.readFileSync(target(), "utf8")).toBe("l1\r\nx\r\ny\r\nl3\r\n")
  })

  it("inserts a dollar pattern literally instead of expanding it", async () => {
    seed("call(a)\n")

    await invokeTool(
      registry,
      call("edit_file", { path: "src/a.ts", old_string: "call(a)", new_string: "$& and $1" }),
      ctx(),
    )

    // String.replace would have written "call(a) and " here, silently eating the
    // text the model asked for.
    expect(fs.readFileSync(target(), "utf8")).toBe("$& and $1\n")
  })

  it("reports no change instead of rewriting the file", async () => {
    seed("same\n")
    const before = fs.statSync(target()).mtimeMs

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: "src/a.ts", old_string: "same", new_string: "same" }),
      ctx(),
    )

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ changed: false, bytesWritten: 0, replacements: 1 })
    expect(fs.statSync(target()).mtimeMs).toBe(before)
  })

  it("refuses to edit a binary file", async () => {
    const bin = path.join(workspace, "src", "blob.bin")
    fs.writeFileSync(bin, Buffer.from([0x89, 0x50, 0x00, 0x01]))

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: "src/blob.bin", old_string: "P", new_string: "Q" }),
      ctx(),
    )

    expect(outcome.status).toBe("error")
    if (outcome.status !== "error") return
    expect(outcome.message).toContain("binary")
  })

  it("leaves no temporary file behind, which is what the rename is for", async () => {
    seed("l1\n")

    await invokeTool(registry, call("edit_file", { path: "src/a.ts", old_string: "l1", new_string: "l2" }), ctx())

    expect(listed(path.dirname(target()))).toEqual([])
  })

  it("cleans up after a write that could not land", async () => {
    // Renaming onto a directory fails the same way an out-of-disk or a locked
    // target does, and it is the only failure of that kind I can raise on
    // purpose. The target must be untouched and the temp file must not survive.
    const dir = path.join(workspace, "src", "adir")
    fs.mkdirSync(path.join(dir), { recursive: true })
    fs.writeFileSync(path.join(dir, "keep.txt"), "keep\n")

    const outcome = await invokeTool(registry, call("write_file", { path: "src/adir", content: "x" }), ctx())

    expect(outcome.status).toBe("error")
    expect(listed(path.join(workspace, "src"))).toEqual([])
    expect(fs.readFileSync(path.join(dir, "keep.txt"), "utf8")).toBe("keep\n")
  })

  it("is auto inside the workspace and asks outside it", async () => {
    seed("l1\n")
    seed("l1\n", path.join(outside, "b.ts"))

    const inside = await invokeTool(
      registry,
      call("edit_file", { path: "src/a.ts", old_string: "l1", new_string: "l2" }),
      ctx(),
    )
    expect(inside.status).toBe("ok")

    const escaped = await invokeTool(
      registry,
      call("edit_file", { path: path.join(outside, "b.ts"), old_string: "l1", new_string: "l2" }),
      ctx(),
    )
    expect(escaped.status).toBe("needs-approval")
  })
})

describe("approval previews", () => {
  it("carries the diff of the edit into the request, not just its arguments", async () => {
    seed("head\nl2\ntail\n", path.join(outside, "c.ts"))

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: path.join(outside, "c.ts"), old_string: "l2", new_string: "changed" }),
      ctx(),
    )

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    expect(outcome.request.preview).toContain("-l2")
    expect(outcome.request.preview).toContain("+changed")
    // Context is what makes it readable: the person should not have to open the
    // file to know which `l2` this is.
    expect(outcome.request.preview).toContain(" head")
    expect(outcome.request.preview).toContain(" tail")
  })

  it("says a quote that cannot match, instead of approving a silent no-op", async () => {
    seed("head\nl2\ntail\n", path.join(outside, "d.ts"))

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: path.join(outside, "d.ts"), old_string: "not-there", new_string: "x" }),
      ctx(),
    )

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    expect(outcome.request.preview).toContain("不会改动任何内容")
  })

  it("distinguishes creating a file from replacing one", async () => {
    const fresh = path.join(outside, "new.ts")

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: fresh, content: "a\nb\n" }),
      ctx(),
    )

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    expect(outcome.request.preview).toContain("新建")
    expect(fs.existsSync(fresh)).toBe(false)
  })

  it("shows what a whole-file write would replace", async () => {
    seed("keep\ndrop\n", path.join(outside, "e.ts"))

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: path.join(outside, "e.ts"), content: "keep\nnew\n" }),
      ctx(),
    )

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    expect(outcome.request.preview).toContain("-drop")
    expect(outcome.request.preview).toContain("+new")
    expect(outcome.request.preview).toContain(" keep")
  })

  it("is not computed when nobody is being asked", async () => {
    seed("l1\n")

    const outcome = await invokeTool(
      registry,
      call("edit_file", { path: "src/a.ts", old_string: "l1", new_string: "l2" }),
      ctx(),
    )

    // An auto call runs, so a preview would be work spent on a question no one
    // is asking - and reading the file twice per edit is not free.
    expect(outcome.status).toBe("ok")
  })

  it("still asks the question when the preview itself fails", async () => {
    const broken: ToolDefinition = {
      name: "broken",
      description: "asks, and cannot describe itself",
      parameters: z.object({}),
      risk: { name: "broken", floor: "execute" },
      async preview() {
        throw new Error("preview exploded")
      },
      async execute() {
        return "ran"
      },
    }
    const brokenRegistry = new ToolRegistry([broken])

    const outcome = await invokeTool(brokenRegistry, call("broken", {}), ctx())

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    // A tool bug must not become an approval card with nothing on it, and must
    // not stop the question from being asked at all.
    expect(outcome.request.preview).toContain("无法预览：preview exploded")
  })

  it("refuses to overwrite a binary file with text", async () => {
    const bin = path.join(outside, "blob2.bin")
    fs.writeFileSync(bin, Buffer.from([0x89, 0x50, 0x00, 0x01]))

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: bin, content: "now text" }),
      ctx(),
    )

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    expect(outcome.request.preview).toContain("二进制")

    // The answer goes in as `approved`, which is how the adapter feeds it back
    // after interrupting - and it is re-assessed rather than trusted.
    const executed = await invokeTool(
      registry,
      call("write_file", { path: bin, content: "now text" }),
      ctx(),
      { outcome: "allow" },
    )

    expect(executed.status).toBe("error")
    expect(fs.readFileSync(bin).includes(0)).toBe(true)
  })

  it("reports whether a write replaced something, and how much", async () => {
    seed("one\n")

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: "src/a.ts", content: "two\nthree\n" }),
      ctx(),
    )

    expect(outcome.status).toBe("ok")
    if (outcome.status !== "ok") return
    expect(outcome.data).toMatchObject({ replaced: true })
    expect((outcome.data as { diff: string }).diff).toContain("-one")
    expect((outcome.data as { diff: string }).diff).toContain("+three")
    expect(listed(path.dirname(target()))).toEqual([])
  })
})

describe("the whole-file write guard", () => {
  const ledger = new CoverageLedger()
  const subject = () => fileSubject(path.join(workspace, "src", "a.ts"))

  /** `null` threadId means the call arrived without one, which is its own case. */
  function guarded(other: CoverageLedger = ledger, threadId: string | null = "t-guard"): ToolContext {
    return {
      cwd: workspace,
      ...(threadId === null ? {} : { threadId }),
      policy: defaultPolicy([workspace], path.join(tmpRoot, "home")),
      coverage: other,
    }
  }

  it("refuses an overwrite built from a window", async () => {
    seed("l1\nl2\nl3\nl4\nl5\n")
    ledger.publish({ conversationId: "t-guard" }, new Map([[subject(), { whole: false, windows: ["2-3"] }]]))

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: "src/a.ts", content: "only what I saw\n" }),
      guarded(),
    )

    expect(outcome.status).toBe("error")
    if (outcome.status !== "error") return
    // The message has to name what is missing and what to do instead, or the
    // agent retries the same call with a shrug.
    expect(outcome.message).toContain("2-3")
    expect(outcome.message).toContain("edit_file")
    expect(fs.readFileSync(target(), "utf8")).toBe("l1\nl2\nl3\nl4\nl5\n")
  })

  it("allows the same write once the whole file has been read", async () => {
    seed("l1\nl2\n")
    ledger.publish({ conversationId: "t-guard" }, new Map([[subject(), { whole: true, windows: ["1-2"] }]]))

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: "src/a.ts", content: "rewritten\n" }),
      guarded(),
    )

    expect(outcome.status).toBe("ok")
    expect(fs.readFileSync(target(), "utf8")).toBe("rewritten\n")
  })

  it("stays out of the way when this process has built no prompt for the thread", async () => {
    // After a restart the ledger is empty while the agent's memory is not - it
    // reads it straight out of the checkpoint. Refusing every write until it
    // re-reads everything would be the worse failure.
    seed("l1\n")

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: "src/a.ts", content: "rewritten\n" }),
      guarded(new CoverageLedger()),
    )

    expect(outcome.status).toBe("ok")
  })

  it("does not guard a file that is not there to overwrite", async () => {
    // Read it, then have it disappear: there is no content left to lose, and a
    // guard that fires here refuses the very write it exists to make safe.
    fs.rmSync(target(), { force: true })
    ledger.publish({ conversationId: "t-guard" }, new Map([[subject(), { whole: false, windows: ["1-2"] }]]))

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: "src/a.ts", content: "brand new\n" }),
      guarded(),
    )

    expect(outcome.status).toBe("ok")
    expect(fs.existsSync(target())).toBe(true)
  })

  it("says so on the approval card, before a person is asked to approve it", async () => {
    seed("l1\n", path.join(outside, "g.ts"))
    ledger.publish(
      { conversationId: "t-guard" },
      new Map([[fileSubject(path.join(outside, "g.ts")), { whole: false, windows: ["1-1"] }]]),
    )

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: path.join(outside, "g.ts"), content: "new\n" }),
      guarded(),
    )

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    // Approving and then watching it fail is the worst shape of a guard: the
    // human said yes to something that was never going to run.
    expect(outcome.request.preview).toContain("它手上只有")
  })

  it("does not guess a thread when the call has no thread id", async () => {
    seed("l1\nl2\n")
    ledger.publish({ conversationId: "t-guard" }, new Map([[subject(), { whole: false, windows: ["1-1"] }]]))

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: "src/a.ts", content: "x\n" }),
      guarded(ledger, null),
    )

    expect(outcome.status).toBe("ok")
  })
})
