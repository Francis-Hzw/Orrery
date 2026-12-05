import { mkdirSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { RunnableConfig } from "@langchain/core/runnables"
import type {
  CheckpointMessagePreview,
  CheckpointState,
  CheckpointSummary,
  ContextModelUsage,
  ContextModelUsageByProducer,
  ThreadSummary,
} from "@orrery/shared"
import {
  BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointMetadata,
  type CheckpointTuple,
  type Interrupt,
} from "@langchain/langgraph"
import { HOP_RECORD_KWARG, REVIEW_RECORD_KWARG } from "@orrery/shared"
import type {
  ChannelVersions,
  CheckpointPendingWrite,
  PendingWrite,
} from "@langchain/langgraph-checkpoint"
import { blocksText } from "../models/content"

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
  id?: unknown
  name?: string
  status?: string
  tool_call_id?: string
  tool_calls?: Array<{ id?: string; name?: string; args?: unknown }>
  usage_metadata?: { input_tokens?: unknown; output_tokens?: unknown }
  additional_kwargs?: {
    reasoning_content?: unknown
    /** The board row's durable copy, written by the hop runner. See `HOP_RECORD_KWARG`. */
    [HOP_RECORD_KWARG]?: unknown
    /** The re-check's durable report, written by the recheck node. See `REVIEW_RECORD_KWARG`. */
    [REVIEW_RECORD_KWARG]?: unknown
  }
  getType?: () => string
  lc_kwargs?: { type?: string }
}

interface CheckpointMetaRow {
  checkpoint_id: string
  parent_checkpoint_id: string | null
  metadata_type: string
  metadata: Uint8Array
  /** Stored at write time by `put`, so a timeline does not need the blob. */
  ts: string | null
  writes: number
}

interface CheckpointBlobRow {
  type: string
  checkpoint: Uint8Array
  metadata_type: string
  metadata: Uint8Array
}

function previewOf(message: StoredMessageLike): CheckpointMessagePreview {
  return {
    kind: messageType(message),
    text: truncate(firstText(message.content)),
    toolCalls: (message.tool_calls ?? []).map((call) => call.name ?? "tool"),
  }
}

/**
 * One message exactly as the graph stored it, whole rather than summarised.
 *
 * Separate from `CheckpointMessagePreview` because the two have opposite
 * requirements: a timeline row is a label and wants 120 characters, while
 * putting a conversation back on screen wants the answer itself - and a replay
 * that quietly ends mid-sentence is a corrupted transcript that looks intact.
 */
export interface CheckpointedMessage {
  /** `human` / `ai` / `tool` / `system`, read structurally - see `messageType`. */
  kind: string
  id: string
  text: string
  /**
   * The model's working-out, kept in the checkpoint alongside the answer it
   * produced. Reported separately from `text` because the two are shown
   * differently on screen, and merged into one they would either hide the
   * answer or present the reasoning as if the user had asked for it.
   */
  reasoning?: string
  /**
   * The harness's own records about this message, lifted out of `additional_kwargs`.
   *
   * Only the keys this app writes - not the whole object. `additional_kwargs` is also
   * where a vendor's extra fields arrive (`reasoning_content` among them), and a replay
   * that carried all of it would put provider payload in front of the transcript view.
   * This is what lets a reopened conversation rebuild the board row and the re-check row
   * instead of showing the delegation with no trace of who did it.
   */
  meta?: Record<string, unknown>
  name?: string
  toolCallId?: string
  status?: string
  toolCalls: Array<{ id?: string; name: string; args?: unknown }>
}

function logOf(message: StoredMessageLike): CheckpointedMessage {
  const named = (value: unknown): string => (typeof value === "string" ? value : "")
  /*
   * Two vendors, one field: the OpenAI-compatible ones leave the working-out in
   * `additional_kwargs`, the Anthropic dialect puts it in the content as blocks.
   * The order is the live stream's order too - a kwarg wins if both somehow
   * exist - and without the block half, a reloaded conversation would show an
   * assistant bubble whose 「思考过程」 was there while it streamed and is gone
   * after, which is the kind of difference that makes people doubt the replay.
   */
  const reasoning = named(message.additional_kwargs?.reasoning_content) || blocksText(message.content, "thinking").trim()
  const meta = harnessMeta(message.additional_kwargs)

  return {
    kind: messageType(message),
    id: named(message.id),
    text: firstText(message.content),
    ...(reasoning.length > 0 ? { reasoning } : {}),
    ...(meta === undefined ? {} : { meta }),
    ...(message.name === undefined ? {} : { name: message.name }),
    ...(message.tool_call_id === undefined ? {} : { toolCallId: message.tool_call_id }),
    ...(message.status === undefined ? {} : { status: message.status }),
    toolCalls: (message.tool_calls ?? []).map((call) => ({
      ...(call.id === undefined ? {} : { id: call.id }),
      name: call.name ?? "tool",
      ...(call.args === undefined ? {} : { args: call.args }),
    })),
  }
}

/**
 * The harness's own keys out of `additional_kwargs`, and nothing else.
 *
 * Returning `undefined` rather than `{}` when neither is present keeps the read model
 * byte-stable for every conversation written before these records existed: the mapper
 * downstream distinguishes "no record" from "empty record", and an `{}` would let a plain
 * old message look like it had been considered and found to have nothing to show.
 */
function harnessMeta(kwargs: StoredMessageLike["additional_kwargs"]): Record<string, unknown> | undefined {
  if (kwargs === undefined) return undefined

  const picked: Record<string, unknown> = {}
  if (kwargs[HOP_RECORD_KWARG] !== undefined) picked[HOP_RECORD_KWARG] = kwargs[HOP_RECORD_KWARG]
  if (kwargs[REVIEW_RECORD_KWARG] !== undefined) picked[REVIEW_RECORD_KWARG] = kwargs[REVIEW_RECORD_KWARG]

  return Object.keys(picked).length === 0 ? undefined : picked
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
  // `blocksText` rather than a local walk: the same content value has to be read
  // the same way by the live stream, or a replayed turn would show characters
  // the user never saw while running - or hide the ones they did.
  return blocksText(content, "text").trim()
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
  /**
   * The workspace this sidecar serves. Recorded once per thread at its first
   * checkpoint, so the sidebar can group conversations by the project they
   * were born in even after the operator has moved on to another folder.
   */
  private readonly workspaceRoot: string | undefined
  /** Threads whose workspace is already on disk; saves a statement per checkpoint. */
  private readonly recordedWorkspaces = new Set<string>()

  private constructor(db: DatabaseSync, workspaceRoot?: string) {
    super()
    this.db = db
    this.workspaceRoot = workspaceRoot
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
        ts text,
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
      create table if not exists thread_meta (
        thread_id text primary key,
        workspace text not null,
        recorded_at text not null
      );
    `)
    this.addTsColumn()
  }

  /**
   * `ts` was added so a timeline can show when each step happened without
   * deserialising every checkpoint blob to find out - the cost the listing
   * exists to avoid. Existing databases get the column here; their old rows keep
   * it null, which the UI renders as no time rather than a made-up one.
   */
  private addTsColumn(): void {
    const columns = new Set(
      (this.db.prepare("pragma table_info(checkpoints)").all() as Array<{ name: string }>).map((row) => row.name),
    )

    if (!columns.has("ts")) {
      this.db.exec("alter table checkpoints add column ts text")
    }
  }

  static fromFilePath(file: string, workspaceRoot?: string): NodeSqliteSaver {
    mkdirSync(path.dirname(file), { recursive: true })
    const db = new DatabaseSync(file)
    // WAL: a sidecar that is killed must not lose committed checkpoints, and the
    // thread list should be readable while the graph writes.
    db.exec("pragma journal_mode = WAL")
    return new NodeSqliteSaver(db, workspaceRoot)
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
           (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata_type, metadata, ts)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        checkpoint.ts,
      )

    const conversation = config.configurable?.orrery_conversation
    this.recordWorkspace(threadId, typeof conversation === "string" ? this.workspaceFor(conversation) ?? this.workspaceRoot : this.workspaceRoot)

    return toConfig(threadId, ns, checkpoint.id)
  }

  /**
   * A conversation belongs to the workspace it first checkpointed in, and to
   * that one permanently: `insert or ignore` means a later workspace change
   * never rewrites history, because moving the folder a session happened in
   * would be exactly the kind of quiet reclassification the sidebar exists to
   * prevent.
   */
  workspaceFor(threadId: string): string | undefined {
    return (this.db.prepare("select workspace from thread_meta where thread_id = ?").get(threadId) as { workspace: string } | undefined)?.workspace
  }

  recordWorkspace(threadId: string, workspace = this.workspaceRoot): string | undefined {
    if (!workspace || threadId.length === 0) return undefined
    if (this.recordedWorkspaces.has(threadId)) return this.workspaceFor(threadId)

    this.db
      .prepare("insert or ignore into thread_meta (thread_id, workspace, recorded_at) values (?, ?, ?)")
      .run(threadId, workspace, new Date().toISOString())
    this.recordedWorkspaces.add(threadId)
    return this.workspaceFor(threadId)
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

  /**
   * The thread's checkpoints and the writes hanging off them, in that order -
   * a writes row whose checkpoint is gone can never be read again, but it would
   * still hold the user's content on disk.
   *
   * The signature comes from `BaseCheckpointSaver`, so it reports nothing back;
   * a caller that needs to know what it removed asks `hasThread` first.
   */
  async deleteThread(threadId: string): Promise<void> {
    // Deleting the conversation also deletes every expert thread under it. The
    // supervisor gives each expert a thread of the form "<thread>#<agent>", so a
    // delete by exact id alone would leave their checkpoints and pending writes
    // behind - rows no listing query shows, and nothing else would ever remove.
    for (const table of ["writes", "checkpoints", "thread_meta"]) {
      this.db.prepare("delete from " + table + " where thread_id = ? or thread_id like ?").run(threadId, threadId + "#%")
    }

    const prefixes = [...this.recordedWorkspaces.keys()].filter((key) => key === threadId || key.startsWith(threadId + "#"))
    for (const key of prefixes) this.recordedWorkspaces.delete(key)
  }

  /**
   * The thread's recorded steps, newest first, reading metadata only.
   *
   * `limit` is enforced in SQL because a long coding session has a checkpoint
   * per superstep - hundreds is normal - and the sidebar must not turn opening a
   * thread into deserialising the whole history.
   */
  async listCheckpoints(threadId: string, limit = 80): Promise<CheckpointSummary[]> {
    const rows = this.db
      .prepare(
        `select c.checkpoint_id, c.parent_checkpoint_id, c.metadata_type, c.metadata, c.ts,
                (select count(*) from writes w
                 where w.thread_id = c.thread_id and w.checkpoint_id = c.checkpoint_id) as writes
         from checkpoints c
         where c.thread_id = ? and c.checkpoint_ns = ''
         order by c.checkpoint_id desc
         limit ?`,
      )
      .all(threadId, limit) as unknown as CheckpointMetaRow[]

    const summaries: CheckpointSummary[] = []

    // Sequential on purpose: the serde decode is async and the order of the
    // result is the feature. Promise.all over a map would settle out of order.
    for (const row of rows) {
      const metadata = (await this.serde.loadsTyped(row.metadata_type, row.metadata)) as CheckpointMetadata

      summaries.push({
        checkpointId: row.checkpoint_id,
        parentCheckpointId: row.parent_checkpoint_id,
        step: Number(metadata?.step ?? 0),
        source: String(metadata?.source ?? "unknown"),
        ts: row.ts ?? "",
        writes: Number(row.writes ?? 0),
      })
    }

    return summaries
  }

  /**
   * The state at one checkpoint of one thread. Scoped by both because the
   * alternative - trusting that a client- supplied id belongs to the thread it
   * named - would let a caller read another conversation's messages by asking
   * for them under this thread's name.
   */
  async readState(threadId: string, checkpointId: string): Promise<CheckpointState | undefined> {
    const row = this.db
      .prepare("select type, checkpoint, metadata_type, metadata from checkpoints where thread_id = ? and checkpoint_ns = '' and checkpoint_id = ?")
      .get(threadId, checkpointId) as unknown as CheckpointBlobRow | undefined

    if (!row) return undefined

    const checkpoint = (await this.serde.loadsTyped(row.type, row.checkpoint)) as Checkpoint
    const metadata = (await this.serde.loadsTyped(row.metadata_type, row.metadata)) as CheckpointMetadata
    const messages = readMessages(checkpoint)

    return {
      checkpointId,
      step: Number(metadata?.step ?? 0),
      source: String(metadata?.source ?? "unknown"),
      ts: checkpoint.ts,
      messageCount: messages.length,
      messages: messages.map(previewOf),
    }
  }

  /**
   * The whole conversation at a thread's newest checkpoint.
   *
   * "Newest" is the greatest `checkpoint_id`, which is the same rule `listThreads`
   * uses for the row the user clicked - so the transcript that comes back cannot
   * be a different point in the graph from the one the list advertised.
   *
   * Empty means either no such thread or a thread whose state was never written;
   * both are answered by an empty transcript, and the caller does not get to tell
   * them apart. That is acceptable here in a way it is not for the sidebar list,
   * because a wrong answer costs a blank pane rather than a claim of data loss.
   */
  async readMessageLog(threadId: string): Promise<CheckpointedMessage[]> {
    const row = this.db
      .prepare("select type, checkpoint from checkpoints where thread_id = ? and checkpoint_ns = '' order by checkpoint_id desc limit 1")
      .get(threadId) as unknown as { type: string; checkpoint: Uint8Array } | undefined

    if (!row) return []

    const checkpoint = (await this.serde.loadsTyped(row.type, row.checkpoint)) as Checkpoint

    return readMessages(checkpoint).map(logOf)
  }

  /**
   * Provider-reported token use across the saved conversation. Checkpoints are
   * full state snapshots, so read only the newest root snapshot for the lead
   * and each expert thread; summing every row would count earlier snapshots
   * repeatedly. Expert threads use the conversation id followed by # and agent id.
   */
  async modelUsage(threadId: string): Promise<ContextModelUsage> {
    const rows = this.db
      .prepare(
        "select c.thread_id, c.type, c.checkpoint " +
          "from checkpoints c " +
          "where c.checkpoint_ns = '' " +
          "and (c.thread_id = ? or substr(c.thread_id, 1, length(?) + 1) = ? || '#') " +
          "and c.checkpoint_id = (" +
          "select max(latest.checkpoint_id) from checkpoints latest " +
          "where latest.thread_id = c.thread_id and latest.checkpoint_ns = c.checkpoint_ns) " +
          "order by c.thread_id",
      )
      .all(threadId, threadId, threadId) as unknown as Array<{ thread_id: string; type: string; checkpoint: Uint8Array }>

    const producers = new Map<string, ContextModelUsageByProducer>()

    for (const row of rows) {
      const checkpoint = (await this.serde.loadsTyped(row.type, row.checkpoint)) as Checkpoint
      const messages = readMessages(checkpoint)
      const producer = row.thread_id === threadId ? "lead" : row.thread_id.slice(threadId.length + 1)
      const spend = producers.get(producer) ?? { producer, calls: 0, inputTokens: 0, outputTokens: 0, unreported: 0 }
      const seenIds = new Set<string>()

      for (const message of messages) {
        if (messageType(message) !== "ai") continue

        const id = typeof message.id === "string" ? message.id : ""
        if (id.length > 0 && seenIds.has(id)) continue
        if (id.length > 0) seenIds.add(id)

        spend.calls += 1
        const input = tokenCount(message.usage_metadata?.input_tokens)
        const output = tokenCount(message.usage_metadata?.output_tokens)
        if (input === undefined && output === undefined) {
          spend.unreported += 1
        } else {
          spend.inputTokens += input ?? 0
          spend.outputTokens += output ?? 0
        }
      }

      if (spend.calls > 0) producers.set(producer, spend)
    }

    const byProducer = [...producers.values()].sort((left, right) =>
      left.producer === "lead" ? -1 : right.producer === "lead" ? 1 : left.producer.localeCompare(right.producer),
    )

    return {
      calls: byProducer.reduce((sum, producer) => sum + producer.calls, 0),
      inputTokens: byProducer.reduce((sum, producer) => sum + producer.inputTokens, 0),
      outputTokens: byProducer.reduce((sum, producer) => sum + producer.outputTokens, 0),
      unreported: byProducer.reduce((sum, producer) => sum + producer.unreported, 0),
      byProducer,
    }
  }

  /**
   * The question a paused conversation is still waiting for, read from the
   * newest checkpoint's pending writes.
   *
   * Read from the database rather than through `agent.getState()` on purpose:
   * this has to answer when no provider key is configured, and an approval asked
   * under a working setup is not something a later missing key gets to erase.
   * The channel is LangGraph's own `__interrupt__` and the value is exactly what
   * `interrupt()` was handed - the harness's `ApprovalRequest` - so the id the
   * resume has to name survives the restart.
   */
  async readPendingInterrupts(threadId: string): Promise<Interrupt[]> {
    const newest = this.db
      .prepare("select checkpoint_id from checkpoints where thread_id = ? and checkpoint_ns = '' order by checkpoint_id desc limit 1")
      .get(threadId) as unknown as { checkpoint_id: string } | undefined

    if (!newest) return []

    const rows = this.db
      .prepare("select type, value from writes where thread_id = ? and checkpoint_ns = '' and checkpoint_id = ? and channel = '__interrupt__'")
      .all(threadId, newest.checkpoint_id) as unknown as Array<{ type: string; value: Uint8Array }>

    const found: Interrupt[] = []

    // Sequential: the serde decode is async, and a paused approval is one
    // question per checkpoint in practice, so there is nothing to gain by
    // settling them out of order.
    for (const row of rows) {
      const decoded = (await this.serde.loadsTyped(row.type, row.value)) as Interrupt | Interrupt[]
      found.push(...(Array.isArray(decoded) ? decoded : [decoded]))
    }

    return found
  }

  /**
   * True when anything at all was ever checkpointed under this thread id -
   * asked before a delete, because afterwards "there was nothing there" and
   * "I removed it" are answered by the same empty table.
   */
  hasThread(threadId: string): boolean {
    const row = this.db
      .prepare("select 1 as ok from checkpoints where thread_id = ? limit 1")
      .get(threadId) as { ok: number } | undefined

    return row !== undefined
  }

  /** True when the checkpoint exists under this thread, and only this one. */
  owns(threadId: string, checkpointId: string): boolean {
    const row = this.db
      .prepare("select 1 as ok from checkpoints where thread_id = ? and checkpoint_ns = '' and checkpoint_id = ?")
      .get(threadId, checkpointId) as { ok: number } | undefined

    return row !== undefined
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
        `select c.thread_id as thread_id, max(c.checkpoint_id) as latest, tm.workspace as workspace
         from checkpoints c
         left join thread_meta tm on tm.thread_id = c.thread_id
         group by c.thread_id order by latest desc limit ?`,
      )
      .all(limit) as unknown as Array<{ thread_id: string; latest: string; workspace: string | null }>

    const summaries: ThreadSummary[] = []

    for (const row of rows) {
      const stored = this.db
        .prepare(
          `select type, checkpoint, metadata_type, metadata from checkpoints
           where thread_id = ? and checkpoint_ns = '' and checkpoint_id = ?`,
        )
        .get(row.thread_id, row.latest) as unknown as
        | { type: string; checkpoint: Uint8Array; metadata_type: string; metadata: Uint8Array }
        | undefined

      if (!stored) continue

      const checkpoint = (await this.serde.loadsTyped(stored.type, stored.checkpoint)) as Checkpoint
      // The metadata blob's own tag, not the checkpoint's. They happen to agree
      // today, which is exactly why reading the wrong one is silent rather than
      // loud - a serializer that ever picks a format per payload would otherwise
      // mis-decode here and still return an object.
      const metadata = (await this.serde.loadsTyped(stored.metadata_type, stored.metadata)) as CheckpointMetadata
      const messages = readMessages(checkpoint)
      const human = messages.find((message) => messageType(message) === "human")

      summaries.push({
        threadId: row.thread_id,
        updatedAt: checkpoint.ts,
        step: Number(metadata?.step ?? 0),
        title: human === undefined ? "" : truncate(firstText(human.content)),
        messages: messages.length,
        ...(row.workspace ? { workspace: row.workspace } : {}),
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

/** Token counts are measurements only when the provider supplied nonnegative integers. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}
