import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { checkContainment, matchesDeniedBasename } from "../permissions/paths"
import { fileSubject } from "../context/coverage"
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
): { resolved: string; inside: boolean } {
  const containment = checkContainment(target, ctx.policy.workspaceRoots, ctx.cwd)
  const denied =
    (ctx.policy.denyPathPrefixes ?? []).some(
      (prefix) => checkContainment(containment.resolved, [prefix], ctx.cwd).inside,
    ) || matchesDeniedBasename(containment.resolved, ctx.policy.denyPathBasenames ?? [])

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
    "Write a file, replacing it entirely. Needs a full read of an existing file first: a partial view is not the file. Prefer edit_file for local changes.",
  parameters: z.object({
    path: nonEmptyString(),
    content: z.string(),
    createParents: z.boolean().optional(),
  }),
  risk: { name: "write_file", floor: "workspace-write", pathArgs: ["path"] },

  async preview(args, ctx) {
    const { resolved } = guardPath(String(args.path), ctx)
    const before = await readExisting(resolved)
    const content = String(args.content)

    if (before === null) return `新建 ${resolved}（当前不存在），写入 ${content.split("\n").length} 行`
    if (before.includes("\0")) return `${resolved} 现在是二进制文件，这次写入会用文本覆盖它`

    const warning = partialViewWarning(ctx, resolved, before)
    const diff = unifiedDiff(before, content)
    return warning === null ? diff : `${warning}\n\n${diff}`
  },

  async execute(args, ctx) {
    const target = String(args.path)
    const { resolved } = guardPath(target, ctx)

    const before = await readExisting(resolved)
    const content = String(args.content)

    if (before?.includes("\0")) {
      throw new Error(`${resolved} 看起来是二进制文件，拒绝用文本覆盖`)
    }

    const warning = partialViewWarning(ctx, resolved, before)
    if (warning !== null) throw new Error(warning)

    if (args.createParents !== false) await fs.mkdir(path.dirname(resolved), { recursive: true })
    await writeFileAtomic(resolved, content)

    return {
      path: resolved,
      bytesWritten: Buffer.byteLength(content, "utf8"),
      replaced: before !== null,
      diff: unifiedDiff(before ?? "", content, { maxLines: 40 }),
    }
  },
}

/**
 * Refuses to replace a file the agent has only looked at in part, and returns
 * null when the write is justified.
 *
 * `write_file` sends every byte of the new file, so anything outside the region
 * the model can currently see is dropped on the floor - and arriving with a
 * partial view is the normal case, because nobody re-reads a nine hundred line
 * file to change one line of it. `edit_file` exists for exactly that case, so
 * the refusal carries the alternative rather than only the complaint.
 *
 * Silence is deliberate when the ledger has nothing for this thread: after a
 * restart the agent really does hold what it read in the previous process, and
 * refusing every write until it re-reads everything would be a worse failure
 * than the overwrite this guards.
 */
function partialViewWarning(ctx: ToolContext, resolved: string, before: string | null): string | null {
  if (before === null) return null

  const seen = ctx.coverage?.peek(
    ctx.threadId === undefined ? undefined : { conversationId: ctx.conversationId ?? ctx.threadId, ...(ctx.agentId === undefined ? {} : { agentId: ctx.agentId }) },
    fileSubject(resolved),
  )
  if (seen === undefined || seen.whole) return null

  const windows = seen.windows.length > 0 ? seen.windows.join("、") : "（没有仍在手上的片段）"

  return (
    `${resolved} 有 ${before.split("\n").length} 行，而它手上只有其中这些片段：${windows}。` +
    "整文件覆盖会删掉它没看过的行：改一处就用 edit_file，确实要重写整个文件就先 read_file 不带 limit 读一遍。"
  )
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
    const { resolved } = guardPath(String(args.path), ctx)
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
    const { resolved } = guardPath(String(args.path), ctx)
    const before = await readTextForEdit(resolved)
    const edited = applyEdit(before, args, resolved)

    if (edited.replacements === 0) {
      throw new Error(
        `old_string 不在 ${resolved} 中（文件 ${before.split("\n").length} 行）。先 read_file 看清要替换的原文，不要凭记忆写。`,
      )
    }

    if (edited.after !== before) await writeFileAtomic(resolved, edited.after)

    return {
      path: resolved,
      replacements: edited.replacements,
      changed: edited.after !== before,
      bytesWritten: edited.after === before ? 0 : Buffer.byteLength(edited.after, "utf8"),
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
