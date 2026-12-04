import { AIMessage, ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import { checkContainment } from "../permissions/paths"
import { fileSubject, type FileCoverage } from "./coverage"
import { LEAD_PRODUCER } from "./store"
import type { ContextStore } from "./store"
import { contentHash, estimateTokens, estimateMessagesTokens } from "./tokens"

/**
 * The model's view of its own history.
 *
 * This is the only place offload happens, and it is a pure function over the
 * message list: it never writes back to graph state. Rewriting history in
 * state would make checkpoint replay produce different results than the run
 * that was recorded, and would show the user handles instead of what the agent
 * actually said.
 *
 * It is also the measurement point, because it sees the whole conversation on
 * every turn: duplicate observations and blind writes are both visible here
 * without instrumenting the tool layer.
 */

export interface OffloadOptions {
  threadId: string
  runId: string
  /** The run's workspace; relative paths must canonicalise against this. */
  cwd: string
  /** Bodies at or below this estimated size stay verbatim - offloading them costs more than it saves. */
  thresholdTokens?: number
  /** How many most-recent tool results are never offloaded. */
  liveWindow?: number
  /**
   * Keep one live observation per subject (one file, one tool) forever, so the
   * agent can never lose its only view of something it might edit.
   *
   * The cost is real and was accepted on 2026-11-13: with this on, a file read
   * exactly once is never offloaded, so a session that touches many files once
   * saves almost nothing. That is the intended trade - savings then come from
   * repeat reads, which is where the duplicate-work fix lives anyway - and it is
   * what makes `blindWrites` an invariant to assert rather than a rate to watch.
   */
  protectNewestPerSubject?: boolean
  /**
   * Show every observation verbatim: nothing is replaced, nothing new is stored.
   *
   * The pass still runs, because everything else it produces is wanted - the coverage
   * map, the duplicate and dereference counts. This switches off only the eviction,
   * which is the one part that changes what the model can see. Used for an expert's
   * view: its hop is short and bounded, and a file it read is still verbatim in front of
   * it, so the ledger's answer about it is exact rather than estimated.
   */
  verbatim?: boolean
  /**
   * Whose view this render is, recorded on every conclusion it stores.
   *
   * The store is keyed by conversation because a handle the lead hands an expert has to
   * resolve there, so this is the only thing that can keep one agent's bulk reads out of
   * another's browsing list once experts are allowed to offload at all.
   */
  producer?: string
  /** Emergency budget: may evict old protected reads, never recent results. */
  maxViewTokens?: number
  /** Reduced history is a second render of observations already counted above. */
  recordObservationEvents?: boolean
}

export interface OffloadReport {
  messages: BaseMessage[]
  /**
   * Messages swapped for a handle on this render. Three identical reads of one
   * file replace two messages but store one conclusion, so this is not the
   * same number as `offloaded` and conflating them would make every later
   * statistic ambiguous.
   */
  replaced: number
  /** New conclusions written to the store on this render. */
  offloaded: number
  tokensSaved: number
  duplicates: number
  blindWrites: number
  dereferences: number
  /**
   * Stored entries shown in this view that are still carrying a mechanical
   * summary. The view cannot improve them - it has no business calling a model -
   * so it names them and the runtime decides whether to spend the call.
   */
  distillPending: string[]
  /**
   * Per file, whether every line is still in front of the model. Produced here
   * because only this pass knows what it just replaced; consumed by `write_file`.
   */
  coverage: Map<string, FileCoverage>
  decisions: { tool: string; action: string; count: number }[]
}

// The offline replay against the checked-in source corpus found that 1,500 left
// recurring 512–1,499-token reads in the prompt, while 512 kept one-shot reads
// protected and reduced repeated-read context. This is still our estimate, not
// a provider token count.
const DEFAULT_THRESHOLD = 512
const DEFAULT_LIVE_WINDOW = 3

/**
 * What a message's content is worth *showing to a model or to the store*.
 *
 * Structured blocks that are not text are kept as JSON, because a tool result
 * with an object in it is information the lead cannot recover any other way.
 * A model's working-out is the one exception: measured on `provider=custom` with
 * `protocol=anthropic`, a seat's answer arrives as
 * `[{type:"thinking",…},{type:"text",…}]`, and without this exclusion every
 * panel answer the lead reads carries a JSON dump of the seat's reasoning in
 * front of its answer - and the distiller's `parseEntry` fails on the same
 * string, silently downgrading every index entry to the mechanical summary.
 *
 * Reasoning is not part of what another model is being asked to use.
 */
export function textContent(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part

        const block = part as { type?: unknown; text?: unknown } | null
        if (block?.type === "thinking" || block?.type === "redacted_thinking") return ""

        return typeof block?.text === "string" ? block.text : JSON.stringify(part)
      })
      .join("")
  }
  return JSON.stringify(content ?? "")
}

interface Observation {
  index: number
  tool: string
  args: Record<string, unknown>
  body: string
  resourceKey: string
  subject: string
  hash: string
  tokens: number
  /**
   * Whether this observation is a view the agent holds, as opposed to the
   * receipt a write leaves behind. Only views can stand in as "the agent still
   * has this file live" - a write's own result message is what the blind-write
   * check is asking about, so counting it as protection would be circular.
   */
  isView: boolean
}
const bodyEstimates = new WeakMap<ToolMessage, { body: string; tokens: number }>()

export function renderForModel(
  messages: BaseMessage[],
  store: ContextStore,
  options: OffloadOptions,
): OffloadReport {
  const threshold = options.thresholdTokens ?? DEFAULT_THRESHOLD
  const liveWindow = options.liveWindow ?? DEFAULT_LIVE_WINDOW

  const callsById = toolCalls(messages)
  const observations = collect(messages, callsById, options.cwd, options.threadId, store)

  // Two granularities, two different jobs.
  //   subject (the file alone) decides protection: whether the agent still holds
  //     any live view of something it might edit.
  //   resourceKey (window-exact) decides duplicate detection further down: a
  //     re-read of the same bytes of the same range is wasted work, while a
  //     different range is complementary content, not a repeat.
  const newestBySubject = new Map<string, number>()
  for (const observation of observations) {
    if (!observation.isView) continue
    newestBySubject.set(observation.subject, observation.index)
  }

  const protectNewest = options.protectNewestPerSubject ?? true
  // Counted in observations, not messages: `liveWindow: 3` means "the three
  // most recent tool results", so the comparison below is against an
  // observation ordinal. Against a message index it would silently widen by
  // every AIMessage in between - and never reach zero.
  const liveFloor = observations.length - liveWindow
  const dropped = new Map<number, { id: string; observation: Observation }>()
  const report: OffloadReport = {
    messages,
    replaced: 0,
    offloaded: 0,
    tokensSaved: 0,
    duplicates: 0,
    blindWrites: 0,
    dereferences: 0,
    distillPending: [],
    coverage: new Map(),
    decisions: [],
  }

  // Dereferences are counted here rather than inside the tool: the view already
  // sees every read_conclusion result, so the tool needs no thread identity
  // plumbed into it just to keep score.
  for (const observation of observations) {
    if (observation.tool !== "read_conclusion") continue
    report.dereferences += 1
    if (options.recordObservationEvents !== false) store.record({
      threadId: options.threadId,
      runId: options.runId,
      kind: "dereference",
      detail: { id: String(observation.args.id ?? ""), index: observation.index },
      dedupeKey: `${String(observation.args.id ?? "")}:${observation.index}`,
    })
  }

  // resourceKey + contentHash -> the first message index that showed it.
  const seen = new Map<string, number>()

  for (const [ordinal, observation] of observations.entries()) {
    const isLive = ordinal >= liveFloor
    // newestBySubject only ever holds view indices, so a write result can never
    // match here and needs no guard of its own.
    const isProtected = protectNewest && newestBySubject.get(observation.subject) === observation.index
    /*
     * A dereference is the recovery path, so dropping it again would leave the
     * agent holding a handle to reopen the thing it just paid a round trip to
     * open: fetch, offload, fetch, until the recursion limit. It is also already
     * counted as `dereferences`, so charging it as a duplicate too would leave a
     * number nobody can act on.
     */
    const isRecovery = observation.tool === "read_conclusion"

    // 1. duplicate: the same resource with the same bytes has already been seen
    //    earlier in this conversation. Detection is deliberately in-render rather
    //    than against the store - a stored row would match the offloaded message
    //    it came from and score a repeat that never happened. A changed hash is a
    //    refresh, not a duplicate, and an empty result wasted nothing worth
    //    counting.
    if (observation.tokens > 0 && !isRecovery) {
      const key = dedupeKey(observation)
      const first = seen.get(key)

      if (first !== undefined) {
        report.duplicates += 1
        // The event insert is deduped so `stats()` stays honest across the many
        // renders one conversation goes through; the report is not, because it
        // answers "what is in this view", not "what is new since last time".
        if (options.recordObservationEvents !== false) store.record({
          threadId: options.threadId,
          runId: options.runId,
          kind: "duplicate-observation",
          detail: {
            tool: observation.tool,
            resourceKey: observation.resourceKey,
            index: observation.index,
            firstSeenAt: first,
          },
          dedupeKey: `${observation.resourceKey}:${observation.hash}:${observation.index}`,
        })
      } else {
        seen.set(key, observation.index)
      }
    }

    if (options.verbatim === true || isRecovery || observation.tokens < threshold || isProtected || isLive) continue

    evict(observation)
  }

  function evict(observation: Observation): void {
    const recovery = observation.tool === "read_conclusion" ? parseObject(observation.body) : null
    const body = typeof recovery?.body === "string" ? recovery.body : observation.body
    const { id, created } = store.upsert({
      threadId: options.threadId,
      producer: options.producer ?? LEAD_PRODUCER,
      kind: "tool-result",
      title: `${observation.tool} ${summariseArgs(observation.args)}`,
      summary: mechanicalSummary(observation),
      body,
      tool: typeof recovery?.producedBy === "string" ? recovery.producedBy : observation.tool,
      argsJson: JSON.stringify(observation.args),
      resourceKey: observation.resourceKey,
      subject: observation.subject,
      contentHash: observation.hash,
      tokensBody: observation.tokens,
    })

    dropped.set(observation.index, { id, observation })
    report.replaced += 1
    report.tokensSaved += observation.tokens

    if (created) {
      report.offloaded += 1
      store.record({
        threadId: options.threadId,
        runId: options.runId,
        kind: "offload",
        detail: { id, tokens: observation.tokens, tool: observation.tool },
        dedupeKey: id,
      })
    }
  }

  /*
   * What a dropped result gets replaced *by* cannot be decided while dropping
   * it, because the honest answer depends on whether an identical copy survives
   * elsewhere in this same view. Saying "you no longer hold this" about the
   * second of two identical reads - when protection kept the other one verbatim
   * - tells the model to go fetch content it can already read, which is exactly
   * the waste the duplicate detection exists to remove.
   */
  const buildMarkers = (): Map<number, string> => {
    const surviving = new Set(
      observations.filter((observation) => !dropped.has(observation.index)).map(dedupeKey),
    )
    const replaced = new Map<number, string>()
    for (const [index, entry] of dropped) {
      /*
       * The stored row is the authority on what the entry says, so the marker reads
       * its summary from there rather than recomputing the mechanical one. That is
       * what lets a distillation that finished after this message was written
       * improve the text the model sees, without anything rewriting history.
       */
      const record = store.get(options.threadId, entry.id)

      const facts: MarkerFacts = {
        id: entry.id,
        tool: entry.observation.tool,
        args: entry.observation.args,
        summary: record?.summary ?? mechanicalSummary(entry.observation),
        ...(record?.reReadCondition ? { reReadCondition: record.reReadCondition } : {}),
      }

      replaced.set(index, surviving.has(dedupeKey(entry.observation)) ? duplicateText(facts) : handleText(facts))
    }
    return replaced
  }
  let replaced = buildMarkers()
  if (options.maxViewTokens !== undefined && options.verbatim !== true) {
    const newestRecovery = observations.findLast((observation) => observation.tool === "read_conclusion")?.index
    // Use real marker sizes, including summaries and arguments, under pressure.
    const originalTokens = estimateMessagesTokens(messages)
    const projected = (): number => originalTokens - [...dropped.values()].reduce((sum, item) => sum + item.observation.tokens, 0) +
      [...replaced.values()].reduce((sum, marker) => sum + estimateTokens(marker), 0)
    for (const [ordinal, observation] of observations.entries()) {
      if (projected() <= options.maxViewTokens) break
      if (ordinal >= liveFloor || dropped.has(observation.index) || observation.tokens <= 256) continue
      if (observation.index === newestRecovery) continue
      evict(observation)
      replaced = buildMarkers()
    }
  }
  for (const entry of dropped.values()) {
    const record = store.get(options.threadId, entry.id)
    if (record && record.summaryKind !== "distilled") report.distillPending.push(entry.id)
  }

  // 2. blind writes: the agent asked to write a file while holding no live
  //    observation of it, because the only one it had was just offloaded away.
  // Emergency eviction cannot retroactively make a completed historical write blind.
  report.blindWrites = options.maxViewTokens === undefined && options.recordObservationEvents !== false
    ? countBlindWrites(messages, callsById, observations, replaced, options, store) : 0

  /*
   * 3. what the model is being shown about each file, published to the write
   *    guard instead of being recomputed there. The answer depends on this
   *    render: an observation that was just replaced by a handle is not
   *    something the agent can rewrite a whole file from, however recently it
   *    read it, and a guard that looked only at the message list would miss that.
   */
  report.coverage = fileCoverage(observations, replaced)
  const decisions = new Map<string, { tool: string; action: string; count: number }>()
  observations.forEach((observation, ordinal) => {
    const action = dropped.has(observation.index) ? "已搬出" : observation.tool === "read_conclusion" ? "保留取回内容" :
      ordinal >= liveFloor ? "保留最近结果" : protectNewest && newestBySubject.get(observation.subject) === observation.index ? "保留最新资源读取" : "保留原文"
    const key = observation.tool + ":" + action
    const previous = decisions.get(key)
    if (previous) previous.count += 1
    else decisions.set(key, { tool: observation.tool, action, count: 1 })
  })
  report.decisions = [...decisions.values()]

  if (replaced.size === 0) return report

  const next = messages.map((message, index) => {
    const handle = replaced.get(index)
    if (handle === undefined) return message
    const original = message as ToolMessage
    return new ToolMessage({
      content: handle,
      tool_call_id: original.tool_call_id,
      name: original.name,
      ...(original.id === undefined ? {} : { id: original.id }),
      status: original.status,
    })
  })

  return { ...report, messages: next }
}

function toolCalls(messages: BaseMessage[]): Map<string, { name: string; args: Record<string, unknown> }> {
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>()
  for (const message of messages) {
    if (!(message instanceof AIMessage)) continue
    for (const call of message.tool_calls ?? []) {
      if (call.id) calls.set(call.id, { name: call.name ?? "tool", args: call.args ?? {} })
    }
  }
  return calls
}

function collect(
  messages: BaseMessage[],
  callsById: Map<string, { name: string; args: Record<string, unknown> }>,
  cwd: string,
  threadId: string,
  store: ContextStore,
): Observation[] {
  const found: Observation[] = []

  messages.forEach((message, index) => {
    if (!(message instanceof ToolMessage)) return
    const call = message.tool_call_id ? callsById.get(message.tool_call_id) : undefined
    const tool = call?.name ?? message.name ?? "tool"
    const args = call?.args ?? {}
    const body = textContent(message.content)
    const identity = identityOf(tool, args, body, cwd, threadId, store)
    let cached = bodyEstimates.get(message)
    if (!cached || cached.body !== body) {
      cached = { body, tokens: estimateTokens(body) }
      bodyEstimates.set(message, cached)
    }

    found.push({
      index,
      tool,
      args,
      body,
      ...identity,
      tokens: cached.tokens,
    })
  })

  return found
}

/**
 * A `read_conclusion` result is the agent looking at a stored resource again, so
 * it takes that resource's identity rather than inventing its own. Without this
 * the dereference is an anonymous new resource: the same bytes land in the store
 * twice, it is not recognised as the newest live view of the file it names, and a
 * write that legitimately follows it is scored as a blind one. Borrowing the
 * content hash is what lets `upsert` return the existing row instead of a copy.
 */
function identityOf(
  tool: string,
  args: Record<string, unknown>,
  body: string,
  cwd: string,
  threadId: string,
  store: ContextStore,
): { resourceKey: string; subject: string; hash: string; isView: boolean } {
  const base = identify(tool, args, cwd)
  const record = tool === "read_conclusion" ? store.get(threadId, String(args.id ?? "")) : undefined

  if (record?.resourceKey && record.subject && record.contentHash) {
    const recovery = parseObject(body)
    if (recovery?.partial === true) {
      // A recovered fragment must never deduplicate against, or stand in for, the full snapshot.
      return { resourceKey: record.resourceKey + ":slice:" + contentHash(body), subject: record.subject,
        hash: contentHash(body), isView: base.isView }
    }
    return {
      resourceKey: record.resourceKey,
      subject: record.subject,
      hash: record.contentHash,
      isView: base.isView,
    }
  }

  return { ...base, hash: contentHash(body) }
}

/**
 * Two granularities on purpose. `resourceKey` is the exact observation and
 * decides supersession; `subject` is what it was about and decides whether the
 * agent still holds anything live about that file. `isView` separates a view of
 * content from the receipt a write leaves behind.
 */
function identify(
  tool: string,
  args: Record<string, unknown>,
  cwd: string,
): { resourceKey: string; subject: string; isView: boolean } {
  if (tool === "read_file" || tool === "write_file" || tool === "edit_file") {
    const target = String(args.path ?? "")
    // Canonicalised the same way the permission model does, so `src/../src/a.ts`
    // and a symlink do not look like two different files.
    const resolved = checkContainment(target, [cwd], cwd).resolved
    const file = fileSubject(resolved)

    if (tool === "read_file") {
      const window = `${args.offset ?? 0}-${args.limit ?? "all"}`
      return { resourceKey: `${file}:${window}`, subject: file, isView: true }
    }
    // A write or an edit is its own observation, keyed by what it changed, but
    // shares the file as its subject: afterwards the agent does hold that file -
    // a write because it authored every byte, an edit because it quoted the
    // region it changed. Neither is a *view*, or the receipt a mutation leaves
    // behind would count as protection for content the agent never looked at.
    const changed =
      tool === "write_file"
        ? String(args.content ?? "")
        : `${String(args.old_string ?? "")}\u0000${String(args.new_string ?? "")}`

    return {
      resourceKey: `${tool}:${resolved}:${contentHash(changed)}`,
      subject: file,
      isView: false,
    }
  }

  if (tool === "shell") {
    return { resourceKey: `shell:${String(args.command ?? "")}`, subject: "tool:shell", isView: true }
  }

  // Anything else is treated as a view of whatever it was about. A future
  // mutating tool has to opt out here the way write_file does, otherwise its
  // receipt would count as protection for the file it just changed.
  return { resourceKey: `${tool}:${contentHash(JSON.stringify(args))}`, subject: `tool:${tool}`, isView: true }
}

/**
 * Per file, what is still in front of the model.
 *
 * Only views count, and only ones this render kept: the question the guard asks
 * is "could the agent write this file from what it can read right now", and a
 * receipt for a write it has not made yet answers nothing.
 *
 * A completed mutation is the one non-view that counts, and it wins over anything earlier
 * for that file: the tool reports the bytes it left behind, so the ledger's answer to "is
 * the agent's picture current" is the disk's own answer. Without that rule the newest whole
 * claim stays the read that *preceded* the write, and a second legitimate overwrite of a
 * file nobody else touched - or any overwrite after an edit - is refused as stale.
 */
function fileCoverage(observations: Observation[], replaced: Map<number, string>): Map<string, FileCoverage> {
  const coverage = new Map<string, FileCoverage>()

  for (const observation of observations) {
    // A search shows fragments from several files, never a whole-file snapshot.
    // Keep even an evicted hit's subject, with no live window, so a handle cannot
    // turn a known partial read into the guard's deliberate "unknown after restart" case.
    for (const hit of searchWindows(observation)) {
      const entry = coverage.get(hit.subject) ?? { whole: false, windows: [] }
      if (!replaced.has(observation.index) && !entry.windows.includes(hit.window)) entry.windows.push(hit.window)
      coverage.set(hit.subject, entry)
    }
    if (!observation.subject.startsWith("file:")) continue

    const settled = observation.tool === "write_file" || observation.tool === "edit_file" ? settledHash(observation) : undefined
    if (settled !== undefined) {
      const entry = coverage.get(observation.subject) ?? { whole: false, windows: [] }
      entry.seenHash = settled
      // Only `write_file` states that the agent holds every line: it authored them. An
      // edit refreshes the currency claim and leaves the coverage claim as it found it,
      // so a writer that only ever read a window stays refused for reading a window.
      if (observation.tool === "write_file") entry.whole = true
      coverage.set(observation.subject, entry)
      continue
    }

    if (!observation.isView) continue
    if (!coverage.has(observation.subject)) coverage.set(observation.subject, { whole: false, windows: [] })
    if (replaced.has(observation.index)) continue

    const entry = coverage.get(observation.subject) ?? { whole: false, windows: [] }
    const envelope = readEnvelope(observation)

    if (envelope !== null) {
      // `fromLine` 1 with nothing truncated after it is every line of the file.
      // Asked of the result rather than the arguments: a plain read of a 9000
      // line file passes no limit at all and gets the default 2000, and the
      // arguments cannot tell that case from a full one.
      if (envelope.fromLine === 1 && !envelope.truncated) {
        entry.whole = true
        // Hashed from what was shown, not from the observation record: that one
        // covers the tool's JSON envelope, which no fresh read of the file can match.
        entry.seenHash = contentHash(envelope.content)
      }

      const window = `${envelope.fromLine}-${envelope.toLine}`
      if (!entry.windows.includes(window)) entry.windows.push(window)
    }

    coverage.set(observation.subject, entry)
  }

  return coverage
}

function searchWindows(observation: Observation): Array<{ subject: string; window: string }> {
  if (observation.tool !== "search_text" && observation.tool !== "read_conclusion") return []
  const outer = parseObject(observation.body)
  const result = observation.tool === "search_text"
    ? outer
    : outer?.producedBy === "search_text" ? parseObject(typeof outer.body === "string" ? outer.body : undefined) : null
  if (result === null || typeof result.basePath !== "string" || !Array.isArray(result.matches)) return []
  const hits: Array<{ subject: string; window: string }> = []
  for (const item of result.matches) {
    if (item === null || typeof item !== "object") continue
    const hit = item as Record<string, unknown>
    if (typeof hit.path !== "string" || typeof hit.line !== "number" || !Number.isInteger(hit.line) || hit.line < 1) continue
    const location = checkContainment(hit.path, [result.basePath], result.basePath)
    if (location.inside) hits.push({ subject: fileSubject(location.resolved), window: `${hit.line}-${hit.line}` })
  }
  return hits
}

interface ReadEnvelope {
  fromLine: number
  toLine: number
  truncated: boolean
  /** The file text the model was actually shown, for whole-file comparison. */
  content: string
}

/**
 * The read result's own account of what it returned.
 *
 * A dereference carries the same envelope one level down, as the stored body
 * inside the tool's answer, so it is unwrapped rather than treated as a new
 * kind of observation: reopening a handle is how the agent gets its whole file
 * back after an offload, and coverage that ignored it would refuse a write the
 * agent has every right to make.
 */
function readEnvelope(observation: Observation): ReadEnvelope | null {
  if (observation.tool !== "read_file" && observation.tool !== "read_conclusion") return null

  const outer = parseObject(observation.body)
  if (outer === null) return null

  const envelope =
    observation.tool === "read_file" ? outer : parseObject(typeof outer.body === "string" ? outer.body : undefined)
  if (envelope === null || typeof envelope.fromLine !== "number") return null

  return {
    fromLine: envelope.fromLine,
    toLine: Number(envelope.toLine ?? envelope.fromLine),
    truncated: envelope.truncated === true || (observation.tool === "read_conclusion" && outer.partial === true),
    content: typeof envelope.content === "string" ? envelope.content : "",
  }
}

/**
 * The bytes a mutation left on disk, as the tool reported them.
 *
 * Success is read from the result rather than assumed: `renderOutcome` renders every
 * failure - `NEEDS_APPROVAL`, `DENIED`, `REFUSED`, `ERROR` - as prose, so only a write
 * that actually ran carries the field. Crediting a refused write with a fresh claim would
 * hand the next overwrite a clean staleness check on content that was never written.
 *
 * The claim survives the eviction of its own receipt, which is the reason it is reported
 * rather than re-derived from the transcript: the file is what it is, however the messages
 * around it are arranged.
 */
function settledHash(observation: Observation): string | undefined {
  const result = parseObject(observation.body)

  return result !== null && typeof result.contentHash === "string" ? result.contentHash : undefined
}

function parseObject(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function countBlindWrites(
  messages: BaseMessage[],
  callsById: Map<string, { name: string; args: Record<string, unknown> }>,
  observations: Observation[],
  replaced: Map<number, string>,
  options: OffloadOptions,
  store: ContextStore,
): number {
  let counted = 0

  messages.forEach((message, index) => {
    if (!(message instanceof AIMessage)) return

    for (const call of message.tool_calls ?? []) {
      if (call.name !== "write_file") continue
      const target = identify("write_file", call.args ?? {}, options.cwd).subject

      // Anything live for this subject - a read that stayed, or the agent's own
      // earlier write - means it is not reaching blind.
      const live = observations.some(
        (observation) =>
          observation.subject === target &&
          observation.index < index &&
          !replaced.has(observation.index),
      )
      if (live) continue

      const offloaded = observations.some(
        (observation) => observation.subject === target && replaced.has(observation.index),
      )
      if (!offloaded) continue

      if (
        store.record({
          threadId: options.threadId,
          runId: options.runId,
          kind: "blind-write",
          detail: { target, callId: call.id ?? "", index },
          dedupeKey: `${target}:${call.id ?? index}`,
        })
      ) {
        counted += 1
      }
    }
  })

  return counted
}

/**
 * Mechanical, not distilled: size plus opening text, pulled out of the result
 * wrapper. A tool result is normally a JSON envelope around the text that
 * matters, and the envelope escapes every newline - counting lines in it told
 * the model an 81 line file was "1 行". The index is the one thing the agent
 * reads instead of the content, so a confident wrong number in it is worse than
 * no number.
 *
 * Answering "have I looked at this" is all this needs to do. Deciding "is this
 * worth reopening" takes judgement, which is the distiller's job; claiming it
 * here would make the dereference rate meaningless.
 */
function mechanicalSummary(observation: Observation): string {
  const payload = bulkText(observation.body)
  const lines = payload.split("\n")
  const first = lines.find((line) => line.trim().length > 0)?.trim() ?? ""

  return `正文约 ${lines.length} 行 / ${payload.length} 字符；开头：${first.slice(0, 120)}`
}

/** The body the user would recognise, pulled out of the result wrapper. */
function bulkText(body: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return body
  }

  if (typeof parsed === "string") return parsed
  if (typeof parsed !== "object" || parsed === null) return body

  // read_file carries `content`, shell carries `stdout`; the rest is metadata.
  for (const field of ["content", "stdout"]) {
    const value = (parsed as Record<string, unknown>)[field]
    if (typeof value === "string") return value
  }

  return body
}

/** resourceKey plus the exact bytes: what makes two observations the same look. */
function dedupeKey(observation: Observation): string {
  return `${observation.resourceKey}\u0000${observation.hash}`
}

/** Everything a marker states, read from the stored row where the row has one. */
interface MarkerFacts {
  id: string
  tool: string
  args: Record<string, unknown>
  summary: string
  reReadCondition?: string
}

function markerHeader(facts: MarkerFacts, tag: string): string[] {
  return [
    `[${tag} #${facts.id}] ${facts.tool} ${summariseArgs(facts.args)}`,
    `  ${facts.summary}`,
    ...(facts.reReadCondition ? [`  何时值得重开：${facts.reReadCondition}`] : []),
  ]
}

/**
 * The marker for a result nobody else in this view is holding. It has to name the
 * tool and its arguments: "did I already read this file" is answered by the
 * argument, not by a summary.
 */
function handleText(facts: MarkerFacts): string {
  return [
    ...markerHeader(facts, "offloaded"),
    `  原文已不在上下文中，你当前不持有它。需要时调用 read_conclusion("${facts.id}")。`,
  ].join("\n")
}

/**
 * The marker for a repeat of a result that is still in the view verbatim. It must
 * not offer a fetch: the content is readable right there, and a handle that reads
 * like a loss is an invitation to spend a round trip on it anyway.
 */
function duplicateText(facts: MarkerFacts): string {
  return [
    ...markerHeader(facts, "已去重"),
    `  这次读取与另一份仍然原文在手的结果完全一致（同一范围、同一内容哈希），所以没有重复发送内容。`,
    `  要看内容不必调用工具；这份存储的编号是 ${facts.id}。`,
  ].join("\n")
}

function summariseArgs(args: Record<string, unknown>): string {
  return Object.entries(args)
    .map(([key, value]) => `${key}=${typeof value === "string" ? JSON.stringify(value.slice(0, 80)) : String(value)}`)
    .join(" ")
}

export { DEFAULT_LIVE_WINDOW, DEFAULT_THRESHOLD }
