import { afterEach, describe, expect, it, vi } from "vitest"
import { SEARCH_PROVIDERS } from "@orrery/shared"
import { defaultPolicy } from "../permissions/defaults"
import { readSearchConfig, type SearchConfig } from "../search/config"
import { defaultToolRegistry } from "./index"
import { ToolRegistry, invokeTool } from "./registry"
import { createWebSearchTool } from "./web-search"

const config: SearchConfig = { provider: "tavily", apiKey: "fixture-secret-key", endpoint: "https://search.example/search" }
const ctx = { policy: defaultPolicy([process.cwd()]), cwd: process.cwd() }
const call = { callId: "search-call", name: "web_search", args: { query: " 最新资料 " } }
const payload = { results: [{ title: "Example", url: "https://example.org/article", content: "Snippet" }] }
const json = (value: unknown) => Response.json(value)
const response = () => vi.fn<typeof fetch>().mockResolvedValue(json(payload))
const registry = (fetcher: typeof fetch, settings = config, timeoutMs?: number) => new ToolRegistry([createWebSearchTool(settings, { fetch: fetcher, timeoutMs })])
const run = (fetcher: typeof fetch, settings = config) => invokeTool(registry(fetcher, settings), call, ctx, { outcome: "allow" })
afterEach(() => vi.useRealTimers())

describe("web_search", () => {
  it("registers only when explicitly configured", () => {
    expect(defaultToolRegistry().get("web_search")).toBeUndefined()
    expect(defaultToolRegistry({ search: config }).get("web_search")).toBeDefined()
    const search = readSearchConfig({ ORRERY_SEARCH_ENABLED: "1" }).config
    expect(defaultToolRegistry({ search }).get("web_search")).toBeUndefined()
  })
  it("asks before sending, and a denial or policy block sends nothing", async () => {
    const fetcher = response()
    const tools = registry(fetcher)
    const pending = await invokeTool(tools, call, ctx)
    expect(pending).toMatchObject({ status: "needs-approval", request: { level: "egress" } })
    expect(JSON.stringify(pending)).toContain("search.example")
    expect(JSON.stringify(pending)).not.toContain(config.apiKey)
    expect(await invokeTool(tools, call, ctx, { outcome: "deny" })).toMatchObject({ status: "refused", by: "human" })
    expect(await invokeTool(tools, call, { ...ctx, policy: { ...ctx.policy, gates: { egress: "block" } } }, { outcome: "allow" })).toMatchObject({ status: "refused", by: "policy" })
    expect(fetcher).not.toHaveBeenCalled()
  })
  it.each(SEARCH_PROVIDERS)("uses the $id wire protocol and normalizes results", async (profile) => {
    const rows = [{ title: "Example", url: "https://example.org/article", link: "https://example.org/article", content: "Snippet", description: "Snippet", snippet: "Snippet", date: "2026-12-04" }]
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json(profile.id === "tavily" ? { results: rows } : profile.id === "brave" ? { web: { results: rows } } : { organic: rows }))
    const result = await run(fetcher, { ...config, provider: profile.id })
    expect(result).toMatchObject({ status: "ok", data: { provider: profile.id, query: "最新资料", results: [{ title: "Example", url: "https://example.org/article", snippet: "Snippet" }] } })
    const [url, init] = fetcher.mock.calls[0]!
    expect(init?.redirect).toBe("error")
    expect(String(url)).not.toContain(config.apiKey)
    const headers = init?.headers as Record<string, string>
    if (profile.id === "brave") {
      expect(init?.method).toBe("GET")
      expect(headers["X-Subscription-Token"]).toBe(config.apiKey)
      expect(new URL(String(url)).searchParams.get("q")).toBe("最新资料")
      expect(new URL(String(url)).searchParams.get("count")).toBe("5")
    } else {
      expect(init?.method).toBe("POST")
      const body = JSON.parse(init?.body as string)
      expect(body).toMatchObject(profile.id === "tavily" ? { query: "最新资料", max_results: 5, include_answer: false, include_raw_content: false, include_images: false } : { q: "最新资料", num: 5 })
      expect(headers[profile.id === "tavily" ? "Authorization" : "X-API-KEY"]).toBe(profile.id === "tavily" ? `Bearer ${config.apiKey}` : config.apiKey)
      expect(init?.body).not.toContain(config.apiKey)
    }
  })
  it.each([{ query: " " }, { query: "x".repeat(513) }, { query: "x", maxResults: 11 }, { query: "x", maxResults: 1.5 }, { query: "x", endpoint: "https://evil.test" }])("rejects invalid arguments %j", async (args) => {
    const fetcher = response()
    expect(await invokeTool(registry(fetcher), { ...call, args }, ctx, { outcome: "allow" })).toMatchObject({ status: "error" })
    expect(fetcher).not.toHaveBeenCalled()
  })
  it("bounds, deduplicates and removes unsafe results and echoed credentials", async () => {
    const rows = [
      { title: "unsafe", url: "javascript:alert(1)" },
      { title: "credentials", url: "https://user:pass@host.test" },
      { title: "echo", url: `https://host.test/?key=${config.apiKey}` },
      ...Array.from({ length: 15 }, (_, i) => ({ title: `${config.apiKey}${"t".repeat(300)}`, url: `https://example.org/${Math.floor(i / 2)}`, content: "s".repeat(3000) })),
    ]
    const result = await run(vi.fn<typeof fetch>().mockResolvedValue(json({ results: rows })))
    expect(result.status).toBe("ok")
    if (result.status !== "ok") return
    const data = result.data as { results: { title: string; snippet: string }[] }
    expect(data.results).toHaveLength(5)
    expect(data.results.every((row) => row.title.length <= 200 && row.snippet.length <= 1800)).toBe(true)
    expect(JSON.stringify(result)).not.toContain(config.apiKey)
  })
  it.each([401, 403, 429, 500, 302])("reports HTTP %s safely as an error", async (status) => {
    const result = await run(vi.fn<typeof fetch>().mockResolvedValue(new Response(config.apiKey, { status })))
    expect(result.status).toBe("error")
    expect(JSON.stringify(result)).not.toContain(config.apiKey)
  })
  it.each([{}, { error: "fixture-secret-key" }, { results: "wrong" }, { results: [{ title: "bad", url: "bad" }] }])("refuses malformed or failed results %j", async (body) => {
    expect((await run(vi.fn<typeof fetch>().mockResolvedValue(json(body)))).status).toBe("error")
  })
  it("accepts legitimate empty results", async () => {
    expect(await run(vi.fn<typeof fetch>().mockResolvedValue(json({ results: [] })))).toMatchObject({ status: "ok", data: { results: [] } })
    expect(await run(vi.fn<typeof fetch>().mockResolvedValue(json({ query: { original: "missing" } })), { ...config, provider: "brave" })).toMatchObject({ status: "ok", data: { results: [] } })
  })
  it("hides network errors and recognizes DNS failures", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error(config.apiKey, { cause: { code: "ENOTFOUND" } }))
    const result = await run(fetcher)
    expect(result).toMatchObject({ status: "error", message: expect.stringContaining("无法解析") })
    expect(JSON.stringify(result)).not.toContain(config.apiKey)
    expect(await run(vi.fn<typeof fetch>().mockRejectedValue(new Error(config.apiKey)))).toMatchObject({ status: "error", message: expect.stringContaining("无法连接") })
  })
  it("bounds response bytes even without content-length", async () => {
    expect(await run(vi.fn<typeof fetch>().mockResolvedValue(new Response("x".repeat(1024 * 1024 + 1))))).toMatchObject({ status: "error", message: expect.stringContaining("过大") })
    expect(await run(vi.fn<typeof fetch>().mockResolvedValue(new Response("small", { headers: { "content-length": "2000000" } })))).toMatchObject({ status: "error", message: expect.stringContaining("过大") })
    expect(await run(vi.fn<typeof fetch>().mockResolvedValue(new Response("not json")))).toMatchObject({ status: "error", message: expect.stringContaining("JSON") })
  })
  it("stops reading a stalled body on timeout", async () => {
    vi.useFakeTimers()
    const cancelled = vi.fn()
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("{")) }, cancel: cancelled })
    const pending = invokeTool(registry(vi.fn<typeof fetch>().mockResolvedValue(new Response(body)), config, 50), call, ctx, { outcome: "allow" })
    await vi.advanceTimersByTimeAsync(51)
    expect(await pending).toMatchObject({ status: "error", message: expect.stringContaining("超时") })
    expect(cancelled).toHaveBeenCalled()
  })
  it("cancels an in-flight request and never starts a pre-cancelled one", async () => {
    const controller = new AbortController()
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error(config.apiKey)), { once: true })
    }))
    const tools = registry(fetcher)
    const pending = invokeTool(tools, call, { ...ctx, signal: controller.signal }, { outcome: "allow" })
    controller.abort()
    expect(await pending).toMatchObject({ status: "error", message: "搜索已取消。" })
    expect(await invokeTool(tools, call, { ...ctx, signal: controller.signal }, { outcome: "allow" })).toMatchObject({ status: "error", message: "搜索已取消。" })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
