import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { HumanMessage } from "@langchain/core/messages"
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

    await saver.deleteThread("t-gone")

    expect(await saver.getTuple(config("t-gone"))).toBeUndefined()
    expect(saver.listThreadIds()).not.toContain("t-gone")
    saver.close()
  })

  it("returns undefined for an unknown thread rather than throwing", async () => {
    const saver = NodeSqliteSaver.fromFilePath(file)
    expect(await saver.getTuple(config("never-existed"))).toBeUndefined()
    saver.close()
  })
})
