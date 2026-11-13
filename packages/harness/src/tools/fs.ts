import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { checkContainment, matchesDeniedBasename } from "../permissions/paths"
import type { PermissionPolicy } from "../permissions/risk"
import type { ToolDefinition } from "./registry"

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

export const writeFileTool: ToolDefinition = {
  name: "write_file",
  description: "Write a file, replacing it entirely. Creates parent directories inside the workspace.",
  parameters: z.object({
    path: nonEmptyString(),
    content: z.string(),
    createParents: z.boolean().optional(),
  }),
  risk: { name: "write_file", floor: "workspace-write", pathArgs: ["path"] },

  async execute(args, ctx) {
    const target = String(args.path)
    const { resolved } = guardPath(target, ctx)

    if (args.createParents !== false) await fs.mkdir(path.dirname(resolved), { recursive: true })
    await fs.writeFile(resolved, String(args.content), "utf8")

    return { path: resolved, bytesWritten: Buffer.byteLength(String(args.content), "utf8"), created: true }
  },
}
