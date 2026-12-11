import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { checkContainment, matchesDeniedBasename } from "../permissions/paths"
import { fileSubject, type LedgerViewer } from "../context/coverage"
import { contentHash } from "../context/tokens"
import type { PermissionPolicy } from "../permissions/risk"
import { unifiedDiff } from "./diff"
import type { ToolContext, ToolDefinition } from "./registry"

export class PermissionViolation extends Error {}

/**
 * Re-checks the path at the moment of use. `assess` already decided the gate,
 * but that decision was made against a path resolved earlier; a symlink planted
 * in between, or a tool called through a path that skipped assessment, must not
 * turn the model's argument into the only thing standing between the agent and
 * `~/.ssh`.
 *
 * This narrows the window; it does not close it. A true TOCTOU fix needs an
 * open-then-`stat`-the-fd comparison, which is not worth the complexity yet.
 */
export function guardPath(
  target: string,
  ctx: { policy: PermissionPolicy; cwd: string },
  writing = false,
): { resolved: string; inside: boolean } {
  const containment = checkContainment(target, ctx.policy.workspaceRoots, ctx.cwd)
  const denied =
    (ctx.policy.denyPathPrefixes ?? []).some(
      (prefix) => checkContainment(containment.resolved, [prefix], ctx.cwd).inside,
    ) || matchesDeniedBasename(containment.resolved, ctx.policy.denyPathBasenames ?? [])
    || (writing && (ctx.policy.denyWritePathPrefixes ?? []).some(prefix => checkContainment(containment.resolved, [prefix], ctx.cwd).inside))

  if (denied) throw new PermissionViolation(`refused by policy: ${containment.resolved}`)

  return { resolved: containment.resolved, inside: containment.inside }
}

function nonEmptyString(maxLength?: number): z.ZodString {
  const schema = z.string().min(1)
  return maxLength === undefined ? schema : schema.max(maxLength)
}

export const readFileTool: ToolDefinition = {
  name: "read_file",
  description: "Read a text file. Returns at most `limit` lines starting at `offset` (0-based).",
  parameters: z.object({
    path: nonEmptyString(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(4000).optional(),
  }),
  risk: { name: "read_file", floor: "read", pathArgs: ["path"] },

  async execute(args, ctx) {
    const { resolved } = guardPath(String(args.path), ctx)
    const stats = await fs.stat(resolved)
    if (stats.isDirectory()) throw new Error(`${resolved} is a directory`)

    const text = await fs.readFile(resolved, "utf8")
    // A NUL byte in utf8-decoded text means this was not text. Feeding a PNG or
    // a node binary to the model costs tokens and tells it nothing.
    if (text.includes("\0")) throw new Error(`${resolved} looks like a binary file`)

    const lines = text.split("\n")
    const offset = args.offset === undefined ? 0 : Number(args.offset)
    const limit = args.limit === undefined ? 2000 : Number(args.limit)
    const slice = lines.slice(offset, offset + limit)

    return {
      path: resolved,
      content: slice.join("\n"),
      fromLine: offset + 1,
      toLine: offset + slice.length,
      totalLines: lines.length,
      truncated: offset + slice.length < lines.length,
    }
  },
}

/**
 * Writes through a temporary file in the same directory and renames over the
 * target.
 *
 * A plain `writeFile` truncates first, so an out-of-disk or a crash partway
 * through leaves the user's file half written with nothing to recover from.
 * Same directory on purpose: a rename is atomic within one filesystem, and
 * across mounts it is not a rename at all.
 */
async function writeFileAtomic(resolved: string, content: string): Promise<void> {
  const temp = `${resolved}.orrery-${crypto.randomUUID()}.tmp`

  try {
    await fs.writeFile(temp, content, "utf8")
    await fs.rename(temp, resolved)
  } catch (error) {
    // The point of the temp file is that the target is untouched, so the left
    // behind copy is litter rather than a second attempt at damage.
    await fs.rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

async function readTextForEdit(resolved: string): Promise<string> {
  const before = await fs.readFile(resolved, "utf8")
  if (before.includes("\0")) throw new Error(`${resolved} looks like a binary file`)
  return before
}

export const writeFileTool: ToolDefinition = {
  name: "write_file",
  description:
    "Write a file, replacing it entirely. Needs a full read of an existing file first - a partial view is not the file - and the read has to be current: if the bytes on disk no longer match what you were shown, the write is refused and you must re-read. Prefer edit_file for local changes.",
  parameters: z.object({
    path: nonEmptyString(),
    content: z.string(),
    createParents: z.boolean().optional(),
  }),
  risk: { name: "write_file", floor: "workspace-write", pathArgs: ["path"] },

  async preview(args, ctx) {
    const { resolved } = guardPath(String(args.path), ctx, true)
    const before = await readExisting(resolved)
    const content = String(args.content)

    if (before === null) return `新建 ${resolved}（当前不存在），写入 ${content.split("\n").length} 行`
    if (before.includes("\0")) return `${resolved} 现在是二进制文件，这次写入会用文本覆盖它`

    const warning = overwriteRisk(ctx, resolved, before)
    const diff = unifiedDiff(before, content)
    return warning === null ? diff : `${warning}\n\n${diff}`
  },

  async execute(args, ctx) {
    const target = String(args.path)
    if (ctx.requireChangeJournal && !ctx.changes) throw new Error("改动记录存储不可用，未执行文件写入。")
    const { resolved } = guardPath(target, ctx, true)

    const before = await readExisting(resolved)
    const content = String(args.content)

    if (before?.includes("\0")) {
      throw new Error(`${resolved} 看起来是二进制文件，拒绝用文本覆盖`)
    }

    const warning = overwriteRisk(ctx, resolved, before)
    if (warning !== null) throw new Error(warning)

    if (args.createParents !== false) await fs.mkdir(path.dirname(resolved), { recursive: true })
    if (ctx.changes) await ctx.changes.write(ctx, resolved, before, content, () => writeFileAtomic(resolved, content))
    else await writeFileAtomic(resolved, content)
    noteArtifact(ctx, resolved)

    return {
      path: resolved,
      bytesWritten: Buffer.byteLength(content, "utf8"),
      replaced: before !== null,
      // What is on disk now, for the write guard's freshness check. Reported by the tool
      // rather than re-derived by the view, because this is the only place that has the
      // bytes and the filesystem in the same scope - and the view needs the same number a
      // later read will produce, or every following write looks stale.
      contentHash: contentHash(content),
      diff: unifiedDiff(before ?? "", content, { maxLines: 40 }),
    }
  },
}

/**
 * Record that this conversation changed a file, for the delivery gate.
 *
 * After the write succeeded and nowhere earlier: an artifact list that includes a file
 * the write was refused on would have the reviewer judging a change that never happened.
 */
function noteArtifact(ctx: ToolContext, resolved: string): void {
  const conversationId = ctx.conversationId ?? ctx.threadId
  if (conversationId === undefined) return
  ctx.findings?.noteWrite(conversationId, resolved)
}

/**
 * Refuses a whole-file overwrite the agent has not earned, and returns null when the
 * write is justified.
 *
 * `write_file` sends every byte of the new file, so anything outside the region the
 * model can currently see is dropped on the floor - and arriving with a partial view is
 * the normal case, because nobody re-reads a nine hundred line file to change one line
 * of it. `edit_file` exists for exactly that case, so the refusal carries the alternative
 * rather than only the complaint.
 *
 * Two independent claims have to hold, and they fail differently:
 *
 * 1. **coverage** - every line was in front of it (`seen.whole`).
 * 2. **currency** - the file is still the one it was shown (`seen.seenHash`). The agent's
 *    whole-file picture is a snapshot, and an overwrite written against a stale snapshot
 *    deletes whatever someone else did in the meantime. This is the optimistic-concurrency
 *    check: the write carries an implicit expectation - "the file is what I saw" - and the
 *    disk answers it. Nothing is locked and nothing is polled; a writer that never read
 *    pays nothing, and only a write that would land on changed bytes is refused.
 *
 * Silence is deliberate when the ledger has nothing for this thread: after a restart the
 * agent really does hold what it read in the previous process, and refusing every write
 * until it re-reads everything would be a worse failure than the overwrite this guards.
 * A hash it never recorded (`seenHash` absent - a window-only view, or an entry from
 * before the ledger carried one) is answered the same way: no claim, no check.
 */
function overwriteRisk(ctx: ToolContext, resolved: string, before: string | null): string | null {
  if (before === null) return null

  const seen = ctx.coverage?.peek(viewerOf(ctx), fileSubject(resolved))
  if (seen === undefined) return null

  if (!seen.whole) {
    const windows = seen.windows.length > 0 ? seen.windows.join("、") : "（没有仍在手上的片段）"

    return (
      `${resolved} 有 ${before.split("\n").length} 行，而它手上只有其中这些片段：${windows}。` +
      "整文件覆盖会删掉它没看过的行：改一处就用 edit_file，确实要重写整个文件就先 read_file 不带 limit 读一遍。"
    )
  }

  if (seen.seenHash !== undefined && seen.seenHash !== contentHash(before)) {
    return (
      `${resolved} 在磁盘上已经不是它看到的那一份了（它看到的是 ${seen.windows.join("、") || "整个文件"}，` +
      `现在 ${before.split("\n").length} 行、内容哈希对不上）——可能是用户或另一个 agent 改过。` +
      "整文件覆盖会把那些改动一起抹掉：先重新 read_file 读一遍现在的全文再决定，或者改用 edit_file 精确替换。"
    )
  }

  return null
}

/**
 * Whose view the guard is asking about. The identity is read from the call rather than
 * assumed: an expert's reads belong to the expert, so its writes are judged against its
 * own view - and a call that arrived with no thread id at all is not judged at all
 * (guessing would let one conversation's reading license another's overwrite).
 */
function viewerOf(ctx: ToolContext): LedgerViewer | undefined {
  if (ctx.threadId === undefined) return undefined

  return {
    conversationId: ctx.conversationId ?? ctx.threadId,
    ...(ctx.agentId === undefined ? {} : { agentId: ctx.agentId }),
  }
}

/**
 * Replaces exact text, and refuses to guess.
 *
 * The whole design is the refusal. A model that has to quote the text it is
 * changing cannot change lines it never looked at, which is the failure that
 * makes a whole-file rewrite dangerous - and it costs nothing, because the
 * argument already has to contain the region.
 */
export const editFileTool: ToolDefinition = {
  name: "edit_file",
  description:
    "Replace exact text inside a file. Fails if old_string is absent, or matches more than once unless allow_multiple is true. Only the quoted region changes.",
  parameters: z.object({
    path: nonEmptyString(),
    old_string: z.string().min(1),
    new_string: z.string(),
    allow_multiple: z.boolean().optional(),
  }),
  risk: { name: "edit_file", floor: "workspace-write", pathArgs: ["path"] },

  async preview(args, ctx) {
    const { resolved } = guardPath(String(args.path), ctx, true)
    const before = await readExisting(resolved)

    if (before === null) return `新建 ${resolved}（当前不存在），写入 ${String(args.new_string).length} 字符`

    try {
      const edited = applyEdit(before, args, resolved)
      return edited.replacements === 0
        ? `old_string 不在 ${resolved} 中，这次编辑不会改动任何内容`
        : unifiedDiff(before, edited.after)
    } catch (error) {
      // A preview that cannot be computed is still a question the human should
      // see, with the reason attached rather than a card that says nothing.
      return `无法预览：${error instanceof Error ? error.message : String(error)}`
    }
  },

  async execute(args, ctx) {
    if (ctx.requireChangeJournal && !ctx.changes) throw new Error("改动记录存储不可用，未执行文件编辑。");
    const { resolved } = guardPath(String(args.path), ctx, true)
    const before = await readTextForEdit(resolved)
    const edited = applyEdit(before, args, resolved)

    if (edited.replacements === 0) {
      throw new Error(
        `old_string 不在 ${resolved} 中（文件 ${before.split("\n").length} 行）。先 read_file 看清要替换的原文，不要凭记忆写。`,
      )
    }

    if (edited.after !== before) {
      if (ctx.changes) await ctx.changes.write(ctx, resolved, before, edited.after, () => writeFileAtomic(resolved, edited.after))
      else await writeFileAtomic(resolved, edited.after)
      noteArtifact(ctx, resolved)
    }

    return {
      path: resolved,
      replacements: edited.replacements,
      changed: edited.after !== before,
      bytesWritten: edited.after === before ? 0 : Buffer.byteLength(edited.after, "utf8"),
      // The agent quoted the region it changed, so its picture of the file is current
      // again, and the guard needs the number that proves it. Without this field a
      // read → edit → rewrite sequence is refused as stale by the agent's own edit.
      contentHash: contentHash(edited.after),
      diff: unifiedDiff(before, edited.after, { maxLines: 40 }),
    }
  },
}

/**
 * Reads what is there, or null for a file that does not exist yet.
 *
 * The distinction is the one the approval card needs: "replacing 400 lines" and
 * "creating this file" are different questions to answer.
 */
async function readExisting(resolved: string): Promise<string | null> {
  try {
    return await fs.readFile(resolved, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

/**
 * Finds every occurrence and splices from the back, so no index is invalidated
 * on the way. Slicing rather than `String.replace` matters: a replacement
 * containing `$&` or `$1` is ordinary code, and `replace` would expand it.
 */
function applyEdit(
  before: string,
  args: Record<string, unknown>,
  resolved: string,
): { after: string; replacements: number } {
  const oldString = String(args.old_string)
  const allowMultiple = args.allow_multiple === true

  const needle = matchFileEndings(before, oldString)
  const replacement = matchFileEndings(before, String(args.new_string))

  const matches: number[] = []
  for (let at = before.indexOf(needle); at !== -1; at = before.indexOf(needle, at + needle.length)) {
    matches.push(at)
  }

  if (matches.length > 1 && !allowMultiple) {
    throw new Error(
      `old_string 在 ${resolved} 中出现 ${matches.length} 次，无法确定改哪一处：把上下文取长一点，或明确 allow_multiple。`,
    )
  }

  if (matches.length === 0) return { after: before, replacements: 0 }

  let after = before
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const at = matches[index] ?? 0
    after = after.slice(0, at) + replacement + after.slice(at + needle.length)
  }

  return { after, replacements: matches.length }
}

/**
 * Files here are checked out with CRLF while the model quotes LF, and an exact
 * match would then find nothing in a file the agent is looking straight at.
 * Normalising the quoted text to the file's own convention fixes that without
 * rewriting line endings anywhere else in the file.
 */
function matchFileEndings(file: string, text: string): string {
  const fileIsCrlf = file.includes("\r\n")

  if (fileIsCrlf && !text.includes("\r\n")) return text.split("\n").join("\r\n")
  if (!fileIsCrlf && text.includes("\r\n")) return text.split("\r\n").join("\n")
  return text
}
