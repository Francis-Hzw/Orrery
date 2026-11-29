import fs from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { checkContainment } from "../permissions/paths"
import { guardPath, PermissionViolation } from "./fs"
import type { ToolContext, ToolDefinition } from "./registry"

// Bound work as well as returned results: a search with no matches still has a cost.
const MAX_ENTRIES = 20_000
const MAX_FILE_BYTES = 1024 * 1024
const MAX_TOTAL_BYTES = 16 * MAX_FILE_BYTES
const MAX_OUTPUT_CHARS = 100_000
const MAX_LINE_CHARS = 1000
const IGNORED_DIRECTORIES = new Set([
  ".git", "node_modules", "dist", "build", "target", ".orrery",
  ".next", ".venv", "venv", "__pycache__", "coverage",
])

type StopReason = "entry-limit" | "depth-limit" | "result-limit" | "byte-limit" | "output-limit" | "unreadable"
interface ScanReport {
  entriesScanned: number
  filesSearched: number
  bytesRead: number
  truncated: boolean
  truncationReasons: StopReason[]
  skipped: { denied: number; ignored: number; symlinks: number; binary: number; oversized: number; unreadable: number }
}
interface Entry { relative: string; resolved: string; type: "file" | "directory" }
interface ScanOptions { exclude: string[]; maxDepth: number }

function report(): ScanReport {
  return {
    entriesScanned: 0, filesSearched: 0, bytesRead: 0, truncated: false, truncationReasons: [],
    skipped: { denied: 0, ignored: 0, symlinks: 0, binary: 0, oversized: 0, unreadable: 0 },
  }
}

function stop(scan: ScanReport, reason: StopReason): void {
  scan.truncated = true
  if (!scan.truncationReasons.includes(reason)) scan.truncationReasons.push(reason)
}

function pattern(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "")
  if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(normalized) || normalized.split("/").includes("..")) {
    throw new Error("Patterns must be relative to path and cannot contain '..'.")
  }
  return normalized
}

const commonParameters = {
  path: z.string().min(1).optional().describe("Directory to inspect, relative to the workspace; defaults to '.'."),
  limit: z.number().int().min(1).max(500).optional().describe("Maximum returned results; defaults to 100."),
  exclude: z.array(z.string().min(1).max(256)).max(32).optional()
    .describe("Additional root-relative glob exclusions, e.g. ['docs/**', '**/*.min.js']."),
}
const recursiveParameters = {
  ...commonParameters,
  maxDepth: z.number().int().min(0).max(32).optional()
    .describe("Maximum subdirectory depth; defaults to 16. Zero inspects only the root directory."),
}

function options(args: Record<string, unknown>): ScanOptions {
  return { exclude: ((args.exclude ?? []) as string[]).map(pattern), maxDepth: Number(args.maxDepth ?? 16) }
}

function unreadable(error: unknown, scan: ScanReport): void {
  const code = (error as NodeJS.ErrnoException)?.code
  if (!["EACCES", "EPERM", "ENOENT", "ENOTDIR"].includes(code ?? "")) throw error
  scan.skipped.unreadable += 1
  stop(scan, "unreadable")
}

/** Every descendant earns the same path check as an explicit read_file call. */
function permitted(candidate: string, root: string, ctx: ToolContext, scan: ScanReport): string | undefined {
  try {
    const { resolved } = guardPath(candidate, ctx)
    // Never let a directory replaced by a junction broaden this recursive scan.
    if (!checkContainment(resolved, [root], ctx.cwd).inside) {
      scan.skipped.symlinks += 1
      return undefined
    }
    return resolved
  } catch (error) {
    if (!(error instanceof PermissionViolation)) throw error
    scan.skipped.denied += 1
    return undefined
  }
}

async function* walk(
  root: string, ctx: ToolContext, scan: ScanReport, config: ScanOptions,
  recursive: boolean, directory = root, prefix = "", depth = 0,
): AsyncGenerator<Entry> {
  ctx.signal?.throwIfAborted()
  const safeDirectory = permitted(directory, root, ctx, scan)
  if (safeDirectory === undefined) return
  try {
    const entries = await fs.opendir(safeDirectory)
    // for-await closes the handle even when the caller stops after enough results.
    for await (const entry of entries) {
      ctx.signal?.throwIfAborted()
      if (scan.entriesScanned >= MAX_ENTRIES) { stop(scan, "entry-limit"); return }
      scan.entriesScanned += 1
      const relative = prefix + entry.name
      const name = process.platform === "win32" ? entry.name.toLowerCase() : entry.name
      if (name === ".git" || (entry.isDirectory() && IGNORED_DIRECTORIES.has(name)) || config.exclude.some(
        (exclude) => path.posix.matchesGlob(relative, exclude) || (entry.isDirectory() && path.posix.matchesGlob(relative + "/", exclude)),
      )) { scan.skipped.ignored += 1; continue }
      if (entry.isSymbolicLink()) { scan.skipped.symlinks += 1; continue }
      if (!entry.isFile() && !entry.isDirectory()) continue
      const resolved = permitted(path.join(safeDirectory, entry.name), root, ctx, scan)
      if (resolved === undefined) continue
      yield { relative, resolved, type: entry.isDirectory() ? "directory" : "file" }
      if (recursive && entry.isDirectory()) {
        if (depth >= config.maxDepth) stop(scan, "depth-limit")
        else yield* walk(root, ctx, scan, config, true, resolved, relative + "/", depth + 1)
      }
      if (scan.truncationReasons.includes("entry-limit")) return
    }
  } catch (error) {
    ctx.signal?.throwIfAborted()
    unreadable(error, scan)
  }
}

async function rootPath(args: Record<string, unknown>, ctx: ToolContext): Promise<{ resolved: string; isFile: boolean }> {
  ctx.signal?.throwIfAborted()
  const { resolved } = guardPath(String(args.path ?? "."), ctx)
  const stat = await fs.stat(resolved)
  if (!stat.isDirectory() && !stat.isFile()) throw new Error(`${resolved} is not a regular file or directory`)
  return { resolved, isFile: stat.isFile() }
}

const SCAN_RULES = " Skips dependency/build/state directories and symlinks during traversal; excludes policy-denied paths. " +
  "Uses built-in directory exclusions, not .gitignore. Bounded to 20,000 entries; inspect truncated and truncationReasons before claiming completeness."

export const listDirectoryTool: ToolDefinition = {
  name: "list_directory",
  description: "List immediate file and directory names, without reading file contents." + SCAN_RULES,
  parameters: z.object(commonParameters),
  risk: { name: "list_directory", floor: "read", pathArgs: ["path"] },
  async execute(args, ctx) {
    const { resolved, isFile } = await rootPath(args, ctx)
    if (isFile) throw new Error(`${resolved} is not a directory`)
    const config = options(args)
    const scan = report()
    const entries: Array<{ name: string; type: Entry["type"] }> = []
    let output = 0
    for await (const entry of walk(resolved, ctx, scan, config, false)) {
      if (entries.length >= Number(args.limit ?? 100)) { stop(scan, "result-limit"); break }
      if (output + entry.relative.length > MAX_OUTPUT_CHARS) { stop(scan, "output-limit"); break }
      entries.push({ name: entry.relative, type: entry.type })
      output += entry.relative.length
    }
    entries.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name))
    return { path: resolved, entries, ...scan }
  },
}

export const globTool: ToolDefinition = {
  name: "glob",
  description: "Find file paths matching a root-relative glob such as '**/*.ts' or 'src/**/*.{ts,tsx}'. " +
    "Patterns use forward slashes and are case-sensitive; wildcard segments do not match dotfiles unless explicit." + SCAN_RULES,
  parameters: z.object({ ...recursiveParameters, pattern: z.string().min(1).max(256) }),
  risk: { name: "glob", floor: "read", pathArgs: ["path"] },
  async execute(args, ctx) {
    const wanted = pattern(String(args.pattern))
    const config = options(args)
    const { resolved, isFile } = await rootPath(args, ctx)
    if (isFile) throw new Error(`${resolved} is not a directory`)
    const scan = report()
    const files: string[] = []
    let output = 0
    for await (const entry of walk(resolved, ctx, scan, config, true)) {
      if (entry.type !== "file" || !path.posix.matchesGlob(entry.relative, wanted)) continue
      if (files.length >= Number(args.limit ?? 100)) { stop(scan, "result-limit"); break }
      if (output + entry.relative.length > MAX_OUTPUT_CHARS) { stop(scan, "output-limit"); break }
      files.push(entry.relative)
      output += entry.relative.length
    }
    return { path: resolved, pattern: wanted, files: files.sort(), ...scan }
  },
}

/** Read at most one MiB plus one sentinel byte, even if a file grows after stat. */
async function readText(entry: Entry, root: string, ctx: ToolContext, scan: ScanReport): Promise<string | undefined> {
  ctx.signal?.throwIfAborted()
  const resolved = permitted(entry.resolved, root, ctx, scan)
  if (resolved === undefined) return
  try {
    const file = await fs.open(resolved, "r")
    try {
      const stat = await file.stat()
      if (!stat.isFile()) return
      if (stat.size > MAX_FILE_BYTES) { scan.skipped.oversized += 1; return }
      const remaining = MAX_TOTAL_BYTES - scan.bytesRead
      if (stat.size > remaining || remaining === 0) { stop(scan, "byte-limit"); return }
      const buffer = Buffer.alloc(Math.min(MAX_FILE_BYTES + 1, remaining))
      let length = 0
      while (length < buffer.length) {
        ctx.signal?.throwIfAborted()
        const read = await file.read(buffer, length, buffer.length - length, null)
        if (read.bytesRead === 0) break
        length += read.bytesRead
        scan.bytesRead += read.bytesRead
      }
      if (length > MAX_FILE_BYTES) { scan.skipped.oversized += 1; return }
      if (length === buffer.length && (await file.stat()).size > length) { stop(scan, "byte-limit"); return }
      const text = buffer.subarray(0, length).toString("utf8")
      if (text.includes("\0")) { scan.skipped.binary += 1; return }
      scan.filesSearched += 1
      return text
    } finally {
      await file.close()
    }
  } catch (error) {
    ctx.signal?.throwIfAborted()
    unreadable(error, scan)
    return undefined
  }
}

export const searchTextTool: ToolDefinition = {
  name: "search_text",
  description: "Search for a single-line literal query in a file or recursively in a directory. " +
    "Case-sensitive by default. Returns one result per matching line, with 1-based line/column and a bounded text excerpt. " +
    "Skips binary files and files larger than 1 MiB; reads at most 16 MiB total. Matches are excerpts, not a full-file read." + SCAN_RULES,
  parameters: z.object({
    ...recursiveParameters,
    path: z.string().min(1).optional().describe("File or directory to search, relative to the workspace; defaults to '.'."),
    query: z.string().min(1).max(512).refine((value) => !/[\r\n]/.test(value), "query must be a single line"),
    caseSensitive: z.boolean().optional(),
    filePattern: z.string().min(1).max(256).optional().describe("Only search files matching this root-relative glob."),
  }),
  risk: { name: "search_text", floor: "read", pathArgs: ["path"] },
  async execute(args, ctx) {
    const config = options(args)
    const wanted = args.filePattern === undefined ? undefined : pattern(String(args.filePattern))
    const { resolved, isFile } = await rootPath(args, ctx)
    const query = String(args.query)
    // Escaping makes this literal too: user-supplied regexes never run.
    const insensitive = args.caseSensitive === false ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu") : undefined
    const scan = report()
    const matches: Array<{ path: string; line: number; column: number; text: string; textStartColumn: number; lineTruncated: boolean }> = []
    const entries = isFile
      ? [{ resolved, relative: path.basename(resolved), type: "file" as const }]
      : walk(resolved, ctx, scan, config, true)
    let output = 0
    files: for await (const entry of entries) {
      if (entry.type !== "file" || (wanted !== undefined && !path.posix.matchesGlob(entry.relative, wanted))) continue
      if (isFile && config.exclude.some((exclude) => path.posix.matchesGlob(entry.relative, exclude))) { scan.skipped.ignored += 1; continue }
      const text = await readText(entry, resolved, ctx, scan)
      if (scan.truncationReasons.includes("byte-limit")) break
      if (text === undefined) continue
      let start = 0
      for (let line = 1; start <= text.length; line += 1) {
        ctx.signal?.throwIfAborted()
        const end = text.indexOf("\n", start)
        const body = text.slice(start, end === -1 ? text.length : end).replace(/\r$/, "")
        const index = insensitive === undefined ? body.indexOf(query) : (insensitive.exec(body)?.index ?? -1)
        if (index >= 0) {
          if (matches.length >= Number(args.limit ?? 100)) { stop(scan, "result-limit"); break files }
          const from = Math.max(0, index - 100)
          const excerpt = body.slice(from, from + MAX_LINE_CHARS)
          if (output + entry.relative.length + excerpt.length > MAX_OUTPUT_CHARS) { stop(scan, "output-limit"); break files }
          matches.push({ path: entry.relative, line, column: index + 1, text: excerpt, textStartColumn: from + 1, lineTruncated: excerpt.length !== body.length })
          output += entry.relative.length + excerpt.length
        }
        if (end === -1) break
        start = end + 1
      }
    }
    return { path: resolved, basePath: isFile ? path.dirname(resolved) : resolved, query, matches, ...scan }
  },
}
