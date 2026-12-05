import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { randomBytes } from "node:crypto"
import { readContextProfiles, type ContextProfiles } from "./context/policy"

const here = dirname(fileURLToPath(import.meta.url))

const DEV_TOKEN = "dev-only-insecure-token"

function findWorkspaceRoot(): string | undefined {
  let dir = here
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * Loads the repo-root .env if present. Absent file is the normal case for CI
 * and for a packaged run.
 *
 * Skipped when the shell supervises this process. In that case the shell owns
 * the configuration and hands it over explicitly, and a developer's .env sitting
 * above an installed binary would otherwise become that machine's credentials -
 * the app looking healthy and nothing saying where the key came from. Found by
 * staging the sidecar inside this very repository, where it picked the key up
 * and reported the lead agent enabled.
 */
export function loadDotEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (env.ORRERY_SERVED_BY_TAURI === "1") return

  const root = findWorkspaceRoot()
  if (!root) return
  const file = join(root, ".env")
  if (!existsSync(file)) return
  process.loadEnvFile(file)
}

export interface HarnessConfig {
  host: string
  port: number
  token: string
  /** True when a token was not supplied by the operator and we minted one for this run. */
  tokenEphemeral: boolean
  allowedOrigins: string[]
  dataDir: string
  /**
   * The project the agent works on. Everything the permission model decides
   * about "inside the workspace" is relative to these.
   */
  workspaceRoots: string[]
  /** Set by Tauri when it spawns us as its sidecar; dev leaves it unset. */
  supervised: boolean
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): HarnessConfig {
  const supervised = env.ORRERY_SERVED_BY_TAURI === "1"
  const supplied = env.ORRERY_TOKEN?.trim()
  const token = supplied || (supervised ? randomBytes(32).toString("hex") : DEV_TOKEN)

  const origins = (env.ORRERY_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)

  const workspace = env.ORRERY_WORKSPACE ?? ""
  // The desktop shell supplies one directory, whose name may contain commas.
  const roots = (supervised ? [workspace] : workspace.split(","))
    .map((root) => root.trim())
    .filter(Boolean)

  return {
    host: env.ORRERY_HOST ?? "127.0.0.1",
    port: Number(env.ORRERY_PORT ?? 4000),
    token,
    tokenEphemeral: !supplied,
    allowedOrigins: origins.length > 0 ? origins : defaultOrigins(),
    dataDir: env.ORRERY_DATA_DIR ?? join(findWorkspaceRoot() ?? here, ".orrery"),
    workspaceRoots: roots.length > 0 ? roots : [process.cwd()],
    supervised,
  }
}

function defaultOrigins(): string[] {
  return [
    "http://localhost:1420",
    "http://127.0.0.1:1420",
    "tauri://localhost",
    "http://tauri.localhost",
  ]
}

export function resolveDataDir(config: HarnessConfig): string {
  return resolve(config.dataDir)
}

/**
 * Tuning for the context view, kept out of `HarnessConfig` because the agent
 * runs fine with none of it set.
 *
 * These are env-tunable rather than constants because the honest value of each
 * one is a measurement, not an opinion: the store counts what offloading saves
 * and how often the agent has to reopen a handle, and the dial only means
 * anything if it can be moved against that number.
 */
export interface OffloadConfig {
  thresholdTokens?: number
  liveWindow?: number
  protectNewestPerSubject?: boolean
  /**
   * Off by setting ORRERY_DISTILL=0. Distilling an index entry is a model call,
   * so the operator gets to decide whether the harness spends on it; the default
   * is on because an index of byte counts answers too few questions to be worth
   * its own storage.
   */
  distillation?: boolean
  /**
   * Off unless `ORRERY_AGENT_OFFLOAD=1`, and unset means unset rather than `false`: this
   * file answers "what did the operator say", and the reader decides the default.
   *
   * What the switch buys is a context budget for a long recon hop. What it costs has to be
   * measured rather than argued, because the expert's coverage answer is produced by the
   * same render that evicts: an evicted whole-file read makes the next whole-file
   * `write_file` a refusal, correctly, since the agent can no longer write what it cannot
   * see. That is why it is opt-in, and why `runtime.test.ts` carries both the eviction case
   * and the control that leaves the knob off.
   */
  agentOffload?: boolean
  /**
   * Caps on the distiller, per conversation.
   *
   * These are the guard that did not exist when §9.5 measured the bill: distillation is
   * one model call per offloaded entry, so its cost grows linearly with how many entries
   * the views evict, and the only brake used to be switching the whole feature off.
   *
   * Defaults are a safety net, chosen to be far above anything measured (a six-file recon
   * hop with three repeats spent 3 calls / 2,562 input tokens) - not a tuned ideal. Both
   * are per conversation; once a conversation has spent its budget, further entries stay
   * mechanical, which is a valid index and a visible one (the skip is counted).
   */
  distillMaxEntries?: number
  distillMaxTokens?: number
  distillMaxConcurrent?: number
  distillTimeoutMs?: number
  distillMaxQueued?: number
  contextWindowTokens?: number
  responseReserveTokens?: number
  profiles?: ContextProfiles
}

export function readOffloadConfig(env: NodeJS.ProcessEnv = process.env): OffloadConfig {
  const config: OffloadConfig = {}
  const profiles = readContextProfiles(env.ORRERY_CONTEXT_PROFILES)
  if (profiles) config.profiles = profiles

  const threshold = positiveInt(env.ORRERY_OFFLOAD_THRESHOLD)
  if (threshold !== undefined) config.thresholdTokens = threshold

  // Same tri-state as the protection switch: `0` is an answer, an unset variable is not,
  // and the default (off) is decided by the reader that has to act on it.
  const agentOffload = triState(env.ORRERY_AGENT_OFFLOAD)
  if (agentOffload !== undefined) config.agentOffload = agentOffload

  const window = positiveInt(env.ORRERY_OFFLOAD_LIVE_WINDOW)
  if (window !== undefined) config.liveWindow = window

  const protect = triState(env.ORRERY_OFFLOAD_PROTECT)
  if (protect !== undefined) config.protectNewestPerSubject = protect

  const distiller = triState(env.ORRERY_DISTILL)
  if (distiller !== undefined) config.distillation = distiller

  // Caps, not estimates: an operator who sets one is stating how much index quality may
  // cost, and there is deliberately no "0 = unlimited" escape - unbounded cost is the
  // defect these exist to close, so the way to disable the feature remains ORRERY_DISTILL=0.
  const maxEntries = positiveInt(env.ORRERY_DISTILL_MAX_ENTRIES)
  if (maxEntries !== undefined) config.distillMaxEntries = maxEntries

  const maxTokens = positiveInt(env.ORRERY_DISTILL_MAX_TOKENS)
  if (maxTokens !== undefined) config.distillMaxTokens = maxTokens

  const contextWindow = positiveInt(env.ORRERY_CONTEXT_WINDOW)
  if (contextWindow !== undefined && contextWindow > 0) config.contextWindowTokens = contextWindow
  const reserve = positiveInt(env.ORRERY_CONTEXT_RESPONSE_RESERVE)
  if (reserve !== undefined) config.responseReserveTokens = reserve

  const concurrency = positiveInt(env.ORRERY_DISTILL_MAX_CONCURRENT)
  if (concurrency !== undefined && concurrency > 0) config.distillMaxConcurrent = concurrency
  const timeout = positiveInt(env.ORRERY_DISTILL_TIMEOUT_MS)
  if (timeout !== undefined && timeout > 0) config.distillTimeoutMs = timeout
  const queued = positiveInt(env.ORRERY_DISTILL_MAX_QUEUED)
  if (queued !== undefined && queued > 0) config.distillMaxQueued = queued

  return config
}

function triState(raw: string | undefined): boolean | undefined {
  const value = raw?.trim().toLowerCase()
  if (value === "0" || value === "false") return false
  if (value === "1" || value === "true") return true
  return undefined
}

function positiveInt(raw: string | undefined): number | undefined {
  const text = raw?.trim()
  // Number("") is 0, and a stray `ORRERY_OFFLOAD_THRESHOLD=` in a .env would
  // otherwise mean "offload everything".
  if (!text) return undefined

  const value = Number(text)
  return Number.isInteger(value) && value >= 0 ? value : undefined
}
