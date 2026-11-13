import { mkdirSync } from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export type ConclusionKind = "tool-result" | "agent-conclusion" | "moa-reference"

export type ContextEventKind = "offload" | "duplicate-observation" | "dereference" | "blind-write"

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
  createdAt: string
}

export interface SearchedConclusion {
  id: string
  title: string
  summary: string
  tool?: string
  resourceKey?: string
  subject?: string
  tokensBody: number
  createdAt: string
}

interface SearchRow {
  id: string
  title: string
  summary: string
  tool: string | null
  resource_key: string | null
  subject: string | null
  tokens_body: number
  created_at: string
}

/** `%` and `_` are LIKE's own syntax; `"` and `\` would break the escape clause. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

export interface ContextStats {
  threadId: string
  offloaded: number
  tokensSaved: number
  duplicateObservations: number
  dereferences: number
  blindWrites: number
  stored: number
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
   */
  upsert(input: Omit<ConclusionRecord, "id" | "createdAt">): { id: string; created: boolean } {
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
            resource_key, subject, content_hash, tokens_body, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        new Date().toISOString(),
      )

    return { id, created: true }
  }

  /**
   * Fetches one stored body, but only within the thread that created it. The id
   * is not a capability: handing thread B a body thread A cached would import a
   * stale understanding of a different project, and the user would have no way
   * to see that it happened.
   */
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

    params.push(Math.min(Math.max(input.limit ?? 10, 1), 50))

    const rows = this.db
      .prepare(
        `select id, title, summary, tool, resource_key, subject, tokens_body, created_at
         from conclusions where ${where.join(" and ")}
         order by created_at desc limit ?`,
      )
      .all(...params) as unknown as SearchRow[]

    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      summary: row.summary,
      ...(row.tool ? { tool: row.tool } : {}),
      ...(row.resource_key ? { resourceKey: row.resource_key } : {}),
      ...(row.subject ? { subject: row.subject } : {}),
      tokensBody: row.tokens_body,
      createdAt: row.created_at,
    }))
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

    const stats: ContextStats = {
      threadId,
      offloaded: 0,
      tokensSaved: 0,
      duplicateObservations: 0,
      dereferences: 0,
      blindWrites: 0,
      stored: this.count(threadId),
    }

    for (const event of events) {
      switch (event.kind) {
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
      }
    }

    return stats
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
    ...(row.tool ? { tool: row.tool } : {}),
    ...(row.args_json ? { argsJson: row.args_json } : {}),
    ...(row.resource_key ? { resourceKey: row.resource_key } : {}),
    ...(row.subject ? { subject: row.subject } : {}),
    ...(row.content_hash ? { contentHash: row.content_hash } : {}),
    tokensBody: row.tokens_body,
    createdAt: row.created_at,
  }
}
