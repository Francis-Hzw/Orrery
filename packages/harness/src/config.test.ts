import { describe, expect, it } from "vitest"
import { readConfig, readOffloadConfig } from "../src/config"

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
