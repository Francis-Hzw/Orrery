/*
 * What a checkpointed message actually looks like, read off disk.
 *
 * The history replay needs a LangGraph message -> AG-UI message mapping, and the
 * fields that mapping rests on (`id`, `tool_calls[].id/args`, `tool_call_id`)
 * are not visible in the declarations the code compiles against: the checkpointer
 * hands back whatever the serde reconstructed, and the reader in
 * `checkpointer.ts` deliberately narrows everything to a truncated preview.
 *
 * So this dumps the real shapes. It copies the database aside first - the dev one
 * is live, and a probe has no business touching a WAL another process owns.
 *
 * Usage: pnpm --filter @orrery/harness exec tsx ../../scripts/probe-history.mts [path/to/checkpoints.sqlite]
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { NodeSqliteSaver } from "../packages/harness/src/persistence/checkpointer"

const source = process.argv[2] ?? path.join("packages", "harness", ".orrery", "checkpoints.sqlite")
const absolute = path.resolve(source)
if (!fs.existsSync(absolute)) {
  console.error(`no database at ${absolute}`)
  process.exit(1)
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-probe-history-")))
const copy = path.join(tmp, "checkpoints.sqlite")
for (const suffix of ["", "-wal", "-shm"]) {
  if (fs.existsSync(absolute + suffix)) fs.copyFileSync(absolute + suffix, copy + suffix)
}

const saver = NodeSqliteSaver.fromFilePath(copy)
// Reached through an instance because a root-level script cannot resolve the
// langchain packages on its own - pnpm only exposes them to packages/harness.
const serde = (saver as unknown as {
  serde: { loadsTyped: (type: string, blob: Uint8Array) => Promise<unknown> }
}).serde

const db = (saver as unknown as { db: { prepare: (sql: string) => { all: () => unknown[] } } }).db
const rows = db
  .prepare(
    `select c.thread_id as thread_id, c.type as type, c.checkpoint as checkpoint
       from checkpoints c
       join (select thread_id, max(checkpoint_id) as latest from checkpoints where checkpoint_ns = '' group by thread_id) m
         on m.thread_id = c.thread_id and m.latest = c.checkpoint_id`,
  )
  .all() as unknown as Array<{ thread_id: string; type: string; checkpoint: Uint8Array }>

const brief = (value: unknown, max = 100): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value)
  if (typeof text !== "string") return `‹${typeof value}›`
  return text.length > max ? `${text.slice(0, max)}…` : text
}

console.log(`${rows.length} threads with a checkpoint`)

for (const row of rows) {
  const checkpoint = (await serde.loadsTyped(row.type, row.checkpoint)) as {
    channel_values?: Record<string, unknown>
  }
  const messages = Array.isArray(checkpoint.channel_values?.messages)
    ? (checkpoint.channel_values.messages as Array<Record<string, unknown>>)
    : []
  console.log(`\n### thread ${row.thread_id} · ${messages.length} messages`)

  for (const message of messages) {
    const fields: string[] = []
    for (const key of ["id", "type", "name", "tool_call_id", "status"]) {
      const value = message[key]
      if (typeof value === "string" && value.length > 0) fields.push(`${key}=${brief(value, 40)}`)
    }
    for (const key of ["additional_kwargs", "response_metadata", "usage_metadata"]) {
      const value = message[key]
      if (value && typeof value === "object" && Object.keys(value).length > 0) fields.push(`${key}{${Object.keys(value).join(",")}}`)
    }
    const toolCalls = message["tool_calls"]
    console.log(
      `- ctor=${(message as { constructor?: { name?: string } }).constructor?.name}` +
        ` content:${typeof message["content"]}=${brief(message["content"], 70)}` +
        (Array.isArray(toolCalls) && toolCalls.length > 0 ? ` tool_calls=${brief(toolCalls, 160)}` : "") +
        (fields.length > 0 ? ` | ${fields.join(" ")}` : ""),
    )
  }
}

saver.close()
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
