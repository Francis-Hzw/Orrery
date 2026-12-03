import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"
import { emptyCheckpoint } from "@langchain/langgraph"
import type { CheckpointTuple } from "@langchain/langgraph"
import { NodeSqliteSaver } from "./checkpointer"

let tmpRoot: string
let file: string

function checkpointAt(id: string, marker: string) {
  const base = emptyCheckpoint()
  return {
    ...base,
    id,
    channel_values: { marker, messages: [new HumanMessage({ content: `say ${marker}` })] },
    channel_versions: { marker: id, messages: id },
    versions_seen: { agent: { marker: id } },
  }
}

const meta = (step: number) => ({ step, source: "loop" as const, parents: {} })

/** `channel_values` is deliberately loose, so reading it needs a narrowing. */
function valuesOf(tuple: CheckpointTuple | undefined): { marker?: string; messages?: unknown[] } {
  return (tuple?.checkpoint.channel_values ?? {}) as { marker?: string; messages?: unknown[] }
}

const config = (threadId: string, checkpointId?: string) => ({
  configurable: {
    thread_id: threadId,
    checkpoint_ns: "",
    ...(checkpointId ? { checkpoint_id: checkpointId } : {}),
  },
})

beforeAll(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-saver-")))
  file = path.join(tmpRoot, "checkpoints.sqlite")
})

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

describe("NodeSqliteSaver", () => {
  it("lists threads for the sidebar, newest first, with a title a user recognises", async () => {
    const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "listing.sqlite"))
    const thread = "t-list"
    const older = { ...checkpointAt("0100", "refactor the parser"), ts: "2026-11-01T00:00:00.000Z" }
    const newer = { ...checkpointAt("0101", "fix the flaky test"), ts: "2026-11-02T00:00:00.000Z" }

    await saver.put(config(thread), older, meta(4), {})
    await saver.put(config(thread), newer, meta(9), {})

    const threads = await saver.listThreads()

    // One row per thread, and it is the newest checkpoint that describes it.
    expect(threads).toHaveLength(1)
    expect(threads[0]).toMatchObject({
      threadId: thread,
      updatedAt: "2026-11-02T00:00:00.000Z",
      step: 9,
      title: "say fix the flaky test",
      messages: 1,
    })

    saver.close()
  })

  it("orders threads by recency and honours the limit", async () => {
    // Own file: the shared one accumulates threads from earlier tests, and a
    // count assertion there would only prove tests run in order.
    const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "ordering.sqlite"))

    for (const [id, name] of [["0200", "alpha"], ["0201", "beta"], ["0202", "gamma"]] as const) {
      await saver.put(config(`t-order-${name}`), checkpointAt(id, name), meta(1), {})
    }

    const two = await saver.listThreads(2)

    expect(two.map((thread) => thread.title)).toEqual(["say gamma", "say beta"])
    expect(await saver.listThreads()).toHaveLength(3)

    saver.close()
  })

  it("returns nothing rather than throwing on an empty store", async () => {
    const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "empty-listing.sqlite"))

    expect(await saver.listThreads()).toEqual([])

    saver.close()
  })

  it("measures model usage once from each latest lead and expert snapshot", async () => {
    const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "model-usage.sqlite"))
    const assistant = (id: string, input: number, output: number) =>
      new AIMessage({ id, content: "答复", usage_metadata: { input_tokens: input, output_tokens: output, total_tokens: input + output } })
    const snapshot = (id: string, messages: unknown[]) => ({
      ...emptyCheckpoint(),
      id,
      channel_values: { messages },
    })

    await saver.put(config("t-usage"), snapshot("0100", [assistant("stale", 900, 90)]), meta(1), {})
    await saver.put(
      config("t-usage"),
      snapshot("0101", [assistant("lead-1", 10, 2), assistant("lead-2", 5, 3), assistant("lead-2", 5, 3), new AIMessage({ id: "unknown", content: "旧记录" })]),
      meta(2),
      {},
    )
    await saver.put(config("t-usage#terra"), snapshot("0200", [assistant("expert-1", 20, 4)]), meta(1), {})
    await saver.put(config("t-usage-extra"), snapshot("0300", [assistant("unrelated", 800, 80)]), meta(1), {})

    await expect(saver.modelUsage("t-usage")).resolves.toEqual({
      calls: 4,
      inputTokens: 35,
      outputTokens: 9,
      unreported: 1,
      byProducer: [
        { producer: "lead", calls: 3, inputTokens: 15, outputTokens: 5, unreported: 1 },
        { producer: "terra", calls: 1, inputTokens: 20, outputTokens: 4, unreported: 0 },
      ],
    })
    await expect(saver.modelUsage("t-empty")).resolves.toEqual({
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      unreported: 0,
      byProducer: [],
    })

    saver.close()
  })

  it("survives a checkpoint whose state carries no message list", async () => {
    // Another graph, or a state written before messages existed. The sidebar
    // must not be the thing that discovers the shape is different.
    const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "odd-state.sqlite"))
    const bare = { ...emptyCheckpoint(), id: "0300", channel_values: { marker: "no messages here" } }

    await saver.put(config("t-bare"), bare, meta(2), {})

    const [thread] = await saver.listThreads()

    expect(thread).toMatchObject({ threadId: "t-bare", title: "", messages: 0, step: 2 })

    saver.close()
  })

  it("truncates a long first message instead of returning a paragraph as a title", async () => {
    const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "long-title.sqlite"))
    const rambling = {
      ...emptyCheckpoint(),
      id: "0400",
      channel_values: { messages: [new HumanMessage({ content: `  ${"a".repeat(300)}  ` })] },
    }

    await saver.put(config("t-rambling"), rambling, meta(1), {})

    const threads = await saver.listThreads()
    expect(threads).toHaveLength(1)
    const title = threads[0]?.title ?? ""

    expect(title).toHaveLength(120)
    expect(title.endsWith("…")).toBe(true)
    expect(title).not.toMatch(/\s{2,}/)

    saver.close()
  })

  describe("checkpoints", () => {
    it("lists steps newest first, with the timestamp stored at write time", async () => {
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-list.sqlite"))
      const thread = "t-cp"

      await saver.put(
        config(thread),
        { ...checkpointAt("1000", "first"), ts: "2026-11-10T08:00:00.000Z" },
        meta(1),
        {},
      )
      await saver.put(
        config(thread),
        { ...checkpointAt("1001", "second"), ts: "2026-11-10T09:00:00.000Z" },
        meta(2),
        {},
      )

      const steps = await saver.listCheckpoints(thread)

      expect(steps.map((step) => step.step)).toEqual([2, 1])
      // No parentCheckpointId here: `put` records the parent from the config it
      // is given, and these calls name no previous checkpoint. The chain itself
      // is covered by "records the parent" below.
      expect(steps[0]).toMatchObject({
        checkpointId: "1001",
        source: "loop",
        ts: "2026-11-10T09:00:00.000Z",
      })
      expect(steps[0]?.writes).toBe(0)

      // The limit is enforced in SQL, not by slicing afterwards.
      expect(await saver.listCheckpoints(thread, 1)).toHaveLength(1)

      saver.close()
    })

    it("counts the writes recorded against each step", async () => {
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-writes.sqlite"))
      const thread = "t-writes"

      await saver.put(config(thread), checkpointAt("1100", "step"), meta(3), {})
      await saver.putWrites(
        config(thread, "1100"),
        [
          ["messages", { x: 1 }],
          ["marker", { y: 2 }],
        ],
        "task-1",
      )

      const [step] = await saver.listCheckpoints(thread)

      expect(step?.writes).toBe(2)

      saver.close()
    })

    it("reads back the approval a paused conversation is still waiting on", async () => {
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-interrupt.sqlite"))
      const thread = "t-paused"

      await saver.put(config(thread), checkpointAt("1200", "paused"), meta(4), {})
      await saver.putWrites(
        config(thread, "1200"),
        [
          ["__interrupt__", [{ id: "int-1", value: { reason: "tool-approval", message: 'write_file: path="D:/x.txt"' } }]],
          ["messages", "unrelated"],
        ],
        "task-1",
      )

      const found = await saver.readPendingInterrupts(thread)

      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({ id: "int-1", value: { reason: "tool-approval" } })

      // Answering moves the graph on, and the newest checkpoint then has no such
      // write: a card for a question that was already answered would ask the
      // user to decide twice.
      await saver.put(config(thread), checkpointAt("1201", "resumed"), meta(5), {})
      expect(await saver.readPendingInterrupts(thread)).toEqual([])

      expect(await saver.readPendingInterrupts("t-never-paused")).toEqual([])
      expect(await saver.readPendingInterrupts("t-nonexistent")).toEqual([])

      saver.close()
    })

    it("accepts an interrupt written as a single value rather than a list", async () => {
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-interrupt-one.sqlite"))
      const thread = "t-single"

      await saver.put(config(thread), checkpointAt("1300", "paused"), meta(2), {})
      await saver.putWrites(config(thread, "1300"), [["__interrupt__", { id: "int-2", value: { reason: "tool-approval" } }]], "task-1")

      expect(await saver.readPendingInterrupts(thread)).toMatchObject([{ id: "int-2" }])

      saver.close()
    })

    it("reads the whole message list back, including what the model thought", async () => {
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-log.sqlite"))
      const thread = "t-log"
      const long = "行".repeat(400)

      const state = {
        ...emptyCheckpoint(),
        id: "1250",
        ts: "2026-11-21T00:00:00.000Z",
        channel_values: {
          messages: [
            new HumanMessage({ content: "读一下再回答", id: "m-human" }),
            new AIMessage({
              content: "",
              id: "m-think",
              additional_kwargs: { reasoning_content: "先看有多少行，再决定改哪一行。" },
              tool_calls: [{ name: "read_file", args: { path: "a.md" }, id: "c1", type: "tool_call" }],
            }),
            new ToolMessage({ content: long, tool_call_id: "c1", name: "read_file" }),
            // No id on this one: the graph did not always assign one, and the
            // reader has to say so rather than hand back an empty string that
            // the replay would then merge against every other empty string.
            new AIMessage({ content: "两行。", additional_kwargs: { reasoning_content: "答案就是 2" } }),
          ],
        },
      }

      await saver.put(config(thread), state, meta(6), {})

      const log = await saver.readMessageLog(thread)

      expect(log.map((entry) => entry.kind)).toEqual(["human", "ai", "tool", "ai"])
      expect(log[0]).toMatchObject({ id: "m-human", text: "读一下再回答" })
      expect(log[1]).toMatchObject({ reasoning: "先看有多少行，再决定改哪一行。", toolCalls: [{ id: "c1", name: "read_file", args: { path: "a.md" } }] })
      expect(log[2]?.toolCallId).toBe("c1")
      expect(log[3]).toMatchObject({ id: "", reasoning: "答案就是 2", text: "两行。" })

      // Whole rather than previewed: `readState` above clips at 120 characters
      // because it labels a timeline row, and a transcript rebuilt from those
      // would end mid-sentence while looking complete.
      expect(log[2]?.text.length).toBe(400)

      // Newest only: the replay has to agree with the row the user clicked,
      // which `listThreads` also decides by the greatest checkpoint id.
      await saver.put(config(thread), { ...state, id: "1251" }, meta(7), {})
      expect(await saver.readMessageLog(thread)).toHaveLength(4)

      expect(await saver.readMessageLog("t-nothing")).toEqual([])

      saver.close()
    })

    it("carries a hop's board record through the serde, which is all a replay has to read", async () => {
      /*
       * The row the user watched is a stream event, and a stream is not conversation
       * state, so the hop runner and the recheck node leave their numbers on the message
       * instead. If `additional_kwargs` did not survive this layer, every replay test
       * would still pass - they fabricate the read model by hand - while the packaged app
       * kept showing no board row after a conversation was reopened. That is the same
       * fixture-does-not-match-production gap that hid the re-check row, so the assumption
       * gets tested where the bytes are actually written.
       *
       * The keys are spelled out rather than imported: this is the wire name, and renaming
       * the constant without migrating the record has to make something red here.
       */
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-records.sqlite"))
      const thread = "t-records"
      const record = { hopId: "call-1", agentId: "terra", label: "Terra", status: "done", chars: 1180 }
      const report = {
        round: 1,
        checked: 1,
        still: 1,
        changed: 0,
        unreadable: 0,
        adopted: 0,
        rejected: 0,
        unanswered: 1,
        offList: 0,
        unansweredBlockers: 1,
        findings: [{ file: "src/a.ts", line: 2, severity: "blocker", bucket: "still", detail: "引用仍在：const re = /a.b/", answered: false }],
      }

      const state = {
        ...emptyCheckpoint(),
        id: "1300",
        ts: "2026-11-24T00:00:00.000Z",
        channel_values: {
          messages: [
            new ToolMessage({ content: "改了 a.ts", tool_call_id: "call-1", name: "terra", additional_kwargs: { orreryHop: record } }),
            new SystemMessage({ content: "【交付闸门 · 复核】仍然成立 1 条。", additional_kwargs: { orreryReview: report, reasoning_content: "不属于这条通道的厂商字段" } }),
            // A message from before these records existed must come back with no `meta`
            // at all: an empty object would let "looked, found nothing" read as "no
            // record was written", and the mapper downstream tells those apart.
            new AIMessage({ content: "第 2 行现在是 const re = /a\\.b/。" }),
          ],
        },
      }

      await saver.put(config(thread), state, meta(6), {})
      const log = await saver.readMessageLog(thread)

      expect(log.map((entry) => entry.kind)).toEqual(["tool", "system", "ai"])
      expect(log[0]?.meta).toMatchObject({ orreryHop: record })
      expect(log[1]?.meta).toMatchObject({ orreryReview: report })
      expect(JSON.stringify(log[1]?.meta ?? {})).not.toContain("厂商字段")
      expect(log[2]?.meta).toBeUndefined()

      saver.close()
    })

    it("reads back a turn stored as Anthropic content blocks", async () => {
      /*
       * The measured shape of `provider=custom` + `protocol=anthropic`, from the
       * real lead with its tools bound: the answer is not a string there at all,
       * it is `type:"text"` blocks, and the working-out is `type:"thinking"`.
       * Read only for a string and the replay shows an empty bubble under a
       * thinking panel the user watched fill in - the two halves of one turn
       * disagreeing is worse than neither arriving.
       */
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-blocks.sqlite"))
      const thread = "t-blocks"

      const state = {
        ...emptyCheckpoint(),
        id: "1300",
        ts: "2026-11-22T00:00:00.000Z",
        channel_values: {
          messages: [
            new HumanMessage({ content: "9.11 和 9.9 哪个大", id: "b-human" }),
            new AIMessage({
              id: "b-ai",
              content: [
                { index: 0, type: "thinking", thinking: "小数要按位比。" },
                { index: 1, type: "text", text: "9.9 更大。" },
              ],
            }),
          ],
        },
      }

      await saver.put(config(thread), state, meta(1), {})

      const log = await saver.readMessageLog(thread)
      expect(log[1]).toMatchObject({ id: "b-ai", text: "9.9 更大。", reasoning: "小数要按位比。" })

      // The timeline row reads the same content through the preview path, so it
      // has to agree with the transcript rather than labelling that message
      // empty.
      const read = await saver.readState(thread, "1300")
      expect(read?.messages[1]?.text).toBe("9.9 更大。")

      saver.close()
    })

    it("removes an expert's checkpoint thread along with its conversation", async () => {
      /*
       * The supervisor stores each expert under "<conversation>#<agent>". Deleting by
       * exact id alone would leave those rows behind forever: no listing query shows
       * them, because they are not the user's thread, so nothing would ever collect
       * them - invisible storage that looks harmless precisely because nobody can see
       * it.
       */
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-experts.sqlite"))

      await saver.put(config("home"), checkpointAt("1400", "home"), meta(1), {})
      await saver.put(config("home#terra"), checkpointAt("1401", "expert"), meta(1), {})
      await saver.put(config("other"), checkpointAt("1402", "unrelated"), meta(1), {})

      expect(saver.hasThread("home#terra")).toBe(true)

      await saver.deleteThread("home")

      expect(saver.hasThread("home")).toBe(false)
      expect(saver.hasThread("home#terra")).toBe(false)
      // A prefix match must not reach a thread that merely starts with the same
      // letters: "homeward" is somebody else's conversation.
      expect(saver.hasThread("other")).toBe(true)

      saver.close()
    })

    it("reads one step's state as previews, including which tools were called", async () => {
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-state.sqlite"))
      const thread = "t-state"
      const state = {
        ...emptyCheckpoint(),
        id: "1200",
        ts: "2026-11-11T00:00:00.000Z",
        channel_values: {
          messages: [
            new HumanMessage({ content: "read the config" }),
            new AIMessage({
              content: "I will open it.",
              tool_calls: [{ name: "read_file", args: { path: "src/a.ts" }, id: "c1", type: "tool_call" }],
            }),
            new ToolMessage({ content: "contents here", tool_call_id: "c1", name: "read_file" }),
          ],
        },
      }

      await saver.put(config(thread), state, meta(4), {})

      const read = await saver.readState(thread, "1200")

      expect(read).toMatchObject({ checkpointId: "1200", step: 4, source: "loop", messageCount: 3 })
      expect(read?.messages.map((message) => message.kind)).toEqual(["human", "ai", "tool"])
      expect(read?.messages[1]?.toolCalls).toEqual(["read_file"])
      expect(read?.messages[2]?.text).toContain("contents here")

      saver.close()
    })

    it("will not read another thread's checkpoint state", async () => {
      // The id arrives from the client. Reading by id alone would let one
      // conversation pull another's messages into view.
      const saver = NodeSqliteSaver.fromFilePath(path.join(tmpRoot, "cp-owns.sqlite"))

      await saver.put(config("t-owner"), checkpointAt("1300", "mine"), meta(1), {})

      expect(saver.owns("t-owner", "1300")).toBe(true)
      expect(saver.owns("t-intruder", "1300")).toBe(false)
      expect(await saver.readState("t-intruder", "1300")).toBeUndefined()
      expect(await saver.listCheckpoints("t-intruder")).toEqual([])

      saver.close()
    })

    it("adds the ts column to a database written before it existed", async () => {
      const file = path.join(tmpRoot, "cp-legacy.sqlite")
      const legacy = new DatabaseSync(file)
      legacy.exec(`
        create table checkpoints (
          thread_id text not null,
          checkpoint_ns text not null default '',
          checkpoint_id text not null,
          parent_checkpoint_id text,
          type text not null,
          checkpoint blob not null,
          metadata_type text not null,
          metadata blob not null,
          primary key (thread_id, checkpoint_ns, checkpoint_id)
        );
        create table writes (
          thread_id text not null,
          checkpoint_ns text not null default '',
          checkpoint_id text not null,
          task_id text not null,
          idx integer not null,
          channel text not null,
          type text,
          value blob,
          primary key (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
        );
      `)
      legacy.close()

      const migrated = NodeSqliteSaver.fromFilePath(file)
      // Opening the same file twice is the actual test: an unconditional ALTER
      // would throw "duplicate column name" on the second one, which is what a
      // sidecar restart does.
      const second = NodeSqliteSaver.fromFilePath(file)

      await migrated.put(config("t-old"), { ...checkpointAt("1400", "legacy"), ts: "2026-01-01T00:00:00.000Z" }, meta(1), {})
      const [step] = await migrated.listCheckpoints("t-old")
      expect(step?.checkpointId).toBe("1400")
      expect(step?.ts).toBe("2026-01-01T00:00:00.000Z")

      migrated.close()
      second.close()
    })
  })

  it("round-trips a checkpoint and brings messages back as message objects", async () => {
    const saver = NodeSqliteSaver.fromFilePath(file)
    const returned = await saver.put(config("t-a"), checkpointAt("0001", "first"), meta(1), {})

    const tuple = await saver.getTuple(config("t-a"))
    expect(valuesOf(tuple).marker).toBe("first")
    // The framework hands back class instances, not message-shaped plain
    // objects; a plain object would load fine here and break deep inside a run.
    expect(valuesOf(tuple).messages?.[0]).toBeInstanceOf(HumanMessage)
    expect(returned.configurable?.checkpoint_id).toBe("0001")

    saver.close()
  })

  it("returns the newest checkpoint when no id is given, and records the parent", async () => {
    const saver = NodeSqliteSaver.fromFilePath(file)
    await saver.put(config("t-b"), checkpointAt("0001", "older"), meta(1), {})
    await saver.put(config("t-b", "0001"), checkpointAt("0002", "newer"), meta(2), {})

    expect(valuesOf(await saver.getTuple(config("t-b"))).marker).toBe("newer")
    expect(valuesOf(await saver.getTuple(config("t-b", "0001"))).marker).toBe("older")
    // The second put recorded the first as its parent, which is what makes the
    // thread walkable.
    expect((await saver.getTuple(config("t-b")))?.parentConfig?.configurable?.checkpoint_id).toBe("0001")

    saver.close()
  })

  it("lists newest first and honours limit and before", async () => {
    const saver = NodeSqliteSaver.fromFilePath(file)
    for (const id of ["0001", "0002", "0003"]) {
      await saver.put(config("t-c", id), checkpointAt(id, `m-${id}`), meta(Number(id)), {})
    }

    const all: string[] = []
    for await (const tuple of saver.list(config("t-c"))) all.push(tuple.checkpoint.id)
    expect(all).toEqual(["0003", "0002", "0001"])

    const limited: string[] = []
    for await (const tuple of saver.list(config("t-c"), { limit: 2 })) limited.push(tuple.checkpoint.id)
    expect(limited).toEqual(["0003", "0002"])

    const before: string[] = []
    for await (const tuple of saver.list(config("t-c"), { before: config("t-c", "0003") })) {
      before.push(tuple.checkpoint.id)
    }
    expect(before).toEqual(["0002", "0001"])

    saver.close()
  })

  it("stores pending writes and returns them as (task, channel, value) triples", async () => {
    const saver = NodeSqliteSaver.fromFilePath(file)
    await saver.put(config("t-d", "0001"), checkpointAt("0001", "base"), meta(1), {})
    await saver.putWrites(
      config("t-d", "0001"),
      [
        ["messages", new HumanMessage({ content: "written" })],
        ["marker", "changed"],
      ],
      "task-1",
    )

    const tuple = await saver.getTuple(config("t-d", "0001"))
    expect(tuple?.pendingWrites).toHaveLength(2)
    expect(tuple?.pendingWrites?.[0]).toEqual(["task-1", "messages", expect.any(HumanMessage)])
    expect(tuple?.pendingWrites?.[1]?.[2]).toBe("changed")

    saver.close()
  })

  it("refuses to store writes without a checkpoint id", async () => {
    const saver = NodeSqliteSaver.fromFilePath(file)
    await expect(saver.putWrites(config("t-e"), [["a", 1]], "task-1")).rejects.toThrow(/checkpoint_id/)
    saver.close()
  })

  it("survives closing and reopening the file, which is what restart means", async () => {
    const first = NodeSqliteSaver.fromFilePath(file)
    await first.put(config("t-restart", "0001"), checkpointAt("0001", "persisted"), meta(1), {})
    await first.putWrites(config("t-restart", "0001"), [["marker", "persisted"]], "task-1")
    first.close()

    // A genuinely new connection to the same path, as a restarted sidecar would.
    const reopened = NodeSqliteSaver.fromFilePath(file)
    const tuple = await reopened.getTuple(config("t-restart"))

    expect(valuesOf(tuple).marker).toBe("persisted")
    expect(valuesOf(tuple).messages?.[0]).toBeInstanceOf(HumanMessage)
    expect(tuple?.pendingWrites?.[0]?.[2]).toBe("persisted")
    expect(reopened.listThreadIds()).toContain("t-restart")

    reopened.close()
  })

  it("deletes a thread's checkpoints and its writes together", async () => {
    const saver = NodeSqliteSaver.fromFilePath(file)
    await saver.put(config("t-gone", "0001"), checkpointAt("0001", "bye"), meta(1), {})
    await saver.putWrites(config("t-gone", "0001"), [["marker", "bye"]], "task-1")

    expect(saver.hasThread("t-gone")).toBe(true)
    await saver.deleteThread("t-gone")

    expect(await saver.getTuple(config("t-gone"))).toBeUndefined()
    expect(saver.listThreadIds()).not.toContain("t-gone")
    // Asked before the delete, this is how the sidecar tells a completed delete
    // apart from a delete of a thread that never existed.
    expect(saver.hasThread("t-gone")).toBe(false)

    // Nothing orphaned: a writes row whose checkpoint is gone can never be read
    // again, but it still holds the user's content on disk.
    const raw = new DatabaseSync(file)
    const orphans = raw.prepare("select count(*) as n from writes where thread_id = 't-gone'").get() as {
      n: number
    }
    raw.close()
    expect(orphans.n).toBe(0)
    saver.close()
  })

  it("returns undefined for an unknown thread rather than throwing", async () => {
    const saver = NodeSqliteSaver.fromFilePath(file)
    expect(await saver.getTuple(config("never-existed"))).toBeUndefined()
    saver.close()
  })
})
