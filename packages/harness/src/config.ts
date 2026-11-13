import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import { randomBytes } from "node:crypto"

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

/** Loads the repo-root .env if present. Absent file is the normal case for CI and packaged runs. */
export function loadDotEnv(): void {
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

  const roots = (env.ORRERY_WORKSPACE ?? "")
    .split(",")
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
