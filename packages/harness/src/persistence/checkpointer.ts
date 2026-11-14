import { mkdirSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { RunnableConfig } from "@langchain/core/runnables"
import type { ThreadSummary } from "@orrery/shared"
import {
  BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointMetadata,
  type CheckpointTuple,
} from "@langchain/langgraph"
import type {
  ChannelVersions,
  CheckpointPendingWrite,
  PendingWrite,
} from "@langchain/langgraph-checkpoint"

/**
 * A durable checkpointer on Node's built-in SQLite.
 *
 * The official `@langchain/langgraph-checkpoint-sqlite` was tried first and
 * rejected: it pulls `better-sqlite3`, whose native binary was absent under
 * pnpm with install scripts denied, so using it means allowing a third-party
 * build script that falls back to node-gyp. A desktop sidecar should not carry
 * a native module whose ABI has to match the bundled runtime at phase 3 when
 * the platform already ships SQLite.
 *
 * Values go through the framework's own `serde`, which was verified to bring
 * `BaseMessage` subclasses back as themselves. Storing messages as plain JSON
 * would load a thread whose objects look like messages but are not, and the
 * graph would fail somewhere far from the cause.
 */

interface CheckpointRow {
  thread_id: string
  checkpoint_ns: string
  checkpoint_id: string
  parent_checkpoint_id: string | null
  type: string
  checkpoint: Uint8Array
  metadata_type: string
  metadata: Uint8Array
}

interface WriteRow {
  task_id: string
  idx: number
  channel: string
  type: string | null
  value: Uint8Array | null
}

interface Parts {
  threadId: string
  ns: string
  id?: string
}

/** What a checkpointed message has to expose for a summary: kind and text. */
interface StoredMessageLike {
  content?: unknown
  getType?: () => string
  lc_kwargs?: { type?: string }
}

/** A checkpoint whose state was never written, or was written by another graph. */
function readMessages(checkpoint: Checkpoint): StoredMessageLike[] {
  const values = (checkpoint.channel_values ?? {}) as Record<string, unknown>
  return Array.isArray(values.messages) ? (values.messages as StoredMessageLike[]) : []
}

/**
 * Message kind read structurally rather than with `instanceof`. The serde is
 * supposed to bring `BaseMessage` subclasses back as themselves, and it does -
 * but a sidebar title is not worth a class-identity dependency, and pnpm has
 * already given this project two copies of one library once.
 */
function messageType(message: StoredMessageLike): string {
  return message.getType?.() ?? message.lc_kwargs?.type ?? ""
}

function firstText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : ((part as { text?: string }).text ?? "")))
      .join("")
      .trim()
  }
  return ""
}

function truncate(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  return oneLine.length > 120 ? `${oneLine.slice(0, 119)}…` : oneLine
}

function parts(config: RunnableConfig): Parts {
  const configurable = (config.configurable ?? {}) as Record<string, unknown>
  return {
    threadId: String(configurable.thread_id ?? ""),
    ns: String(configurable.checkpoint_ns ?? ""),
    ...(configurable.checkpoint_id === undefined ? {} : { id: String(configurable.checkpoint_id) }),
  }
}

function toConfig(threadId: string, ns: string, id: string): RunnableConfig {
  return { configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: id } }
}

export class NodeSqliteSaver extends BaseCheckpointSaver {
  private readonly db: DatabaseSync

  private constructor(db: DatabaseSync) {
    super()
    this.db = db
    this.db.exec(`
      create table if not exists checkpoints (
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
      create table if not exists writes (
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
  }

  static fromFilePath(file: string): NodeSqliteSaver {
    mkdirSync(path.dirname(file), { recursive: true })
    const db = new DatabaseSync(file)
    // WAL: a sidecar that is killed must not lose committed checkpoints, and the
    // thread list should be readable while the graph writes.
    db.exec("pragma journal_mode = WAL")
    return new NodeSqliteSaver(db)
  }

  close(): void {
    this.db.close()
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const { threadId, ns } = parts(config)
    const [type, blob] = await this.serde.dumpsTyped(checkpoint)
    const [metadataType, metadataBlob] = await this.serde.dumpsTyped(metadata)

    this.db
      .prepare(
        `insert or replace into checkpoints
           (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata_type, metadata)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        threadId,
        ns,
        checkpoint.id,
        parts(config).id ?? null,
        type,
        blob,
        metadataType,
        metadataBlob,
      )

    return toConfig(threadId, ns, checkpoint.id)
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const { threadId, ns, id } = parts(config)

    const statement = id
      ? this.db.prepare("select * from checkpoints where thread_id = ? and checkpoint_ns = ? and checkpoint_id = ?")
      : this.db.prepare(
          `select * from checkpoints where thread_id = ? and checkpoint_ns = ?
           order by checkpoint_id desc limit 1`,
        )

    const row = (id ? statement.get(threadId, ns, id) : statement.get(threadId, ns)) as
      | CheckpointRow
      | undefined

    if (!row) return undefined
    return this.toTuple(row)
  }

  async *list(
    config: RunnableConfig,
    options?: { limit?: number; before?: RunnableConfig; filter?: Record<string, unknown> },
  ): AsyncGenerator<CheckpointTuple> {
    const { threadId, ns } = parts(config)

    const clauses = ["thread_id = ?", "checkpoint_ns = ?"]
    const params: (string | number)[] = [threadId, ns]

    if (options?.before) {
      // Checkpoint ids are time-ordered, so "before" is a comparison, not a walk.
      clauses.push("checkpoint_id < ?")
      params.push(parts(options.before).id ?? "")
    }

    const rows = this.db
      .prepare(`select * from checkpoints where ${clauses.join(" and ")} order by checkpoint_id desc`)
      .all(...params) as unknown as CheckpointRow[]

    let yielded = 0
    for (const row of rows) {
      if (options?.limit !== undefined && yielded >= options.limit) return

      const tuple = await this.toTuple(row)

      if (options?.filter) {
        const matches = Object.entries(options.filter).every(
          ([name, value]) =>
            (tuple.metadata as Record<string, unknown> | undefined)?.[name] === value,
        )
        if (!matches) continue
      }

      yielded += 1
      yield tuple
    }
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    _taskPath?: string,
  ): Promise<void> {
    const { threadId, ns, id } = parts(config)
    if (id === undefined) throw new Error("putWrites requires a checkpoint_id")

    const statement = this.db.prepare(
      `insert or replace into writes
         (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, value)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
    )

    for (let index = 0; index < writes.length; index += 1) {
      const write = writes[index]
      if (!write) continue
      const [channel, value] = write
      const encoded = await this.serde.dumpsTyped(value)

      statement.run(threadId, ns, id, taskId, index, channel, encoded[0], encoded[1])
    }
  }

  async deleteThread(threadId: string): Promise<void> {
    this.db.prepare("delete from writes where thread_id = ?").run(threadId)
    this.db.prepare("delete from checkpoints where thread_id = ?").run(threadId)
  }

  /** Threads holding checkpoints, most recently active first. */
  listThreadIds(): string[] {
    const rows = this.db
      .prepare(
        `select thread_id, max(checkpoint_id) as latest from checkpoints
         group by thread_id order by latest desc`,
      )
      .all() as unknown as Array<{ thread_id: string }>

    return rows.map((row) => row.thread_id)
  }

  /**
   * What the sidebar needs to show: id, last activity, and what the user was
   * trying to do.
   *
   * The timestamp, the title and the message count all live *inside* the
   * serialized checkpoint blob - there is no column for them - so every row
   * here costs a deserialisation of a whole state, which for a long thread is
   * the entire message list. That is why this is capped and why the cap is not
   * generous: a sidebar that lists 500 threads would be the slowest thing in the
   * app. Sorting stays on `checkpoint_id`, which LangGraph mints monotonically.
   */
  async listThreads(limit = 25): Promise<ThreadSummary[]> {
    const rows = this.db
      .prepare(
        `select thread_id, max(checkpoint_id) as latest from checkpoints
         group by thread_id order by latest desc limit ?`,
      )
      .all(limit) as unknown as Array<{ thread_id: string; latest: string }>

    const summaries: ThreadSummary[] = []

    for (const row of rows) {
      const stored = this.db
        .prepare(
          `select type, checkpoint, metadata from checkpoints
           where thread_id = ? and checkpoint_ns = '' and checkpoint_id = ?`,
        )
        .get(row.thread_id, row.latest) as unknown as
        | { type: string; checkpoint: Uint8Array; metadata: Uint8Array }
        | undefined

      if (!stored) continue

      const checkpoint = (await this.serde.loadsTyped(stored.type, stored.checkpoint)) as Checkpoint
      const metadata = (await this.serde.loadsTyped(stored.type, stored.metadata)) as CheckpointMetadata
      const messages = readMessages(checkpoint)
      const human = messages.find((message) => messageType(message) === "human")

      summaries.push({
        threadId: row.thread_id,
        updatedAt: checkpoint.ts,
        step: Number(metadata?.step ?? 0),
        title: human === undefined ? "" : truncate(firstText(human.content)),
        messages: messages.length,
      })
    }

    return summaries
  }

  private async toTuple(row: CheckpointRow): Promise<CheckpointTuple> {
    const checkpoint = (await this.serde.loadsTyped(row.type, row.checkpoint)) as Checkpoint
    const metadata = (await this.serde.loadsTyped(row.metadata_type, row.metadata)) as CheckpointMetadata

    const writeRows = this.db
      .prepare(
        `select task_id, idx, channel, type, value from writes
         where thread_id = ? and checkpoint_ns = ? and checkpoint_id = ?
         order by task_id, idx`,
      )
      .all(row.thread_id, row.checkpoint_ns, row.checkpoint_id) as unknown as WriteRow[]

    const writes: CheckpointPendingWrite[] = await Promise.all(
      writeRows.map(async (write): Promise<CheckpointPendingWrite> => [
        write.task_id,
        write.channel,
        write.type && write.value ? await this.serde.loadsTyped(write.type, write.value) : undefined,
      ]),
    )

    const tuple: CheckpointTuple = {
      config: toConfig(row.thread_id, row.checkpoint_ns, row.checkpoint_id),
      checkpoint,
      metadata,
      // The contract is a triple: replay applies a superstep's writes in
      // (task_id, idx) order, so the order here is not cosmetic.
      pendingWrites: writes,
    }

    if (row.parent_checkpoint_id) {
      tuple.parentConfig = toConfig(row.thread_id, row.checkpoint_ns, row.parent_checkpoint_id)
    }

    return tuple
  }
}
