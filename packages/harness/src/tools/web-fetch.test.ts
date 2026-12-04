import { describe, expect, it, vi } from "vitest"
import { createWebFetchTool, extractText, publicAddress, pageURL } from "./web-fetch"
import { defaultPolicy } from "../permissions/defaults"
const ctx = { cwd: process.cwd(), policy: defaultPolicy([]) }
const decision = { level: "egress", gate: "auto", reason: "fixture", summary: "fixture" } as const
describe("public webpage reader", () => {
  it.each(["127.0.0.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "224.0.0.1", "192.0.2.1", "::1", "::ffff:8.8.8.8", "fc00::1", "fe80::1", "2001:db8::1", "2002:0808:0808::1"])("rejects reserved %s", ip => expect(publicAddress(ip)).toBe(false))
  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"])("accepts public %s", ip => expect(publicAddress(ip)).toBe(true))
  it.each(["file:///secret", "https://user:password@example.com", "http://localhost/", "https://example.com:8443"])("rejects unsafe URL %s", url => expect(() => pageURL(url)).toThrow())
  it("strips executable markup, decodes entities and reads article text", () => {
    expect(extractText('<title>A &amp; B</title><nav>skip</nav><article><h1>Hello</h1><script>bad()</script><style>bad</style>&#20013;&#x6587; &lt;data&gt;</article>')).toEqual({ title: "A & B", text: "Hello 中文 <data>" })
  })
  it("pins the public answer and returns truncated static content", async () => {
    const lookup = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }])
    const request = vi.fn(async (_url: URL, _address: { address: string; family: number }, _signal: AbortSignal) => ({ status: 200, headers: { "content-type": "text/html" }, text: "<article>" + "x".repeat(1000) + "</article>" }))
    const tool = createWebFetchTool({ lookup: lookup as never, request })
    const result = await tool.execute({ url: "https://example.com", maxChars: 500 }, ctx, decision) as { text: string; truncated: boolean }
    expect(result.text).toHaveLength(500); expect(result.truncated).toBe(true); expect(request.mock.calls[0]![1]).toEqual({ address: "8.8.8.8", family: 4 })
  })
  it("checks every DNS answer and each redirect before connecting", async () => {
    const request = vi.fn(async (_url: URL, _address: { address: string; family: number }, _signal: AbortSignal) => ({ status: 302, headers: { location: "http://127.0.0.1/secret" }, text: "" }))
    const tool = createWebFetchTool({ lookup: (async () => [{ address: "8.8.8.8", family: 4 }]) as never, request })
    await expect(tool.execute({ url: "https://example.com" }, ctx, decision)).rejects.toThrow("内网")
    expect(request).toHaveBeenCalledTimes(1)
    const mixed = createWebFetchTool({ lookup: (async () => [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }]) as never, request })
    await expect(mixed.execute({ url: "https://example.com" }, ctx, decision)).rejects.toThrow("内网"); expect(request).toHaveBeenCalledTimes(1)
  })
  it("bounds redirects and DNS waiting, and cancels before network access", async () => {
    const request = vi.fn(async (_url: URL, _address: { address: string; family: number }, _signal: AbortSignal) => ({ status: 302, headers: { location: "/next" }, text: "" }))
    const tool = createWebFetchTool({ lookup: (async () => [{ address: "8.8.8.8", family: 4 }]) as never, request })
    await expect(tool.execute({ url: "https://example.com" }, ctx, decision)).rejects.toThrow("重定向")
    expect(request).toHaveBeenCalledTimes(4)
    const stuck = createWebFetchTool({ lookup: (() => new Promise(() => {})) as never, request, timeoutMs: 20 })
    await expect(stuck.execute({ url: "https://example.com" }, ctx, decision)).rejects.toThrow("超时")
    const controller = new AbortController(); controller.abort()
    await expect(tool.execute({ url: "https://example.com" }, { ...ctx, signal: controller.signal }, decision)).rejects.toThrow()
  })
})
