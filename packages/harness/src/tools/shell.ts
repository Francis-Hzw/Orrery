import { spawn } from "node:child_process"
import path from "node:path"
import { z } from "zod"
import type { RiskDecision } from "../permissions/risk"
import { guardPath } from "./fs"
import type { ToolDefinition } from "./registry"

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 600_000
const MAX_OUTPUT_BYTES = 256 * 1024

/**
 * Child processes get this environment and nothing else.
 *
 * The sidecar holds provider credentials, and an allowlisted `git` never needed
 * them - so they are not handed over. A repository can make git run whatever
 * `core.pager` or `diff.external` says during a command that looks read-only,
 * and reading the parent's environment is all such a helper needs to exfiltrate
 * a key.
 */
const PASSTHROUGH_ENV = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "windir",
  "ComSpec",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "TZ",
]

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of PASSTHROUGH_ENV) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return { ...env, ...extra }
}

interface RunResult {
  stdout: string
  stderr: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  truncated: boolean
}

interface Sink {
  text: string
  truncated: boolean
}

function collect(stream: NodeJS.ReadableStream | null | undefined, sink: Sink): void {
  if (!stream) return
  stream.setEncoding("utf8")
  stream.on("data", (chunk: string) => {
    if (sink.truncated) return
    const room = MAX_OUTPUT_BYTES - sink.text.length
    if (chunk.length > room) {
      sink.text += chunk.slice(0, Math.max(0, room))
      sink.truncated = true
    } else {
      sink.text += chunk
    }
  })
}

interface RunOptions {
  cwd: string
  env: Record<string, string>
  timeoutMs: number
  useShell: boolean
  signal?: AbortSignal
}

function run(command: string | string[], opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    const program = Array.isArray(command) ? (command[0] as string) : command
    const args = Array.isArray(command) ? command.slice(1) : []

    const child = spawn(program, args, {
      cwd: opts.cwd,
      env: childEnv(opts.env),
      shell: opts.useShell,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })

    const stdout: Sink = { text: "", truncated: false }
    const stderr: Sink = { text: "", truncated: false }
    collect(child.stdout, stdout)
    collect(child.stderr, stderr)

    let timedOut = false
    let aborted = false
    let killed = false

    /**
     * On Windows `child.kill()` only reaches the cmd.exe wrapper, so the real
     * command survives - still holding its working directory, and still doing
     * whatever it was asked to do after we said stop. `taskkill /T` walks the
     * tree instead.
     */
    const escalate = (): void => {
      if (killed || child.pid === undefined) return
      killed = true
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
        return
      }
      child.kill("SIGTERM")
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref()
    }

    const timer = setTimeout(() => {
      timedOut = true
      escalate()
    }, opts.timeoutMs)
    timer.unref()

    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error): void => {
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
      if (spawnError) stderr.text += `\nspawn failed: ${spawnError.message}`
      resolve({
        stdout: stdout.text,
        stderr: stderr.text,
        exitCode: code,
        signal,
        timedOut,
        aborted,
        truncated: stdout.truncated || stderr.truncated,
      })
    }

    function onAbort(): void {
      aborted = true
      escalate()
    }

    // An abort that arrived before the spawn must not be lost: the listener
    // would never fire for an already-aborted signal.
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener("abort", onAbort, { once: true })

    child.on("error", (error) => finish(null, null, error))
    child.on("close", (code, signal) => finish(code, signal))
  })
}

/** Flags that make a repo's own configuration unable to hijack a "read-only" run. */
const GIT_HARDENING = {
  GIT_PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
}

export const shellTool: ToolDefinition = {
  name: "shell",
  description: "Run a command in the workspace and capture its output.",
  parameters: z.object({
    command: z.string().min(1).max(8000),
    cwd: z.string().optional(),
    timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
  }),
  // `cwd` is a path argument on purpose: without it, pointing the shell at a
  // directory outside the workspace would be the back door that `-C <dir>` is.
  risk: { name: "shell", floor: "execute", commandArgs: ["command"], pathArgs: ["cwd"] },

  async execute(args, ctx, decision) {
    const command = String(args.command)
    const timeoutMs = args.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(args.timeoutMs)

    const requestedCwd = typeof args.cwd === "string" && args.cwd.length > 0 ? args.cwd : ctx.cwd
    const { resolved: cwd } = guardPath(requestedCwd, ctx)

    // An auto-allowed call runs the argv the rule returned, never the raw
    // string, and never through a shell. Everything else was approved by a
    // human and may legitimately need shell syntax.
    const useShell = decision.execArgv === undefined
    const target = decision.execArgv ?? command
    const env = programIsGit(target) ? GIT_HARDENING : {}

    const result = await run(target, { cwd, env, timeoutMs, useShell, signal: ctx.signal })

    return {
      command: Array.isArray(target) ? target.join(" ") : command,
      cwd: path.relative(ctx.cwd, cwd) || ".",
      ...result,
    }
  },
}

function programIsGit(target: string | string[]): boolean {
  const program = Array.isArray(target) ? (target[0] ?? "") : target
  return /^git(\.exe)?$/i.test(program.trim().split(/[/\\]/).pop() ?? "")
}
