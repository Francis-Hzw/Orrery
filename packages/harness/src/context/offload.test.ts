import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import { DEFAULT_THRESHOLD, renderForModel, textContent } from "./offload"
import { contentHash } from "./tokens"
import { fileSubject } from "./coverage"
import { ContextStore } from "./store"

let tmpRoot: string
let cwd: string
let store: ContextStore

const BIG = "line of code that is long enough to matter\n".repeat(60)
const SMALL = "short\n"

let counter = 0

function turn(tool: string, args: Record<string, unknown>, body: string): BaseMessage[] {
  counter += 1
  const callId = `call-${counter}`
  return [
    new AIMessage({ content: "", tool_calls: [{ name: tool, args, id: callId, type: "tool_call" }] }),
    new ToolMessage({ content: body, tool_call_id: callId, name: tool }),
  ]
}

function render(messages: BaseMessage[], overrides: Partial<Parameters<typeof renderForModel>[2]> = {}) {
  return renderForModel(messages, store, {
    threadId: "thread-test",
    runId: "run-test",
    cwd,
    thresholdTokens: 40,
    liveWindow: 0,
    ...overrides,
  })
}

function contentAt(messages: BaseMessage[], index: number): string {
  return String((messages[index] as ToolMessage).content)
}

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-offload-")))
  cwd = path.join(tmpRoot, "proj")
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true })
  store = ContextStore.fromFilePath(path.join(tmpRoot, "context.sqlite"))


})

afterAll(() => {
  store.close()
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("renderForModel", () => {
  it("uses the measured 512-token default while preserving the three-result live window", () => {
    expect(DEFAULT_THRESHOLD).toBe(512)
    const body = "x".repeat(2_100) // 525 estimated tokens: eligible at 512, below the former 1,500.
    const messages = [
      ...turn("shell", { command: "step-1" }, body),
      ...turn("shell", { command: "step-2" }, body),
      ...turn("shell", { command: "step-3" }, body),
      ...turn("shell", { command: "step-4" }, body),
    ]
    const checkpoint = JSON.stringify(messages)
    const report = renderForModel(messages, store, {
      threadId: "thread-default-policy", runId: "run-default-policy", cwd,
    })

    expect(report.replaced).toBe(1)
    expect(report.tokensSaved).toBe(525)
    expect(contentAt(report.messages, 1)).toContain("[offloaded #")
    expect(contentAt(report.messages, 3)).toBe(body)
    expect(contentAt(report.messages, 5)).toBe(body)
    expect(contentAt(report.messages, 7)).toBe(body)
    expect(JSON.stringify(messages)).toBe(checkpoint)
    expect(report.blindWrites).toBe(0)
  })

  it("leaves small results alone", () => {
    const messages = [new HumanMessage("go"), ...turn("read_file", { path: "src/a.ts" }, SMALL)]
    const report = render(messages)

    expect(report.replaced).toBe(0)
    expect(report.messages).toBe(messages)
  })

  it("offloads superseded reads and keeps the newest view verbatim", () => {
    const messages = [
      ...turn("read_file", { path: "src/same.ts" }, BIG),
      ...turn("read_file", { path: "src/same.ts" }, BIG),
      ...turn("read_file", { path: "src/same.ts" }, BIG),
    ]
    const report = render(messages)

    // Two messages replaced, but only one conclusion stored: they are the same
    // bytes. The two numbers differ on purpose.
    expect(report.replaced).toBe(2)
    expect(report.offloaded).toBe(1)
    expect(contentAt(report.messages, 1)).toContain("[已去重 #")
    expect(contentAt(report.messages, 5)).toBe(BIG)
  })

  it("does not offer a fetch for a repeat whose copy is still in view", () => {
    // The whole point of detecting the repeat: the second read adds nothing,
    // because protection kept an identical body verbatim. A marker worded as a
    // loss invites the model to spend a round trip reading what it can already
    // see, which is the waste this was supposed to remove.
    const messages = [
      ...turn("read_file", { path: "src/held-twice.ts" }, BIG),
      ...turn("read_file", { path: "src/held-twice.ts" }, BIG),
    ]
    const handle = contentAt(render(messages).messages, 1)

    expect(handle).toContain("read_file")
    expect(handle).toContain("src/held-twice.ts")
    expect(handle).not.toContain("read_conclusion(")
    expect(handle).not.toContain("不持有")
  })

  it("says the content is gone only when no identical copy survives", () => {
    // Same two reads, but with protection off and no live window both bodies
    // leave the view, so nothing identical is left to hold and the loss marker
    // is the true statement.
    const before = store.count("thread-test")
    const messages = [
      ...turn("read_file", { path: "src/gone.ts" }, BIG),
      ...turn("read_file", { path: "src/gone.ts" }, BIG),
    ]
    const report = render(messages, { protectNewestPerSubject: false, liveWindow: 0 })
    const first = contentAt(report.messages, 1)
    const second = contentAt(report.messages, 3)

    expect(first).toContain("[offloaded #")
    expect(first).toContain("你当前不持有它")
    expect(second).toContain("read_conclusion(")
    // Two markers, one stored body: they have to name the same id.
    expect(first.match(/#([0-9a-f-]+)/)?.[1]).toBe(second.match(/#([0-9a-f-]+)/)?.[1])
    expect(store.count("thread-test")).toBe(before + 1)
  })

  it("offloads an earlier window of a file but names the exact window in the handle", () => {
    // The first half does get offloaded: the newest view of the file stays, and
    // protection is per subject, not per window. What makes this safe rather
    // than lossy is that the handle states which range was dropped, so the
    // re-fetch is precise instead of a guess.
    const messages = [
      ...turn("read_file", { path: "src/two.ts", offset: 0, limit: 100 }, BIG),
      ...turn("read_file", { path: "src/two.ts", offset: 100, limit: 100 }, BIG),
    ]
    const report = render(messages)

    expect(report.replaced).toBe(1)
    expect(contentAt(report.messages, 1)).toContain("offset=0")
    expect(contentAt(report.messages, 3)).toBe(BIG)
  })

  it("counts the live window in tool results, not in message slots", () => {
    // One of these two is live, and the newest result sits at message index 3 -
    // not at index 1. Comparing the window against a message index would read
    // "1" as "everything from index 1 on" and offload nothing at all.
    const messages = [
      ...turn("read_file", { path: "src/unit.ts" }, BIG),
      ...turn("read_file", { path: "src/unit.ts" }, BIG),
    ]
    const report = render(messages, { liveWindow: 1, protectNewestPerSubject: false })

    expect(report.replaced).toBe(1)
    expect(contentAt(report.messages, 1).startsWith("[已去重 #")).toBe(true)
    expect(contentAt(report.messages, 3)).toBe(BIG)
  })

  it("never offloads inside the live window", () => {
    const messages = [
      ...turn("read_file", { path: "src/warm.ts" }, BIG),
      ...turn("read_file", { path: "src/warm.ts" }, BIG),
    ]
    const report = render(messages, { liveWindow: 2 })

    expect(report.replaced).toBe(0)
  })

  it("names the tool and its arguments in both markers", () => {
    // "have I already read this file" is answered by the argument, not by a
    // summary - which is the whole duplicate-work fix. It has to hold for the
    // duplicate marker too, since that is the one a repeat read leaves behind.
    const duplicate = contentAt(
      render([
        ...turn("read_file", { path: "src/named.ts" }, BIG),
        ...turn("read_file", { path: "src/named.ts" }, BIG),
      ]).messages,
      1,
    )
    const lost = contentAt(
      render([...turn("read_file", { path: "src/lost.ts" }, BIG)], {
        protectNewestPerSubject: false,
        liveWindow: 0,
      }).messages,
      1,
    )

    for (const marker of [duplicate, lost]) {
      expect(marker).toContain("read_file")
      expect(marker).toContain("path=")
      expect(marker).toMatch(/src\/(named|lost)\.ts/)
    }
    expect(duplicate).toContain("[已去重 #")
    expect(lost).toContain("[offloaded #")
  })

  it("keeps the tool_call_id pairing intact", () => {
    const messages = [
      ...turn("read_file", { path: "src/pair.ts" }, BIG),
      ...turn("read_file", { path: "src/pair.ts" }, BIG),
    ]
    const original = messages[1] as ToolMessage
    const replaced = render(messages).messages[1] as ToolMessage

    expect(replaced.tool_call_id).toBe(original.tool_call_id)
    expect(replaced.name).toBe(original.name)
    expect(replaced).toBeInstanceOf(ToolMessage)
  })

  it("does not mutate the messages it was given", () => {
    // The hard rule. Offload shapes the model request only; rewriting state
    // would make checkpoint replay differ from the run that was recorded.
    const messages = [
      ...turn("read_file", { path: "src/pure.ts" }, BIG),
      ...turn("read_file", { path: "src/pure.ts" }, BIG),
    ]
    const before = contentAt(messages, 1)

    render(messages)

    expect(contentAt(messages, 1)).toBe(before)
  })

  it("is idempotent: same handle on re-render, no second conclusion", () => {
    const messages = [
      ...turn("read_file", { path: "src/idem.ts" }, BIG),
      ...turn("read_file", { path: "src/idem.ts" }, BIG),
    ]

    const stored = store.count("thread-test")
    const first = render(messages)
    const second = render(messages)

    expect(first.replaced).toBe(1)
    expect(second.replaced).toBe(1)
    expect(first.offloaded).toBe(1)
    expect(second.offloaded).toBe(0)
    expect(contentAt(second.messages, 1)).toBe(contentAt(first.messages, 1))
    expect(store.count("thread-test")).toBe(stored + 1)
  })

  it("counts a re-read of unchanged bytes as a duplicate observation", () => {
    const messages = [
      ...turn("read_file", { path: "src/dup.ts" }, BIG),
      ...turn("read_file", { path: "src/dup.ts" }, BIG),
      ...turn("read_file", { path: "src/dup.ts" }, BIG),
    ]
    expect(render(messages).duplicates).toBeGreaterThan(0)
  })

  it("does not call a changed file a duplicate", () => {
    const messages = [
      ...turn("read_file", { path: "src/changed.ts" }, BIG),
      ...turn("read_file", { path: "src/changed.ts" }, `${BIG}\n// edited`),
      ...turn("read_file", { path: "src/changed.ts" }, `${BIG}\n// edited again`),
    ]
    expect(render(messages).duplicates).toBe(0)
  })

  it("treats a path and its non-canonical twin as one resource", () => {
    const messages = [
      ...turn("read_file", { path: "src/../src/twin.ts" }, BIG),
      ...turn("read_file", { path: "src/twin.ts" }, BIG),
    ]
    const report = render(messages)

    expect(report.replaced).toBe(1)
    expect(report.duplicates).toBe(1)
  })

  it("flags writing a file whose only view was offloaded, when protection is off", () => {
    const messages = [
      ...turn("read_file", { path: "src/blind.ts" }, BIG),
      ...turn("read_file", { path: "src/other.ts" }, BIG),
      ...turn("write_file", { path: "src/blind.ts", content: "new" }, SMALL),
    ]
    const report = render(messages, { protectNewestPerSubject: false })

    // Both oversized reads leave the view: that is what "protection off, live
    // window zero" means. What this test is about is the consequence - the
    // agent is asked to write a file it can no longer see.
    expect(report.replaced).toBe(2)
    expect(contentAt(report.messages, 1)).toContain("[offloaded #")
    expect(report.blindWrites).toBe(1)
  })

  it("does not flag a write while a live read of that file is in view", () => {
    const messages = [
      ...turn("read_file", { path: "src/held.ts" }, BIG),
      ...turn("read_file", { path: "src/held.ts" }, BIG),
      ...turn("write_file", { path: "src/held.ts", content: "new" }, SMALL),
    ]
    // No live window: the only thing that keeps the second read verbatim is that
    // it is the newest *view* of the file. A write must not count as one, or
    // protection would be decided by the very call being checked.
    const report = render(messages, { liveWindow: 0 })

    expect(contentAt(report.messages, 3)).toBe(BIG)
    expect(report.blindWrites).toBe(0)
  })

  it("does not flag writing a brand new file", () => {
    const messages = [...turn("write_file", { path: "src/fresh.ts", content: "hello" }, SMALL)]
    expect(render(messages, { protectNewestPerSubject: false }).blindWrites).toBe(0)
  })

  it("never offloads a dereference result", () => {
    // With protection off and no live window, this is the only thing standing
    // between the agent and a loop: it pays a round trip to open a handle and
    // the answer is immediately turned back into a handle.
    const stored = store.upsert({
      threadId: "thread-test",
      producer: "lead",
      kind: "tool-result",
      title: "read_file src/pinned.ts",
      summary: "s",
      body: BIG,
      tool: "read_file",
      resourceKey: "file:/pinned.ts:0-all",
      subject: "file:/pinned.ts",
      contentHash: "hash-pinned",
      tokensBody: 10,
    })

    const messages = [...turn("read_conclusion", { id: stored.id }, BIG)]
    const report = render(messages, {
      protectNewestPerSubject: false,
      liveWindow: 0,
    })

    expect(report.replaced).toBe(0)
    expect(contentAt(report.messages, 1)).toBe(BIG)
    const pressured = render(messages, { protectNewestPerSubject: false, liveWindow: 0, maxViewTokens: 1 })
    expect(pressured.replaced).toBe(0)
    expect(contentAt(pressured.messages, 1)).toBe(BIG)
  })

  it("keeps every dereferenced file live, not just the most recent one", () => {
    /*
     * Two handles opened for two different files. If a dereference invented its
     * own identity they would share one subject ("tool:read_conclusion") and the
     * older one would be offloaded straight back out again - the agent pays to
     * re-read, then loses it. Borrowing the stored subject means each file keeps
     * its own live view, and no second copy of the body is written.
     */
    const a = store.upsert({
      threadId: "thread-test",
      producer: "lead",
      kind: "tool-result",
      title: "read_file src/a.ts",
      summary: "s",
      body: BIG,
      tool: "read_file",
      resourceKey: "file:/a.ts:0-all",
      subject: "file:/a.ts",
      contentHash: "hash-a",
      tokensBody: 10,
    })
    const b = store.upsert({
      threadId: "thread-test",
      producer: "lead",
      kind: "tool-result",
      title: "read_file src/b.ts",
      summary: "s",
      body: BIG,
      tool: "read_file",
      resourceKey: "file:/b.ts:0-all",
      subject: "file:/b.ts",
      contentHash: "hash-b",
      tokensBody: 10,
    })
    const before = store.count("thread-test")

    const report = render(
      [...turn("read_conclusion", { id: a.id }, BIG), ...turn("read_conclusion", { id: b.id }, BIG)],
      { liveWindow: 0 },
    )

    expect(report.replaced).toBe(0)
    expect(contentAt(report.messages, 1)).toBe(BIG)
    expect(store.count("thread-test")).toBe(before)
  })

  it("summarises the file, not the JSON envelope around it", () => {
    // read_file returns {path, content, ...} and the envelope escapes every
    // newline. Counting lines in it reported "1 行" for an 81 line file, and the
    // handle is the only thing the agent has to decide whether to reopen.
    const content = Array.from({ length: 81 }, (_, i) => `line ${i} of the file`).join("\n")
    const envelope = JSON.stringify({ path: "src/envelope.ts", content, totalLines: 81, truncated: false })
    const messages = [
      ...turn("read_file", { path: "src/envelope.ts" }, envelope),
      ...turn("read_file", { path: "src/envelope.ts" }, envelope),
    ]

    const handle = contentAt(render(messages).messages, 1)

    expect(handle).toContain("正文约 81 行")
    expect(handle).toContain("line 0 of the file")
  })

  it("names the entries still waiting for judgement, then stops once they are written", () => {
    // The view cannot summarise - it has no business calling a model - so it
    // reports what is still a byte count and lets the runtime spend the call.
    const messages = [
      ...turn("read_file", { path: "src/pending.ts" }, BIG),
      ...turn("read_file", { path: "src/pending.ts" }, BIG),
    ]

    const first = render(messages)
    expect(first.distillPending).toHaveLength(1)

    const id = contentAt(first.messages, 1).match(/#([0-9a-f-]+)/)?.[1] as string
    store.distill("thread-test", id, {
      summary: "配置里读出的超时是 30 秒，重试两次；没有环境变量覆盖时不会改。",
      reReadCondition: "要改超时或重试次数时",
    })

    const second = render(messages)
    expect(second.distillPending).toHaveLength(0)
    const handle = contentAt(second.messages, 1)
    // The improvement reaches the model without anything rewriting the message.
    expect(handle).toContain("30 秒")
    expect(handle).toContain("何时值得重开：要改超时或重试次数时")
    expect(handle).not.toContain("正文约")
  })

  it("counts dereferences when read_conclusion results appear", () => {
    const stored = store.upsert({
      threadId: "thread-test",
      producer: "lead",
      kind: "tool-result",
      title: "read_file src/x.ts",
      summary: "s",
      body: BIG,
      tool: "read_file",
      resourceKey: "file:/x.ts:0-all",
      subject: "file:/x.ts",
      contentHash: "abc",
      tokensBody: 10,
    })

    const report = render([...turn("read_conclusion", { id: stored.id }, BIG)])

    expect(report.dereferences).toBe(1)
    expect(store.stats("thread-test").dereferences).toBeGreaterThanOrEqual(1)
  })
})

describe("the coverage handed to the write guard", () => {
  const subject = (rel: string) => fileSubject(path.join(cwd, rel))

  /** Exactly what read_file returns, because the guard reads that account. */
  const envelope = (rel: string, fromLine: number, toLine: number, totalLines: number, content: string) =>
    JSON.stringify({
      path: path.join(cwd, rel),
      content,
      fromLine,
      toLine,
      totalLines,
      truncated: toLine < totalLines,
    })

  /** Nothing offloaded, so these tests are about coverage and not about the marker. */
  const shown = (messages: BaseMessage[]) => render(messages, { thresholdTokens: 100_000 })

  it("reports a read that returned every line as whole", () => {
    const report = shown([...turn("read_file", { path: "src/full.ts" }, envelope("src/full.ts", 1, 5, 5, SMALL))])

    expect(report.coverage.get(subject("src/full.ts"))).toMatchObject({ whole: true, windows: ["1-5"] })
  })

  it("does not report a window as whole, and keeps the window it saw", () => {
    const report = shown(
      [...turn("read_file", { path: "src/part.ts", offset: 1, limit: 2 }, envelope("src/part.ts", 2, 3, 9, "l2\nl3"))],
    )

    expect(report.coverage.get(subject("src/part.ts"))).toMatchObject({ whole: false, windows: ["2-3"] })
  })

  it("trusts the result rather than the arguments", () => {
    // The dangerous shape is the one with nothing to see in the arguments: a
    // plain read of a 9000 line file asks for no limit, gets the default 2000,
    // and says `truncated: true`. Judged from the arguments that is a whole file
    // and the overwrite is allowed; judged from the result it is two ninths.
    const report = shown(
      [...turn("read_file", { path: "src/long.ts" }, envelope("src/long.ts", 1, 2000, 9000, SMALL))],
    )

    expect(report.coverage.get(subject("src/long.ts"))?.whole).toBe(false)
    expect(report.coverage.get(subject("src/long.ts"))?.windows).toEqual(["1-2000"])
  })

  it("keeps two windows of one file and still not as the whole file", () => {
    const report = shown([
      ...turn(
        "read_file",
        { path: "src/halves.ts", offset: 0, limit: 50 },
        envelope("src/halves.ts", 1, 50, 100, SMALL),
      ),
      ...turn(
        "read_file",
        { path: "src/halves.ts", offset: 50, limit: 50 },
        envelope("src/halves.ts", 51, 100, 100, SMALL),
      ),
    ])

    expect(report.coverage.get(subject("src/halves.ts"))).toMatchObject({
      whole: false,
      windows: ["1-50", "51-100"],
    })
  })

  it("restores whole coverage when an offloaded read is reopened", () => {
    /*
     * The answer can only come from the dereference here: the original read is
     * dropped from this view on purpose. A guard that counted only read_file
     * results would refuse a write the agent has every right to make, having
     * just paid a round trip to get the bytes back.
     */
    const body = envelope("src/dropped.ts", 1, 900, 900, BIG)
    const stored = store.upsert({
      threadId: "thread-test",
      producer: "lead",
      kind: "tool-result",
      title: "read_file src/dropped.ts",
      summary: "900 行",
      body,
      tool: "read_file",
      resourceKey: `${subject("src/dropped.ts")}:0-all`,
      subject: subject("src/dropped.ts"),
      contentHash: "dropped-hash",
      tokensBody: 900,
    })

    const report = render(
      [
        ...turn("read_file", { path: "src/dropped.ts" }, body),
        ...turn(
          "read_conclusion",
          { id: stored.id },
          JSON.stringify({ id: stored.id, producedBy: "read_file", body, tokensBody: 900 }),
        ),
      ],
      { protectNewestPerSubject: false, liveWindow: 1 },
    )

    expect(report.replaced).toBe(1)
    expect(report.coverage.get(subject("src/dropped.ts"))).toMatchObject({ whole: true, windows: ["1-900"] })
  })

  it("says nothing about a file the view never saw", () => {
    // Silence is the right answer, not whole: false. After a restart the ledger
    // is empty, and refusing every write until the agent re-reads everything
    // would be a worse failure than the overwrite being guarded.
    const report = shown([...turn("read_file", { path: "src/seen.ts" }, SMALL)])

    expect(report.coverage.has(subject("src/unseen.ts"))).toBe(false)
  })

  it("does not treat a write that never ran as a view of the file", () => {
    // Every failure shape `renderOutcome` produces is prose, so none of them can
    // claim authorship. Crediting a refused write would hand the next overwrite a
    // clean freshness check on bytes that never reached the disk.
    for (const body of [
      JSON.stringify({ path: "x" }),
      JSON.stringify({ path: "x", bytesWritten: 10 }),
      "NEEDS_APPROVAL write_file | level=workspace-write",
      "REFUSED write_file: policy",
      "DENIED write_file: user denied this call",
      "ERROR write_file: EPERM",
    ]) {
      const report = shown([...turn("write_file", { path: "src/authored.ts", content: "brand new\n" }, body)])

      expect(report.coverage.has(subject("src/authored.ts"))).toBe(false)
    }
  })

  it("records a completed write as the whole file the agent just authored", () => {
    // It wrote every byte, so from this moment it holds the file even if it only
    // ever read a window - and the hash of what it sent is what the next read of
    // the same file must match.
    const report = shown([
      ...turn(
        "write_file",
        { path: "src/mine.ts", content: "brand new\n" },
        JSON.stringify({ path: "x", bytesWritten: 10, contentHash: contentHash("brand new\n") }),
      ),
    ])

    expect(report.coverage.get(subject("src/mine.ts"))).toMatchObject({
      whole: true,
      seenHash: contentHash("brand new\n"),
    })
  })

  it("lets the newest whole claim win, so its own write is not a stale view", () => {
    // Read, overwrite, overwrite again: without the write claim the ledger keeps
    // the hash of the *original* text and refuses the second write - the guard
    // would be blocking the agent from changing a file nobody else touched.
    const report = shown([
      ...turn("read_file", { path: "src/win.ts" }, envelope("src/win.ts", 1, 5, 5, SMALL)),
      ...turn(
        "write_file",
        { path: "src/win.ts", content: "second\n" },
        JSON.stringify({ path: "x", bytesWritten: 7, contentHash: contentHash("second\n") }),
      ),
    ])

    expect(report.coverage.get(subject("src/win.ts"))?.seenHash).toBe(contentHash("second\n"))
  })

  it("refreshes the hash on an edit without claiming the whole file", () => {
    // An edit makes the agent's picture current again, which the freshness check has to
    // know about. But quoting one region is not having read nine hundred lines, so the
    // coverage half of the answer must not move with it.
    const report = shown([
      ...turn("read_file", { path: "src/halves.ts", offset: 0, limit: 50 }, envelope("src/halves.ts", 1, 50, 100, SMALL)),
      ...turn(
        "edit_file",
        { path: "src/halves.ts", old_string: "l2", new_string: "L2" },
        JSON.stringify({ path: "x", bytesWritten: 11, contentHash: contentHash("l1\nL2\nl3\n") }),
      ),
    ])

    expect(report.coverage.get(subject("src/halves.ts"))).toMatchObject({
      whole: false,
      seenHash: contentHash("l1\nL2\nl3\n"),
    })
  })
})

/**
 * The mode an expert's view runs in: every body stays verbatim, because a hop is
 * short and its reads are still on screen - while the coverage answer, which is the
 * reason the pass is worth running at all, is still produced.
 */
describe("a verbatim view", () => {
  const subject = (rel: string) => fileSubject(path.join(cwd, rel))

  it("replaces nothing, stores nothing, and still says what the model holds", () => {
    const body = JSON.stringify({
      path: path.join(cwd, "src/big.ts"),
      content: BIG,
      fromLine: 1,
      toLine: 61,
      totalLines: 61,
      truncated: false,
    })
    const messages = [...turn("read_file", { path: "src/big.ts" }, body)]

    /*
     * `protectNewestPerSubject: false` is not a convenience: with the default protection
     * on, a lone read is kept verbatim by that rule and the test would pass with the
     * `verbatim` flag doing nothing. That is how this mutation survived its first run.
     */
    const report = render(messages, {
      thresholdTokens: 40,
      liveWindow: 0,
      protectNewestPerSubject: false,
      verbatim: true,
      threadId: "thread-verbatim",
    })

    expect(report.replaced).toBe(0)
    expect(report.offloaded).toBe(0)
    expect(report.messages).toBe(messages)
    expect(store.count("thread-verbatim")).toBe(0)
    expect(report.coverage.get(subject("src/big.ts"))).toMatchObject({
      whole: true,
      seenHash: contentHash(BIG),
    })
  })

  it("switches off eviction only, so a window is still reported as a window", async () => {
    const body = JSON.stringify({
      path: path.join(cwd, "src/part2.ts"),
      content: "l2\nl3",
      fromLine: 2,
      toLine: 3,
      totalLines: 9,
      truncated: true,
    })

    const report = render([...turn("read_file", { path: "src/part2.ts", offset: 1, limit: 2 }, body)], {
      thresholdTokens: 1,
      liveWindow: 0,
      protectNewestPerSubject: false,
      verbatim: true,
      threadId: "thread-verbatim-part",
    })

    expect(report.replaced).toBe(0)
    expect(report.coverage.get(subject("src/part2.ts"))).toMatchObject({ whole: false, windows: ["2-3"] })
  })
})

/**
 * `textContent` is what the panel hands the lead and what the distiller tries
 * to parse, so its job is to say what a message *content* is worth showing to a
 * model - and a model's working-out is not. The array shape below is the one
 * measured off `provider=custom` + `protocol=anthropic`.
 */
describe("textContent", () => {
  it("keeps the answer out of a seat's reasoning", () => {
    expect(textContent([{ type: "thinking", thinking: "先想一下" }, { type: "text", text: "9.9 更大" }])).toBe("9.9 更大")
    expect(textContent([{ type: "redacted_thinking", data: "AQoe2n…" }])).toBe("")
  })

  it("still shows a structured block that is not reasoning", () => {
    // The JSON fallback is the point for tool bodies: an object the lead cannot
    // recover any other way must not be replaced by nothing.
    expect(textContent([{ type: "json", rows: 3 }])).toBe('{"type":"json","rows":3}')
    expect(textContent(["a", "b"])).toBe("ab")
    // Pinned as it behaves, not as it might read better: `content` that is
    // neither string nor array falls through `JSON.stringify`, so an absent
    // body comes back as two quote characters. Pre-existing, untouched by the
    // reasoning exclusion above, and worth knowing before anyone builds a
    // "nothing to show" branch on `textContent(...) === ""`.
    expect(textContent(undefined)).toBe('""')
  })
})

/**
 * Where the coverage ledger starts carrying the content a writer was shown.
 *
 * This is the first half of "no blind overwrite" becoming checkable per agent: a
 * window proves which lines were visible, but only a hash of the shown text can say
 * whether the file has changed since. It has to be the hash of the *content* - the
 * observation record hashes the tool's JSON envelope, and a guard built on that
 * refuses every write forever, which looks like a strict feature until someone tries
 * to save a file.
 */
describe("coverage seenHash", () => {
  const subject = (rel: string) => fileSubject(path.join(cwd, rel))

  /** Exactly what read_file returns, because the ledger is built from that. */
  const envelope = (rel: string, fromLine: number, toLine: number, totalLines: number, content: string) =>
    JSON.stringify({ path: path.join(cwd, rel), content, fromLine, toLine, totalLines, truncated: toLine < totalLines })

  /** Nothing moved to the store, so only coverage is under test here. */
  const shown = (messages: BaseMessage[]) => render(messages, { thresholdTokens: 100_000 })

  it("records the shown text's hash for a whole read", () => {
    const text = ["alpha", "beta", "gamma"].join("\n")
    const entry = shown([
      ...turn("read_file", { path: "src/hashme.ts" }, envelope("src/hashme.ts", 1, 3, 3, text)),
    ]).coverage.get(subject("src/hashme.ts"))

    expect(entry?.whole).toBe(true)
    expect(entry?.seenHash).toBe(contentHash(text))
  })

  it("records no hash for a partial window", () => {
    const entry = shown([
      ...turn("read_file", { path: "src/partial.ts", offset: 1, limit: 1 }, envelope("src/partial.ts", 2, 2, 6, "l2")),
    ]).coverage.get(subject("src/partial.ts"))

    expect(entry?.whole).toBe(false)
    // A slice says nothing about the rest of the file, so it cannot stand as
    // evidence that this writer has seen this exact content.
    expect(entry?.seenHash).toBeUndefined()
  })

  it("changes the hash when the shown text changes", () => {
    const before = shown([...turn("read_file", { path: "src/moved.ts" }, envelope("src/moved.ts", 1, 1, 1, "v1"))])
    const after = shown([...turn("read_file", { path: "src/moved.ts" }, envelope("src/moved.ts", 1, 1, 1, "v2"))])

    expect(before.coverage.get(subject("src/moved.ts"))?.seenHash).not.toBe(
      after.coverage.get(subject("src/moved.ts"))?.seenHash,
    )
  })
})
