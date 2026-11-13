/*
 * Drives one real lead run with offload turned up high enough to bite, then
 * reads back what is on disk.
 *
 * The point is the pair of claims that unit tests cannot make: that the shaped
 * view actually reaches the model, and that it reaches the model *without*
 * leaving the recorded history shaped. So the script checks both sides - the
 * sidecar's own metric lines, and the bytes the checkpoint ended up holding.
 *
 * Usage: pnpm --filter @orrery/harness exec tsx ../../scripts/probe-context.mts
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { ContextStore } from "../packages/harness/src/context/store"
import { loadDotEnv, readConfig } from "../packages/harness/src/config"
import { tryCreateLeadRuntime } from "../packages/harness/src/graph/bootstrap"

const CODEWORD = "ORBITE-7741"

loadDotEnv()

const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-probe-")))
const workspace = path.join(tmpRoot, "ws")
const dataDir = path.join(tmpRoot, "data")
fs.mkdirSync(workspace, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

// Big enough to clear the lowered threshold several times over.
const body = [
  ...Array.from({ length: 40 }, (_, i) => `filler line ${i}: the quick brown fox jumps over the lazy dog`),
  `the codeword is ${CODEWORD}`,
  ...Array.from({ length: 40 }, (_, i) => `trailing line ${i}: pack my box with five dozen liquor jugs`),
].join("\n")
fs.writeFileSync(path.join(workspace, "notes.txt"), body, "utf8")

process.env.ORRERY_WORKSPACE = workspace
process.env.ORRERY_DATA_DIR = dataDir
process.env.ORRERY_OFFLOAD_THRESHOLD = "150"
process.env.ORRERY_OFFLOAD_LIVE_WINDOW = "0"
process.env.ORRERY_OFFLOAD_PROTECT = "0"

const threadId = `probe-${Date.now()}`

const PROMPT =
  "Use the read_file tool - not the shell - to read notes.txt in full. " +
  "Then read it a second time with read_file. Then tell me the codeword that " +
  "appears in it and how many lines the file has."

const runtime = tryCreateLeadRuntime(readConfig())

if (!runtime) {
  console.error("FAIL  lead runtime unavailable - check DEEPSEEK_API_KEY in .env")
  process.exitCode = 1
} else {
  await run(runtime)
}

async function run(fn: NonNullable<typeof runtime>): Promise<void> {
  console.log(`\n=== run ${threadId} ===`)

  let answer = ""
  const calls: string[] = []
  let request: { threadId: string; prompt: string; resume?: unknown } = { threadId, prompt: PROMPT }

  /*
   * A paused approval ends the stream, so the probe answers and re-enters. The
   * approval round trip is A5's subject, not this one's; here it only has to not
   * stop the run, and the answer is always allow because the probe's own fixture
   * directory is the only thing the agent can touch.
   */
  for (let turn = 0; turn < 8; turn++) {
    const pending: string[] = []

    for await (const event of fn(request)) {
      if (event.kind === "tool-call") {
        calls.push(event.name)
        const result = event.result.replace(/\s+/g, " ").slice(0, 110)
        console.log(`  [tool] ${event.name} ${event.args.slice(0, 90)}\n         -> ${result}`)
      } else if (event.kind === "text") {
        answer += event.delta
      } else {
        pending.push(event.interrupt.id)
        console.log(`  [approval] ${event.interrupt.message}`)
      }
    }

    if (pending.length === 0) break
    request = { threadId, prompt: "", resume: { outcome: "allow" } }
  }

  console.log(`\n=== answer ===\n${answer.trim()}`)

  const store = ContextStore.fromFilePath(path.join(dataDir, "context.sqlite"))
  console.log("\n=== context store ===")
  console.log(JSON.stringify(store.stats(threadId), null, 2))
  store.close()

  const db = new DatabaseSync(path.join(dataDir, "context.sqlite"))
  const rows = db
    .prepare("select id, tool, title, length(body) as bytes from conclusions where thread_id = ? order by created_at")
    .all(threadId) as Array<{ id: string; tool: string | null; title: string; bytes: number }>
  for (const row of rows) {
    console.log(`  #${row.id} ${row.tool ?? "?"} ${row.title} body=${row.bytes}B`)
  }
  db.close()

  console.log("\n=== on-disk history (checkpoints) ===")
  const bytes = readCheckpointBytes()
  console.log(`  codeword present in checkpoint: ${bytes.includes(Buffer.from(CODEWORD, "utf8"))}`)
  console.log(`  "[offloaded" present in checkpoint: ${bytes.includes(Buffer.from("[offloaded", "utf8"))}`)
  console.log(`  tool calls made, in order: ${calls.join(", ") || "none"}`)

  const dereferenced = calls.includes("read_conclusion")
  const kept = bytes.includes(Buffer.from(CODEWORD, "utf8")) && !bytes.includes(Buffer.from("[offloaded", "utf8"))
  const recalled = answer.includes(CODEWORD)

  console.log("\n=== verdict ===")
  console.log(`  model opened a handle it was given: ${dereferenced}`)
  console.log(`  full body still recorded, no handles in state: ${kept}`)
  console.log(`  answered with the codeword: ${recalled}`)
  // Offload that costs the agent the answer is not offload, it is amnesia; and
  // handles leaking into the recorded history would break replay. Both are
  // required, the dereference is interesting but not sufficient on its own.
  if (!kept || !recalled) process.exitCode = 1
  console.log(`\n  data left in ${tmpRoot} (databases stay open for the process lifetime)`)
}

/** WAL is on, so the newest rows may still be sitting in the -wal file. */
function readCheckpointBytes(): Buffer {
  const files = ["checkpoints.sqlite", "checkpoints.sqlite-wal"]
  return Buffer.concat(
    files
      .map((name) => path.join(dataDir, name))
      .filter((file) => fs.existsSync(file))
      .map((file) => fs.readFileSync(file)),
  )
}
