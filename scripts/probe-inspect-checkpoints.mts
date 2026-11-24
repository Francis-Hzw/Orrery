/*
 * Read a run's durable state at a granularity the product's read paths cannot express.
 *
 * Why this exists rather than a call into the harness: `readMessageLog`, `readState` and
 * `readPendingInterrupts` all filter `checkpoint_ns = ''`, while an expert's checkpoints
 * are written under a task-scoped `expert:<uuid>` namespace - one per delegation. So the
 * three questions that come up whenever a team run misbehaves - what a given expert was
 * shown, what its tools returned, and whether a pause inside it was recorded - have no
 * answer through the API. This script gets them by borrowing the checkpointer's own
 * handle and decoder, i.e. with the same serde the replay path uses.
 *
 * Two findings it produced (2026-11-24, against probe-expert-write.mts's leftovers):
 *
 * - inside `probe-handle#terra` a `read_conclusion` result carried the code that only the
 *   stored body has, with `producedBy:"read_file"` - which is what proves the expert
 *   reopened a handle the *lead* stored, through the production identity wiring.
 * - the `__interrupt__` write for an approval raised inside an expert sits under that
 *   expert's namespace and nowhere else, which is why the card never reaches the user and
 *   why the restart path cannot read it back either.
 *
 * Usage:
 *   pnpm --filter @orrery/harness exec tsx ../../scripts/probe-inspect-checkpoints.mts <checkpoints.sqlite>
 */
import process from "node:process"
import { NodeSqliteSaver } from "../packages/harness/src/persistence/checkpointer"

const file = process.argv[2]
if (file === undefined) {
  console.log("usage: tsx probe-inspect-checkpoints.mts <checkpoints.sqlite>")
  process.exit(1)
}

const reader = NodeSqliteSaver.fromFilePath(file, process.cwd()) as unknown as {
  db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } }
  serde: { loadsTyped: (type: string | undefined, blob: Uint8Array) => Promise<unknown> }
}

const text = (value: unknown): string => {
  const content = (value as { content?: unknown } | undefined)?.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join("")
  return JSON.stringify(value ?? "")
}

type Row = { thread_id: string; checkpoint_ns: string; checkpoint_id: string; type: string; checkpoint: Uint8Array; value?: Uint8Array }

const rows = reader.db
  .prepare("select thread_id, checkpoint_ns, checkpoint_id, type, checkpoint from checkpoints")
  .all() as unknown as Row[]

// Newest checkpoint per (thread, namespace): that is where the final transcript lives.
const newest = new Map<string, Row>()
for (const row of rows) {
  const key = row.thread_id + "|" + row.checkpoint_ns
  const before = newest.get(key)
  if (before === undefined || row.checkpoint_id > before.checkpoint_id) newest.set(key, row)
}

for (const entry of [...newest.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
  const key = entry[0]
  const row = entry[1]
  const split = key.indexOf("|")
  const thread = key.slice(0, split)
  const ns = key.slice(split + 1)
  const checkpoint = (await reader.serde.loadsTyped(row.type, row.checkpoint)) as { channel_values?: { messages?: unknown[] } }
  const messages = checkpoint.channel_values?.messages ?? []
  console.log("== thread " + thread + "  ns=" + (ns === "" ? "(空)" : ns) + "  消息数=" + messages.length)
  messages.forEach((message, index) => {
    const kind = (message as { getType?: () => string }).getType?.() ?? "?"
    const name = (message as { name?: string }).name ?? ""
    console.log("   [" + index + "] " + kind + " " + name + " :: " + text(message).slice(0, 200).replace(/\n/g, " / "))
  })
}

console.log("\n== __interrupt__ 写记录（任意 namespace）==")
const interrupted = reader.db
  .prepare("select thread_id, checkpoint_ns, checkpoint_id, type, value from writes where channel = '__interrupt__'")
  .all() as unknown as Row[]
console.log("条数:", interrupted.length)
for (const write of interrupted) {
  const decoded = await reader.serde.loadsTyped(write.type, write.value)
  console.log("   thread=" + write.thread_id + "  ns=" + (write.checkpoint_ns === "" ? "(空)" : write.checkpoint_ns))
  console.log("   值: " + JSON.stringify(decoded).slice(0, 300))
}
