import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { loadDotEnv, readConfig, readOffloadConfig } from "../src/config"

const DEV_TOKEN = "dev-only-insecure-token"

describe("readConfig", () => {
  it("falls back to the known dev token when unsupervised", () => {
    const config = readConfig({})
    expect(config.token).toBe(DEV_TOKEN)
    expect(config.tokenEphemeral).toBe(true)
    expect(config.supervised).toBe(false)
  })

  it("mints a fresh per-run token when Tauri supervises and supplied none", () => {
    const a = readConfig({ ORRERY_SERVED_BY_TAURI: "1" })
    const b = readConfig({ ORRERY_SERVED_BY_TAURI: "1" })

    expect(a.token).toMatch(/^[0-9a-f]{64}$/)
    expect(a.token).not.toBe(b.token)
    // The dev token must never be what a packaged build ends up using.
    expect(a.token).not.toBe(DEV_TOKEN)
  })

  it("prefers an operator-supplied token over both paths", () => {
    expect(readConfig({ ORRERY_TOKEN: "given", ORRERY_SERVED_BY_TAURI: "1" }).token).toBe("given")
    expect(readConfig({ ORRERY_TOKEN: "given" }).tokenEphemeral).toBe(false)
  })

  it("treats a whitespace-only token as absent", () => {
    expect(readConfig({ ORRERY_TOKEN: "   " }).token).toBe(DEV_TOKEN)
  })

  it("parses the origin allowlist, trimming and dropping blanks", () => {
    const config = readConfig({ ORRERY_ALLOWED_ORIGINS: " http://a.test ,, http://b.test," })
    expect(config.allowedOrigins).toEqual(["http://a.test", "http://b.test"])
  })

  it("keeps the packaged Tauri origins in the default allowlist", () => {
    const config = readConfig({})
    expect(config.allowedOrigins).toContain("http://localhost:1420")
    expect(config.allowedOrigins).toContain("tauri://localhost")
    expect(config.allowedOrigins).toContain("http://tauri.localhost")
  })

  it("preserves commas in the desktop workspace directory", () => {
    expect(readConfig({ ORRERY_SERVED_BY_TAURI: "1", ORRERY_WORKSPACE: "C:\\Projects\\A,B" }).workspaceRoots)
      .toEqual(["C:\\Projects\\A,B"])
  })

  it("retains comma-separated workspace roots for the standalone harness", () => {
    expect(readConfig({ ORRERY_WORKSPACE: "C:\\A,C:\\B" }).workspaceRoots)
      .toEqual(["C:\\A", "C:\\B"])
  })
})

describe("readOffloadConfig", () => {
  it("sends back nothing when the operator set nothing, so the defaults apply", () => {
    expect(readOffloadConfig({})).toEqual({})
  })

  it("accepts a zero live window, which means something different from unset", () => {
    expect(readOffloadConfig({ ORRERY_OFFLOAD_LIVE_WINDOW: "0" })).toEqual({ liveWindow: 0 })
  })

  it("reads the protection switch both ways", () => {
    expect(readOffloadConfig({ ORRERY_OFFLOAD_PROTECT: "false" })).toEqual({ protectNewestPerSubject: false })
    expect(readOffloadConfig({ ORRERY_OFFLOAD_PROTECT: "0" })).toEqual({ protectNewestPerSubject: false })
    expect(readOffloadConfig({ ORRERY_OFFLOAD_PROTECT: "TRUE" })).toEqual({ protectNewestPerSubject: true })
  })

  it("treats an unset expert switch as no answer, and 0 as one", () => {
    // The first half is the convention this file runs on: absence is reported as absence,
    // so the default belongs to the reader that has to act on it.
    expect(readOffloadConfig({})).not.toHaveProperty("agentOffload")
    expect(readOffloadConfig({ ORRERY_AGENT_OFFLOAD: "1" })).toEqual({ agentOffload: true })
    expect(readOffloadConfig({ ORRERY_AGENT_OFFLOAD: "0" })).toEqual({ agentOffload: false })
  })

  it("reads the distillation caps, and ignores garbage instead of inventing a limit", () => {
    expect(readOffloadConfig({ ORRERY_DISTILL_MAX_ENTRIES: "24", ORRERY_DISTILL_MAX_TOKENS: "120000" })).toEqual({
      distillMaxEntries: 24,
      distillMaxTokens: 120_000,
    })
    // A stray `ORRERY_DISTILL_MAX_ENTRIES=` in a .env must not become "limit of 0", which
    // would disable the index's quality upgrade entirely and read as a working budget.
    expect(readOffloadConfig({ ORRERY_DISTILL_MAX_ENTRIES: "" })).toEqual({})
    expect(readOffloadConfig({ ORRERY_DISTILL_MAX_ENTRIES: "nan" })).toEqual({})
    expect(readOffloadConfig({ ORRERY_DISTILL_MAX_TOKENS: "-5" })).toEqual({})
  })

  it("reads total context and concurrency controls, without treating zero as unlimited", () => {
    expect(readOffloadConfig({ ORRERY_CONTEXT_WINDOW: "64000", ORRERY_CONTEXT_RESPONSE_RESERVE: "4000",
      ORRERY_DISTILL_MAX_CONCURRENT: "3" })).toEqual({ contextWindowTokens: 64000, responseReserveTokens: 4000, distillMaxConcurrent: 3 })
    expect(readOffloadConfig({ ORRERY_CONTEXT_WINDOW: "0", ORRERY_DISTILL_MAX_CONCURRENT: "0" })).toEqual({})
    expect(readOffloadConfig({ ORRERY_CONTEXT_RESPONSE_RESERVE: "0" })).toEqual({ responseReserveTokens: 0 })
  })

  it("ignores garbage instead of turning it into a NaN threshold", () => {
    // A NaN threshold would offload every message or none, silently, for the
    // rest of the session.
    expect(readOffloadConfig({ ORRERY_OFFLOAD_THRESHOLD: "big", ORRERY_OFFLOAD_LIVE_WINDOW: "-2" })).toEqual({})
    expect(readOffloadConfig({ ORRERY_OFFLOAD_THRESHOLD: "1.5" })).toEqual({})
    expect(readOffloadConfig({ ORRERY_OFFLOAD_PROTECT: "yes" })).toEqual({})
  })

  it("treats a bare KEY= in the .env as unset", () => {
    expect(readOffloadConfig({ ORRERY_OFFLOAD_THRESHOLD: "", ORRERY_OFFLOAD_LIVE_WINDOW: "  " })).toEqual({})
  })
})

describe("loadDotEnv", () => {
  it("reads bounded summary lifecycle and model profile settings", () => {
    expect(readOffloadConfig({ ORRERY_DISTILL_TIMEOUT_MS: "2000", ORRERY_DISTILL_MAX_QUEUED: "12",
      ORRERY_CONTEXT_PROFILES: '{"agents":{"lead":{"contextWindowTokens":64000}}}' })).toMatchObject({
      distillTimeoutMs: 2000, distillMaxQueued: 12, profiles: { agents: { lead: { contextWindowTokens: 64000 } } },
    })
    expect(readOffloadConfig({ ORRERY_DISTILL_TIMEOUT_MS: "0", ORRERY_DISTILL_MAX_QUEUED: "-1" })).toEqual({})
  })
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
  const hasRepoEnv = existsSync(join(repoRoot, ".env"))

  it.skipIf(!hasRepoEnv)(
    "is skipped when the shell owns the configuration, and read when it does not",
    () => {
      // The two calls are one line apart against the same file, so the second
      // one proves the first was not simply finding nothing. Staging the
      // packaged sidecar inside this repository is what showed it picking the
      // developer's key up and reporting the lead agent enabled.
      const key = "DEEPSEEK_API_KEY"
      const held = process.env[key]

      try {
        delete process.env[key]

        // Both assertions go through a derived value, never the variable
        // itself: a failing `expect(process.env[key]).toBeUndefined()` prints
        // the credential into the test output, which is the one thing a test
        // about a credential file must not do.
        loadDotEnv({ ORRERY_SERVED_BY_TAURI: "1" })
        expect(process.env[key] === undefined).toBe(true)

        loadDotEnv({})
        expect(typeof process.env[key]).toBe("string")
      } finally {
        if (held === undefined) delete process.env[key]
        else process.env[key] = held
      }
    },
  )
})
