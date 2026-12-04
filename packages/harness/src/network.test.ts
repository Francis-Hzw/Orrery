import { describe, expect, it } from "vitest"
import { networkFailure, validProxy, diagnose, configureProxy } from "./network"
import http from "node:http"
describe("connection diagnostics", () => {
  it.each([[{ cause: { code: "ENOTFOUND", message: "secret" } }, "dns"], [{ status: 401 }, "auth"], [{ status: 429 }, "quota"], [{ status: 407 }, "proxy"], [{ code: "UND_ERR_CONNECT_TIMEOUT" }, "timeout"], [{ code: "CERT_HAS_EXPIRED" }, "tls"]])("classifies without exposing error content", (error, code) => {
    const result = networkFailure(error); expect(result.code).toBe(code); expect(JSON.stringify(result)).not.toContain("secret")
  })
  it("validates proxy and missing config without external calls", async () => {
    expect(validProxy("http://127.0.0.1:7890")).toBe(true)
    for (const url of ["socks5://localhost:1080", "http://user:secret@proxy", "https://proxy/path", "https://proxy?q=secret"]) expect(validProxy(url)).toBe(false)
    expect(await diagnose("model", {})).toMatchObject({ code: "config" }); expect(await diagnose("search", {})).toMatchObject({ code: "config" })
  })
  it("routes global fetch and HTTP through the configured local proxy", async () => {
    const seen: string[] = []
    const server = http.createServer((req, res) => { seen.push(req.url ?? ""); res.end("fixture-proxy") })
    const sockets = new Set<import("node:net").Socket>()
    server.on("connect", (req, socket) => {
      seen.push(req.url ?? ""); sockets.add(socket as import("node:net").Socket)
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nfixture-proxy"))
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as { port: number }).port
    const restore = configureProxy({ ORRERY_PROXY_URL: "http://127.0.0.1:" + port })
    try {
      expect(await (await fetch("http://proxy-probe.invalid/test", { signal: AbortSignal.timeout(3000) })).text()).toBe("fixture-proxy")
      await new Promise<void>((resolve, reject) => http.get("http://proxy-probe.invalid/http", res => { res.resume(); res.on("end", resolve) }).on("error", reject))
      expect(seen).toContain("proxy-probe.invalid:80"); expect(seen).toContain("http://proxy-probe.invalid/http")
    } finally { restore?.(); sockets.forEach(s => s.destroy()); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })
})
