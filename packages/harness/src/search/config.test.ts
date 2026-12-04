import { describe, expect, it } from "vitest"
import { SEARCH_PROVIDERS, validSearchEndpoint } from "@orrery/shared"
import { readSearchConfig } from "./config"

describe("search configuration", () => {
  it("stays off by default, even with a key", () => {
    expect(readSearchConfig({}).config).toBeUndefined()
    expect(readSearchConfig({ TAVILY_API_KEY: "fixture" }).config).toBeUndefined()
  })
  it.each(SEARCH_PROVIDERS)("selects $id credentials independently", (profile) => {
    const result = readSearchConfig({ ORRERY_SEARCH_ENABLED: "1", ORRERY_SEARCH_PROVIDER: profile.id, [profile.keyEnv]: " fixture-key ", [profile.endpointEnv]: "https://search.example/custom" })
    expect(result.config).toEqual({ provider: profile.id, apiKey: "fixture-key", endpoint: "https://search.example/custom" })
    expect(result.status).toMatchObject({ configured: true, enabled: true, customEndpoint: true })
    expect(JSON.stringify(result.status)).not.toMatch(/fixture-key|search.example/)
  })
  it("does not borrow keys from other providers or fail startup on bad settings", () => {
    expect(readSearchConfig({ ORRERY_SEARCH_ENABLED: "1", ORRERY_SEARCH_PROVIDER: "brave", TAVILY_API_KEY: "fixture" }).config).toBeUndefined()
    const bad = readSearchConfig({ ORRERY_SEARCH_ENABLED: "1", ORRERY_SEARCH_PROVIDER: "secret-unknown" })
    expect(bad.config).toBeUndefined()
    expect(JSON.stringify(bad.status)).not.toContain("secret-unknown")
    expect(readSearchConfig({ ORRERY_SEARCH_ENABLED: "1", TAVILY_API_KEY: "bad\nkey" }).config).toBeUndefined()
    expect(readSearchConfig({ ORRERY_SEARCH_ENABLED: "1", TAVILY_API_KEY: "fixture", TAVILY_SEARCH_URL: "http://external.test" }).config).toBeUndefined()
  })
  it.each(["http://external.test/search", "https://user:pass@search.test", "https://search.test?q=key", "https://search.test/#key", "file:///tmp/search", "not-a-url"])("rejects endpoint %s", (url) => {
    expect(validSearchEndpoint(url)).toBe(false)
  })
  it.each(["https://search.test/search", "http://localhost:9000/search", "http://127.0.0.1:9000/search", "http://[::1]:9000/search"])("accepts endpoint %s", (url) => {
    expect(validSearchEndpoint(url)).toBe(true)
  })
})
