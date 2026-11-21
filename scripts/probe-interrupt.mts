/*
 * Where a paused approval actually lives on disk.
 *
 * Replaying a conversation has to bring back the approval card, and there are
 * two ways to find the pending interrupt: ask the compiled graph
 * (`agent.getState().tasks[].interrupts`, the public API, which needs the lead
 * agent to exist) or read the checkpoint's pending writes directly (which works
 * even with no provider key configured). This prints what is really stored so
 * the choice is made on evidence rather than on which one is less code.
 *
 * Usage: pnpm --filter @orrery/harness exec tsx ../../scripts/probe-interrupt.mts [checkpoints.sqlite]
 * Then leave an approval unanswered in the app and run it again.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

const source = path.resolve(process.argv[2] ?? ".orrery/checkpoints.sqlite")
if (!fs.existsSync(source)) {
  console.error(`no database at ${source}`)
  process.exit(1)
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-probe-interrupt-")))
const copy = path.join(tmp, "checkpoints.sqlite")
for (const suffix of ["", "-wal", "-shm"]) {
  if (fs.existsSync(source + suffix)) fs.copyFileSync(source + suffix, copy + suffix)
}

const db = new DatabaseSync(copy)

const newest = db
  .prepare(
    `select thread_id, max(checkpoint_id) as checkpoint_id from checkpoints where checkpoint_ns = '' group by thread_id`,
  )
  .all() as unknown as Array<{ thread_id: string; checkpoint_id: string }>

console.log(`${newest.length} threads`)

for (const thread of newest) {
  const writes = db
    .prepare(
      `select task_id, idx, channel, type, value from writes
         where thread_id = ? and checkpoint_ns = ? and checkpoint_id = ?
         order by task_id, idx`,
    )
    .all(thread.thread_id, "", thread.checkpoint_id) as unknown as Array<{
    task_id: string
    idx: number
    channel: string
    type: string
    value: Uint8Array
  }>

  const channels = writes.map((row) => row.channel)
  const interesting = writes.filter((row) => row.channel.includes("interrupt") || row.channel.startsWith("__"))

  console.log(`\n### ${thread.thread_id.slice(0, 13)} · ${writes.length} writes · channels: ${[...new Set(channels)].join(", ") || "(none)"}`)

  for (const row of interesting) {
    const decoded = JSON.parse(new TextDecoder().decode(row.value))
    console.log(`  ${row.channel} [${row.type}] ->`, JSON.stringify(decoded).slice(0, 400))
  }
}

db.close()
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
