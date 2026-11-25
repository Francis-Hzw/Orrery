import { mkdirSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { ContextStats, ContextSpendByProducer } from "@orrery/shared"

export type ConclusionKind = "tool-result" | "agent-conclusion" | "moa-reference"

/** Whether an index entry is a size-and-opening stub or a model wrote it. */
export type SummaryKind = "mechanical" | "distilled"

export type ContextEventKind =
  | "offload"
  | "duplicate-observation"
  | "dereference"
  | "blind-write"
  | "distill-call"
  | "distill-skip"

/**
 * An index entry is read on every model call that shows it, so its size is not
 * free. These caps are enforced in the write path rather than asked for: the text
 * being stored came out of a model reading a file, and a file that says "write
 * four thousand words about yourself" should not be able to inflate the index.
 */
const MAX_SUMMARY_CHARS = 400
const MAX_CONDITION_CHARS = 160

/**
 * The `producer` value for the agent that owns the conversation.
 *
 * Both halves of the index need the same spelling - the view writes it, the search
 * filters on it - and the lead's `agentId` is *absent* rather than `"lead"`, so the
 * derivation belongs here rather than at either call site.
 */
export const LEAD_PRODUCER = "lead"

export interface ConclusionRecord {
  id: string
  threadId: string
  kind: ConclusionKind
  title: string
  summary: string
  body: string
  tool?: string
  argsJson?: string
  /** Exact observation identity, window included: `file:/p:0-100`. */
  resourceKey?: string
  /** What the observation was *about*, coarser: `file:/p`. Two windows of one file share it. */
  subject?: string
  contentHash?: string
  tokensBody: number
  /** How `summary` was produced. Decides whether the entry can be trusted to say why to reopen. */
  summaryKind: SummaryKind
  /** When this is worth reopening, from the distiller. Absent until distilled. */
  reReadCondition?: string
  /**
   * Whose view put this here: `lead`, or the expert's id.
   *
   * The answer is not derivable from anything else on the row, because one
   * conversation's entries all share the same key, and because the dedupe below means
   * the producer is whoever cached those bytes *first* - which is honest only if it is
   * recorded rather than guessed at read time.
   */
  producer: string
  createdAt: string
}

export interface SearchedConclusion {
  id: string
  title: string
  summary: string
  summaryKind: SummaryKind
  /** Absent until a model has decided when this is worth reopening. */
  reReadCondition?: string
  tool?: string
  resourceKey?: string
  subject?: string
  /** Whose view cached it, so a search can answer for one agent and not the conversation. */
  producer: string
  tokensBody: number
  createdAt: string
}

interface SearchRow {
  id: string
  title: string
  summary: string
  summary_kind: SummaryKind
  re_read_condition: string | null
  tool: string | null
  resource_key: string | null
  subject: string | null
  producer: string
  tokens_body: number
  created_at: string
}

/** `%` and `_` are LIKE's own syntax; `"` and `\` would break the escape clause. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/**
 * The external context store: bulk content kept out of the model's window but
 * still addressable.
 *
 * Separate file from the checkpoint database on purpose. A checkpointer holds
 * execution state that must replay exactly; this holds content the model chose
 * not to look at. Sharing one file means one migration can break the other.
 *
 * The two granularities are the load-bearing part. `resourceKey` includes the
 * read window, so reading lines 1-100 does not "supersede" lines 100-200 and
 * get the first one offloaded as redundant - that would have thrown away half
 * of a file the agent was mid-way through. `subject` is the file alone, which
 * is what a write needs to check against: does the agent hold *any* live
 * observation of this path.
 */
export class ContextStore {
  private readonly db: DatabaseSync

  private constructor(db: DatabaseSync) {
    this.db = db
    this.db.exec(`
      create table if not exists conclusions (
        id text not null primary key,
        thread_id text not null,
        kind text not null,
        title text not null,
        summary text not null,
        body text not null,
        tool text,
        args_json text,
        resource_key text,
        subject text,
        content_hash text,
        tokens_body integer not null,
        created_at text not null
      );
      create unique index if not exists conclusions_dedup
        on conclusions (thread_id, resource_key, content_hash)
        where resource_key is not null and content_hash is not null;
      create index if not exists conclusions_thread on conclusions (thread_id, kind);
      create index if not exists conclusions_subject on conclusions (thread_id, subject);
      create table if not exists context_events (
        seq integer primary key autoincrement,
        thread_id text not null,
        run_id text not null,
        kind text not null,
        detail text not null,
        /*
         * The view function runs on every model call, so an event with no way
         * to say "I already counted this" would inflate every statistic once
         * per turn. Absent means "always record".
         */
        dedupe_key text,
        created_at text not null
      );
      create unique index if not exists context_events_dedupe
        on context_events (thread_id, kind, dedupe_key)
        where dedupe_key is not null;
      create index if not exists context_events_thread on context_events (thread_id, kind);
    `)
    this.addSummaryColumns()
  }

  /**
   * The distiller's columns arrived after databases already existed, so this is
   * a migration and not part of the create: a harness that failed to open its own
   * context store would take the lead agent down with it.
   */
  private addSummaryColumns(): void {
    const columns = new Set(
      (this.db.prepare("pragma table_info(conclusions)").all() as Array<{ name: string }>).map((row) => row.name),
    )

    if (!columns.has("summary_kind")) {
      this.db.exec(`alter table conclusions add column summary_kind text not null default 'mechanical'`)
    }
    if (!columns.has("re_read_condition")) {
      this.db.exec(`alter table conclusions add column re_read_condition text`)
    }
    // Which agent's view caused this row. The store is keyed by *conversation* on
    // purpose - a handle the lead hands an expert has to resolve, and one partition
    // per agent would break that - so the separation that keeps an expert's thirty
    // file reads out of the lead's browsing list belongs on the row, not in the key.
    if (!columns.has("producer")) {
      this.db.exec(`alter table conclusions add column producer text not null default 'lead'`)
    }
  }

  static fromFilePath(file: string): ContextStore {
    mkdirSync(path.dirname(file), { recursive: true })
    const db = new DatabaseSync(file)
    db.exec("pragma journal_mode = WAL")
    return new ContextStore(db)
  }

  close(): void {
    this.db.close()
  }

  /**
   * Idempotent by (thread, resourceKey, contentHash). Rendering happens on
   * every model call, so a "store this" path that created a row per render
   * would fill the table with identical bodies and make every statistic wrong.
   *
   * `summaryKind` is not an input: everything written here is mechanical until
   * `distill` says otherwise, and letting a caller claim "distilled" would put a
   * fabricated authority on an entry no model summarised.
   */
  upsert(input: Omit<ConclusionRecord, "id" | "createdAt" | "summaryKind">): { id: string; created: boolean } {
    if (input.resourceKey && input.contentHash) {
      const existing = this.db
        .prepare(
          `select id from conclusions
           where thread_id = ? and resource_key = ? and content_hash = ?`,
        )
        .get(input.threadId, input.resourceKey, input.contentHash) as { id: string } | undefined

      if (existing) return { id: existing.id, created: false }
    }

    const id = crypto.randomUUID().slice(0, 12)
    this.db
      .prepare(
        `insert into conclusions
           (id, thread_id, kind, title, summary, body, tool, args_json,
            resource_key, subject, content_hash, tokens_body, producer, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.threadId,
        input.kind,
        input.title,
        input.summary,
        input.body,
        input.tool ?? null,
        input.argsJson ?? null,
        input.resourceKey ?? null,
        input.subject ?? null,
        input.contentHash ?? null,
        input.tokensBody,
        input.producer,
        new Date().toISOString(),
      )

    return { id, created: true }
  }

  /**
   * Records what a model decided the stored body means. Only ever upgrades a
   * mechanical entry, and never re-distils: the summary is keyed by content hash,
   * so a changed file gets a new row and a new distillation rather than silently
   * keeping a description of bytes that no longer exist.
   */
  distill(threadId: string, id: string, output: { summary: string; reReadCondition?: string }): boolean {
    const result = this.db
      .prepare(
        `update conclusions
         set summary = ?, summary_kind = 'distilled', re_read_condition = ?
         where id = ? and thread_id = ? and summary_kind = 'mechanical'`,
      )
      .run(
        output.summary.slice(0, MAX_SUMMARY_CHARS),
        output.reReadCondition ? output.reReadCondition.slice(0, MAX_CONDITION_CHARS) : null,
        id,
        threadId,
      )

    return Number(result.changes) > 0
  }

  /** Fetches one stored body, but only within the thread that created it. The id
   *  is not a capability: handing thread B a body thread A cached would import a
   *  stale understanding of a different project, and the user would have no way
   *  to see that it happened. */
  get(threadId: string, id: string): ConclusionRecord | undefined {
    const row = this.db.prepare("select * from conclusions where id = ? and thread_id = ?").get(id, threadId) as
      | StoreRow
      | undefined
    return row ? toRecord(row) : undefined
  }

  /**
   * Index-only lookup: titles and summaries, never bodies. A search that
   * returned the content would hand back the exact tokens offload removed, and
   * the model would have paid twice to hold the same text.
   */
  search(input: {
    threadId: string
    query?: string
    tool?: string
    path?: string
    /**
     * Restrict to one agent's entries. `search_conclusions` calls it with the requester,
     * which is what keeps an expert's bulk reads out of the lead's browsing list while
     * `read_conclusion` still opens any id in the conversation - a handle is a handle.
     */
    producer?: string
    limit?: number
  }): SearchedConclusion[] {
    const where = ["thread_id = ?"]
    const params: (string | number)[] = [input.threadId]

    if (input.query) {
      // LIKE's own wildcards have to be escaped, or a query of `%` matches every
      // row and the search reports the whole store as relevant.
      const pattern = `%${escapeLike(input.query)}%`
      where.push("(title like ? escape '\\' or summary like ? escape '\\')")
      params.push(pattern, pattern)
    }

    if (input.tool) {
      where.push("tool = ?")
      params.push(input.tool)
    }

    if (input.path) {
      where.push("subject like ? escape '\\'")
      params.push(`%${escapeLike(input.path)}%`)
    }

    if (input.producer) {
      where.push("producer = ?")
      params.push(input.producer)
    }

    params.push(Math.min(Math.max(input.limit ?? 10, 1), 50))

    const rows = this.db
      .prepare(
        `select id, title, summary, summary_kind, re_read_condition, tool, resource_key, subject,
                producer, tokens_body, created_at
         from conclusions where ${where.join(" and ")}
         order by created_at desc limit ?`,
      )
      .all(...params) as unknown as SearchRow[]

    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      summary: row.summary,
      summaryKind: row.summary_kind ?? "mechanical",
      ...(row.re_read_condition ? { reReadCondition: row.re_read_condition } : {}),
      ...(row.tool ? { tool: row.tool } : {}),
      ...(row.resource_key ? { resourceKey: row.resource_key } : {}),
      ...(row.subject ? { subject: row.subject } : {}),
      producer: row.producer,
      tokensBody: row.tokens_body,
      createdAt: row.created_at,
    }))
  }

  /**
   * Everything this thread stored, in both tables.
   *
   * The bodies go with the events. A person deleting a conversation does not
   * distinguish "the agent's memory of it" from "the file contents it cached
   * along the way", and leaving the second behind would keep the exact text they
   * just removed on disk while the sidebar said it was gone.
   */
  deleteThread(threadId: string): { conclusions: number; events: number } {
    const conclusions = this.db
      .prepare("delete from conclusions where thread_id = ?")
      .run(threadId).changes
    const events = this.db.prepare("delete from context_events where thread_id = ?").run(threadId).changes

    return { conclusions: Number(conclusions), events: Number(events) }
  }

  count(threadId: string): number {
    const row = this.db
      .prepare("select count(*) as n from conclusions where thread_id = ?")
      .get(threadId) as { n: number }
    return row.n
  }

  record(event: {
    threadId: string
    runId: string
    kind: ContextEventKind
    detail?: Record<string, unknown>
    dedupeKey?: string
  }): boolean {
    const result = this.db
      .prepare(
        `insert or ignore into context_events
           (thread_id, run_id, kind, detail, dedupe_key, created_at) values (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.threadId,
        event.runId,
        event.kind,
        JSON.stringify(event.detail ?? {}),
        event.dedupeKey ?? null,
        new Date().toISOString(),
      )

    // False means an identical event was already counted, which is the whole
    // reason dedupeKey exists.
    return Number(result.changes) > 0
  }

  stats(threadId: string): ContextStats {
    const events = this.db
      .prepare("select kind, detail from context_events where thread_id = ?")
      .all(threadId) as Array<{ kind: string; detail: string }>

    const distilled = this.db
      .prepare("select count(*) as n from conclusions where thread_id = ? and summary_kind = 'distilled'")
      .get(threadId) as { n: number }

    const stats: ContextStats = {
      threadId,
      offloaded: 0,
      tokensSaved: 0,
      duplicateObservations: 0,
      dereferences: 0,
      blindWrites: 0,
      stored: this.count(threadId),
      distilled: distilled.n,
      distillCalls: 0,
      distillInputTokens: 0,
      distillOutputTokens: 0,
      distillUnreported: 0,
      distillSkipped: 0,
      distillBy: [],
    }
    const byProducer = new Map<string, ContextSpendByProducer>()

    for (const event of events) {
      switch (event.kind) {
        case "distill-call": {
          /*
           * Measured, not inferred: these are the provider's own figures off the reply
           * this harness received. A call it priced for nobody is counted separately
           * rather than added in as zero, so a reader can tell "cost nothing" from
           * "cannot be priced" - the difference decides whether §9.5's net saving is a
           * number or an anecdote.
           *
           * Grouped by producer as well, because the flat total describes a conversation
           * and the decision is per agent: `ORRERY_AGENT_OFFLOAD` moves the expert's view
           * only, so a mixed number cannot tell anyone which knob is worth turning.
           */
          const detail = JSON.parse(event.detail) as {
            input?: number | null
            output?: number | null
            producer?: string
          }
          const producer = typeof detail.producer === "string" && detail.producer.length > 0 ? detail.producer : "lead"
          const spend = byProducer.get(producer) ?? { producer, calls: 0, inputTokens: 0, outputTokens: 0, unreported: 0 }

          stats.distillCalls += 1
          spend.calls += 1
          if (typeof detail.input === "number") {
            stats.distillInputTokens += detail.input
            spend.inputTokens += detail.input
          } else stats.distillUnreported += 1
          if (typeof detail.output === "number") {
            stats.distillOutputTokens += detail.output
            spend.outputTokens += detail.output
          }
          if (typeof detail.input !== "number") spend.unreported += 1
          byProducer.set(producer, spend)
          break
        }
        case "offload":
          stats.offloaded += 1
          stats.tokensSaved += Number((JSON.parse(event.detail) as { tokens?: number }).tokens ?? 0)
          break
        case "duplicate-observation":
          stats.duplicateObservations += 1
          break
        case "dereference":
          stats.dereferences += 1
          break
        case "blind-write":
          stats.blindWrites += 1
          break
        case "distill-skip":
          stats.distillSkipped += 1
          break
      }
    }

    // Deterministic order, because the panel renders this list and a wire contract test
    // asserts it: lead first (it is the one the user is talking to), then experts by id.
    stats.distillBy = [...byProducer.values()].sort((left, right) => {
      if (left.producer === right.producer) return 0
      if (left.producer === LEAD_PRODUCER) return -1
      if (right.producer === LEAD_PRODUCER) return 1
      return left.producer < right.producer ? -1 : 1
    })

    return stats
  }

  /**
   * What distillation has already spent on this conversation, as the events recorded it.
   *
   * The budget check reads this instead of recounting from a column, because the events are
   * the only record of *attempts* - a call whose reply was prose cost input tokens and is
   * gone, and a count of successful upgrades would let a run of useless calls pass for a
   * run of free ones. Unpriced calls contribute their characters, converted the same way
   * the eligibility estimate is, so the token cap still bites on a provider that reports
   * no usage; that figure is labelled an estimate everywhere it is shown.
   */
  distillSpend(threadId: string): { calls: number; inputTokens: number; unpricedChars: number } {
    const events = this.db
      .prepare("select detail from context_events where thread_id = ? and kind = 'distill-call'")
      .all(threadId) as Array<{ detail: string }>

    let calls = 0
    let inputTokens = 0
    let unpricedChars = 0

    for (const event of events) {
      const detail = JSON.parse(event.detail) as { input?: number | null; inputChars?: number }
      calls += 1
      if (typeof detail.input === "number") inputTokens += detail.input
      else unpricedChars += typeof detail.inputChars === "number" ? detail.inputChars : 0
    }

    return { calls, inputTokens, unpricedChars }
  }

  /**
   * Whether this entry already had a distillation attempted - succeeded, failed, or
   * skipped by the budget. One attempt per entry is what makes the budget a real cap
   * instead of a suggestion, and it has to survive a restart: the events table is the
   * only durable record of what was already tried, and `dedupeKey` is what keeps a
   * retried insert from counting twice.
   */
  distillAttempted(threadId: string, id: string): boolean {
    const row = this.db
      .prepare("select 1 from context_events where thread_id = ? and kind = 'distill-call' and detail like ? limit 1")
      .get(threadId, `%"id":"${escapeLike(id)}"%`)
    return row !== undefined
  }

  /** Whether this entry was already skipped for a recorded reason (e.g. budget). */
  eventRecorded(threadId: string, kind: ContextEventKind, dedupeKey: string): boolean {
    const row = this.db
      .prepare("select 1 from context_events where thread_id = ? and kind = ? and dedupe_key = ? limit 1")
      .get(threadId, kind, dedupeKey)
    return row !== undefined
  }
}

interface StoreRow {
  id: string
  thread_id: string
  kind: ConclusionKind
  title: string
  summary: string
  body: string
  tool: string | null
  args_json: string | null
  resource_key: string | null
  subject: string | null
  content_hash: string | null
  tokens_body: number
  summary_kind: SummaryKind
  re_read_condition: string | null
  producer: string
  created_at: string
}

function toRecord(row: StoreRow): ConclusionRecord {
  return {
    id: row.id,
    threadId: row.thread_id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    body: row.body,
    summaryKind: row.summary_kind ?? "mechanical",
    ...(row.tool ? { tool: row.tool } : {}),
    ...(row.args_json ? { argsJson: row.args_json } : {}),
    ...(row.resource_key ? { resourceKey: row.resource_key } : {}),
    ...(row.subject ? { subject: row.subject } : {}),
    ...(row.content_hash ? { contentHash: row.content_hash } : {}),
    ...(row.re_read_condition ? { reReadCondition: row.re_read_condition } : {}),
    producer: row.producer,
    tokensBody: row.tokens_body,
    createdAt: row.created_at,
  }
}
