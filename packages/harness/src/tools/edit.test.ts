import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { AIMessage, ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import { defaultPolicy } from "../permissions/defaults"
import { CoverageLedger, fileSubject } from "../context/coverage"
import { renderForModel } from "../context/offload"
import { ContextStore } from "../context/store"
import { contentHash } from "../context/tokens"
import { editFileTool, readFileTool, writeFileTool } from "./fs"
import { renderOutcome } from "./adapter"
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

/**
 * The second half of the same guard: not *whether* the agent saw the file, but whether
 * the file is still what it saw.
 *
 * These go through the real view - `renderForModel` over the messages a real `read_file`
 * produced - rather than a hand-written coverage map, because the whole mechanism rests
 * on one equality: the hash the view records has to be a hash of the file's text. On the
 * observation's own hash (`tools/fs.ts` used to hand back a JSON envelope) the check
 * refuses *every* write, and a hand-written map cannot see that: it would match whatever
 * hash the test chose. The pass-and-fail pair below is what pins it.
 */
describe("the stale-view refusal", () => {
  const casLedger = new CoverageLedger()
  let viewStore: ContextStore
  let seq = 0

  beforeAll(() => {
    viewStore = ContextStore.fromFilePath(path.join(tmpRoot, "cas-context.sqlite"))
  })

  afterAll(() => {
    viewStore.close()
  })

  function casCtx(threadId: string, who: { conversationId?: string; agentId?: string } = {}): ToolContext {
    return {
      cwd: workspace,
      threadId,
      ...who,
      policy: defaultPolicy([workspace], path.join(tmpRoot, "home")),
      coverage: casLedger,
    }
  }

  /**
   * A miniature of the lead loop: run the call, append what the model saw, let the view
   * re-publish. The re-publish is not decoration - the guard's answer is "what was this
   * agent shown as of the last prompt", and a test that published once at the start would
   * be testing a stale ledger rather than a stale file.
   */
  function transcript(threadId: string, who: { conversationId?: string; agentId?: string } = {}) {
    const scope = casCtx(threadId, who)
    const messages: BaseMessage[] = []

    return {
      async run(name: string, args: Record<string, unknown>) {
        const callId = `${threadId}-${(seq += 1)}`
        const outcome = await invokeTool(registry, { callId, name, args }, scope)

        messages.push(
          new AIMessage({ content: "", tool_calls: [{ id: callId, name, args, type: "tool_call" }] }),
          new ToolMessage({ content: renderOutcome(outcome), tool_call_id: callId, name }),
        )
        casLedger.publish(
          { conversationId: who.conversationId ?? threadId, ...(who.agentId === undefined ? {} : { agentId: who.agentId }) },
          renderForModel(messages, viewStore, {
            threadId: who.conversationId ?? threadId,
            runId: "r-cas",
            cwd: workspace,
            // Nothing is evicted here: these tests are about a file changing under the
            // agent, and eviction would answer the coverage question first.
            thresholdTokens: 100_000,
          }).coverage,
        )

        return outcome
      },
    }
  }

  it("lets through a write of a file nobody touched since the read", async () => {
    seed("l1\nl2\nl3\n")
    const run = transcript("t-cas-clean")

    expect((await run.run("read_file", { path: "src/a.ts" })).status).toBe("ok")
    const written = await run.run("write_file", { path: "src/a.ts", content: "rewritten\n" })

    expect(written.status).toBe("ok")
    expect(fs.readFileSync(target(), "utf8")).toBe("rewritten\n")
  })

  it("refuses the same write once the file changed on disk", async () => {
    seed("l1\nl2\nl3\n")
    const run = transcript("t-cas-stale")
    await run.run("read_file", { path: "src/a.ts" })
    fs.writeFileSync(target(), "l1\n改过了\nl3\n", { encoding: "utf8" })

    const written = await run.run("write_file", { path: "src/a.ts", content: "my version\n" })

    expect(written.status).toBe("error")
    if (written.status !== "error") return
    expect(written.message).toContain("不是它看到的那一份")
    // The point of refusing: the outsider's edit survives the attempt.
    expect(fs.readFileSync(target(), "utf8")).toContain("改过了")
  })

  it("does not call the agent's own overwrite staleness", async () => {
    // Read, write, write again. If the ledger kept the hash of the text it *read*,
    // the second write of a file nobody else touched would be refused, and the
    // guard would be a tax on editing rather than a protection.
    seed("l1\nl2\n")
    const run = transcript("t-cas-self")
    await run.run("read_file", { path: "src/a.ts" })

    expect((await run.run("write_file", { path: "src/a.ts", content: "first\n" })).status).toBe("ok")
    expect((await run.run("write_file", { path: "src/a.ts", content: "second\n" })).status).toBe("ok")
    expect(fs.readFileSync(target(), "utf8")).toBe("second\n")
  })

  it("refuses a write that was refused before, and again after", async () => {
    // A refused write authored nothing, so it must not leave a fresh claim behind -
    // otherwise one failed attempt would unlock the overwrite it just blocked.
    seed("l1\nl2\n")
    const run = transcript("t-cas-refused")
    await run.run("read_file", { path: "src/a.ts" })
    fs.writeFileSync(target(), "l1\n外部改的\n", { encoding: "utf8" })

    expect((await run.run("write_file", { path: "src/a.ts", content: "a\n" })).status).toBe("error")
    expect((await run.run("write_file", { path: "src/a.ts", content: "b\n" })).status).toBe("error")
    expect(fs.readFileSync(target(), "utf8")).toContain("外部改的")
  })

  it("does not call the agent's own edit staleness", async () => {
    // Read, edit one region, then rewrite the file. The edit made the agent's picture
    // current again - it quoted what it changed - so refusing the write here would be the
    // guard taxing ordinary work instead of protecting against an outside edit.
    seed("l1\nl2\nl3\n")
    const run = transcript("t-cas-own-edit")
    await run.run("read_file", { path: "src/a.ts" })
    expect((await run.run("edit_file", { path: "src/a.ts", old_string: "l2", new_string: "L2" })).status).toBe("ok")

    const written = await run.run("write_file", { path: "src/a.ts", content: "final\n" })
    expect(written.status).toBe("ok")
    expect(fs.readFileSync(target(), "utf8")).toBe("final\n")
  })

  it("still refuses an outside change that arrived after the agent's own edit", async () => {
    seed("l1\nl2\nl3\n")
    const run = transcript("t-cas-after-edit")
    await run.run("read_file", { path: "src/a.ts" })
    await run.run("edit_file", { path: "src/a.ts", old_string: "l2", new_string: "L2" })
    fs.writeFileSync(target(), "L2\n用户加的\n", { encoding: "utf8" })

    expect((await run.run("write_file", { path: "src/a.ts", content: "final\n" })).status).toBe("error")
    expect(fs.readFileSync(target(), "utf8")).toContain("用户加的")
  })

  it("says so on the approval card, before a person is asked to approve it", async () => {
    const file = path.join(outside, "cas.ts")
    seed("o1\no2\n", file)
    const run = transcript("t-cas-card")
    await run.run("read_file", { path: file })
    fs.writeFileSync(file, "o1\n被改过了\n", { encoding: "utf8" })

    const outcome = await invokeTool(
      registry,
      call("write_file", { path: file, content: "mine\n" }),
      casCtx("t-cas-card"),
    )

    expect(outcome.status).toBe("needs-approval")
    if (outcome.status !== "needs-approval") return
    expect(outcome.request.preview).toContain("不是它看到的那一份")
  })

  it("re-reads clear the refusal", async () => {
    // The refusal has to be escapable by the action it names, or the file becomes
    // unwritable for the rest of the session.
    seed("l1\nl2\n")
    const run = transcript("t-cas-reread")
    await run.run("read_file", { path: "src/a.ts" })
    fs.writeFileSync(target(), "l1\n新内容\nl3\nl4\n", { encoding: "utf8" })
    expect((await run.run("write_file", { path: "src/a.ts", content: "x\n" })).status).toBe("error")

    await run.run("read_file", { path: "src/a.ts" })
    expect((await run.run("write_file", { path: "src/a.ts", content: "y\n" })).status).toBe("ok")
    expect(fs.readFileSync(target(), "utf8")).toBe("y\n")
  })

  it("judges each agent by its own view, not the conversation's", async () => {
    // The lead's read cannot license an expert's overwrite, and an expert's partial
    // view cannot block the lead's. Both halves matter: a ledger keyed only by
    // conversation would fail the first, and one that mixed the two ids would fail
    // the second by refusing a write the lead is entitled to make.
    seed("l1\nl2\nl3\nl4\n")
    const partial = new Map([[fileSubject(target()), { whole: false, windows: ["2-3"], seenHash: contentHash("l2\nl3") }]])

    casLedger.publish({ conversationId: "t-cas-agents" }, new Map())
    casLedger.publish({ conversationId: "t-cas-agents", agentId: "terra" }, partial)

    const expert = await invokeTool(
      registry,
      call("write_file", { path: "src/a.ts", content: "expert\n" }),
      casCtx("t-cas-agents#terra", { conversationId: "t-cas-agents", agentId: "terra" }),
    )
    expect(expert.status).toBe("error")

    const lead = await invokeTool(
      registry,
      call("write_file", { path: "src/a.ts", content: "lead\n" }),
      casCtx("t-cas-agents"),
    )
    expect(lead.status).toBe("ok")
  })
})

