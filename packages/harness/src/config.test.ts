import { describe, expect, it } from "vitest"
import { readConfig } from "../src/config"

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
