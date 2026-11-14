/*
 * Drives two real lead turns against a fixture file, then reads back what is on
 * disk.
 *
 * The point is the pair of claims unit tests cannot make: that the shaped view
 * actually reaches the model, and that it reaches the model *without* leaving the
 * recorded history shaped. Turn one reads the same file twice, which is where
 * offload and the duplicate pointer live; turn two asks what the index holds and
 * fails unless the agent searches instead of re-reading. The history check
 * decodes the checkpoint's message list rather than grepping the file, because
 * the agent quotes markers in its own prose and that is allowed to persist.
 *
 * Usage: pnpm --filter @orrery/harness exec tsx ../../scripts/probe-context.mts
 * Set ORRERY_OFFLOAD_PROTECT=0 in the caller's environment to force the loss
 * marker and the dereference path instead of the duplicate pointer.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { ContextStore } from "../packages/harness/src/context/store"
import { textContent } from "../packages/harness/src/context/offload"
import { loadDotEnv, readConfig } from "../packages/harness/src/config"
import { NodeSqliteSaver } from "../packages/harness/src/persistence/checkpointer"
import { tryCreateHarness } from "../packages/harness/src/graph/bootstrap"
import { answerApproval } from "./probe-approval.mts"

const CODEWORD = "ORBITE-7741"

/** Just enough of BaseMessage to ask what kind of message a checkpoint recorded. */
interface StoredMessage {
  getType?(): string
  content: unknown
}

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
// Deliberately not set: the protection dial stays at its production default, so
// what this probe shows is what a real run does. Set ORRERY_OFFLOAD_PROTECT=0 in
// the caller's environment to force the loss-marker path instead.

const threadId = `probe-${Date.now()}`

const PROMPT =
  "Use the read_file tool - not the shell - to read notes.txt in full. " +
  "Then read it a second time with read_file. Then tell me the codeword that " +
  "appears in it and how many lines the file has."

const { lead: runtime } = tryCreateHarness(readConfig())

if (!runtime) {
  console.error("FAIL  lead runtime unavailable - check DEEPSEEK_API_KEY in .env")
  process.exitCode = 1
} else {
  await run(runtime)
}

/** One user turn, driven to completion, answering any approval with allow. */
async function drive(fn: NonNullable<typeof runtime>, prompt: string, calls: string[]): Promise<string> {
  let answer = ""
  let request: { threadId: string; prompt: string; resume?: unknown } = { threadId, prompt }

  /*
   * A paused approval ends the stream, so the probe answers and re-enters. The
   * approval round trip is A5's subject, not this one's; here it only has to not
   * stop the run. Answers are per level, not a blanket allow - see
   * probe-approval.mts.
   */
  for (let turn = 0; turn < 8; turn++) {
    const pending: Array<{ id: string; metadata?: unknown }> = []

    for await (const event of fn(request)) {
      if (event.kind === "tool-call") {
        calls.push(event.name)
        const result = event.result.replace(/\s+/g, " ").slice(0, 110)
        console.log(`  [tool] ${event.name} ${event.args.slice(0, 90)}\n         -> ${result}`)
      } else if (event.kind === "text") {
        answer += event.delta
      } else {
        pending.push({ id: event.interrupt.id, metadata: event.interrupt.metadata })
      }
    }

    if (pending.length === 0) break
    // Not a blanket allow: see probe-approval.mts for why that was wrong.
    const decision = answerApproval(pending[0] ?? {})
    console.log(`  [approval ${decision.outcome}] ${decision.outcome === "deny" ? decision.note : pending[0]?.id}`)
    request = { threadId, prompt: "", resume: decision }
  }

  return answer
}

async function run(fn: NonNullable<typeof runtime>): Promise<void> {
  console.log(`\n=== run ${threadId} ===`)

  const calls: string[] = []
  const answer = await drive(fn, PROMPT, calls)

  console.log(`\n=== answer ===\n${answer.trim()}`)

  /*
   * Second turn, same thread. The index is only worth having if the agent can
   * ask it what it holds without re-reading anything - "what do I have about
   * auth" is the question the offloaded marker cannot answer, since a marker
   * names one call. Re-reading is the failure this is meant to prevent, so the
   * check is that read_file is not called again here.
   */
  console.log(`\n=== search turn ===`)
  const searchCalls: string[] = []
  const searched = await drive(
    fn,
    "Do not read any file and do not re-run any earlier command. Use search_conclusions to list what this " +
      "conversation has offloaded about notes.txt, then tell me the stored id and roughly how big it is.",
    searchCalls,
  )
  console.log(`  calls: ${searchCalls.join(", ") || "none"}`)
  console.log(`  answer: ${searched.replace(/\s+/g, " ").slice(0, 220)}`)

  /*
   * Distillation is deliberately off the critical path - a provider hiccup must
   * not reach the run - so the probe waits for it before reading the index back.
   * A real session needs no such wait: the entry improves on whichever render
   * happens to come after, which is what turn two above is evidence of.
   */
  await new Promise((resolve) => setTimeout(resolve, 3_000))

  const store = ContextStore.fromFilePath(path.join(dataDir, "context.sqlite"))
  const stats = store.stats(threadId)
  console.log("\n=== context store ===")
  console.log(JSON.stringify(stats, null, 2))
  store.close()

  const db = new DatabaseSync(path.join(dataDir, "context.sqlite"))
  const rows = db
    .prepare(
      `select id, tool, title, summary_kind, re_read_condition, length(body) as bytes
       from conclusions where thread_id = ? order by created_at`,
    )
    .all(threadId) as Array<{
    id: string
    tool: string | null
    title: string
    summary_kind: string
    re_read_condition: string | null
    bytes: number
  }>
  for (const row of rows) {
    console.log(`  #${row.id} ${row.tool ?? "?"} ${row.title} body=${row.bytes}B [${row.summary_kind}]`)
    if (row.re_read_condition) console.log(`      重开条件: ${row.re_read_condition}`)
  }
  db.close()

  /*
   * The invariant offload is built on: the recorded history holds what actually
   * happened, and only the assembled view is shaped. It has to be checked against
   * the decoded message list, not by grepping the database bytes - the agent
   * quotes markers in its own prose, which is an AIMessage and perfectly fine to
   * keep. A marker inside a *tool result* is the failure.
   */
  console.log("\n=== on-disk history (decoded checkpoint) ===")
  const saver = NodeSqliteSaver.fromFilePath(path.join(dataDir, "checkpoints.sqlite"))
  const tuple = await saver.getTuple({ configurable: { thread_id: threadId } })
  const stored = ((tuple?.checkpoint.channel_values as { messages?: StoredMessage[] } | undefined)?.messages ?? [])
    .filter((message) => typeof message.getType === "function")
    .map((message) => ({ kind: message.getType(), text: textContent(message.content) }))
  saver.close()

  const toolResults = stored.filter((message) => message.kind === "tool")
  const markersInToolResults = toolResults.filter(
    (message) => message.text.startsWith("[offloaded") || message.text.startsWith("[已去重"),
  )
  const bodiesKept = toolResults.filter((message) => message.text.includes(CODEWORD))

  console.log(`  messages recorded: ${stored.length} (${toolResults.length} tool results)`)
  for (const message of toolResults) {
    const shape = message.text.startsWith("[") ? `MARKER ${message.text.slice(0, 12)}` : `${message.text.length}B body`
    console.log(`    ${shape}`)
  }
  console.log(`  tool results still carrying the full body: ${bodiesKept.length}`)
  console.log(`  tool results replaced by a marker: ${markersInToolResults.length}`)
  console.log(`  tool calls made, in order: ${calls.join(", ") || "none"}`)

  const dereferenced = calls.includes("read_conclusion")
  const kept = markersInToolResults.length === 0 && bodiesKept.length >= 1
  const recalled = answer.includes(CODEWORD)

  console.log("\n=== verdict ===")
  /*
   * Whether a dereference is wanted depends on the protection dial, so it is
   * reported rather than gated: with protection on the identical copy is still
   * verbatim in the view and refetching would be the bug; with it off the content
   * really is gone and a dereference is the recovery path working.
   */
  console.log(`  model took a round trip to refetch (want false with protection on): ${dereferenced}`)
  console.log(`  recorded tool results hold the body, none hold a marker: ${kept}`)
  console.log(`  answered with the codeword: ${recalled}`)
  console.log(`  blind writes counted (must stay 0): ${stats.blindWrites}`)
  // Gated, and now reliably: the call starts during turn one and this is read
  // after turn two plus the wait above, so a zero means the distiller is broken
  // rather than slow. A previous version of this probe reported 0/1 mid-flight
  // and read as though nothing worked.
  console.log(`  index entries written with judgement: ${stats.distilled}/${stats.stored}`)

  const askedTheIndex = searchCalls.includes("search_conclusions")
  const rereadInstead = searchCalls.some((name) => name === "read_file" || name === "shell")
  const namedId = rows.some((row) => searched.includes(row.id))
  console.log(`  asked the index what it holds: ${askedTheIndex}`)
  console.log(`  re-read a file instead of searching (want false): ${rereadInstead}`)
  console.log(`  quoted back a real stored id from the results: ${namedId}`)

  /*
   * Offload that costs the agent the answer is not offload, it is amnesia; a
   * marker inside a recorded tool result would break replay; and with protection
   * on a blind write is an invariant violation, not an efficiency question. The
   * dereference is reported but not gated - see above.
   */
  if (!kept || !recalled || stats.blindWrites !== 0) process.exitCode = 1
  if (!askedTheIndex || rereadInstead || !namedId) process.exitCode = 1
  if (stats.stored > 0 && stats.distilled === 0) process.exitCode = 1
  console.log(`\n  data left in ${tmpRoot} (databases stay open for the process lifetime)`)
}
