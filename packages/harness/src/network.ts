import { setGlobalProxyFromEnv } from "node:http"
import { createAnswerModel, readModelConfig } from "./models/registry"
import { readSearchConfig } from "./search/config"
import { createWebSearchTool } from "./tools/web-search"
import { defaultPolicy } from "./permissions/defaults"

export function validProxy(raw: string): boolean {
  try { const u = new URL(raw); return ["http:", "https:"].includes(u.protocol) && !!u.hostname && !u.username && !u.password && u.pathname === "/" && !u.search && !u.hash } catch { return false }
}
export function configureProxy(env: NodeJS.ProcessEnv = process.env) {
  const proxy = env.ORRERY_PROXY_URL?.trim()
  if (!proxy) return
  if (!validProxy(proxy)) throw new Error("代理地址无效：仅支持不带凭据和路径的 HTTP/HTTPS 代理。")
  return setGlobalProxyFromEnv({ HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: "localhost,127.0.0.1,::1" })
}
export function networkFailure(error: unknown): { ok: false; code: string; message: string } {
  const codes = new Set<string>(); let status = 0; let item: unknown = error
  for (let i = 0; i < 6 && item && typeof item === "object"; i++) {
    const row = item as { code?: string; status?: number; name?: string; cause?: unknown }
    if (row.code) codes.add(row.code); if (row.name) codes.add(row.name); status ||= row.status ?? 0; item = row.cause
  }
  let code = "network"; let message = "连接失败，请检查网络、接口地址和代理是否可达。"
  if (codes.has("ENOTFOUND") || codes.has("EAI_AGAIN")) { code = "dns"; message = "无法解析主机：检查域名、DNS 或改用可用代理。" }
  else if (status === 407) { code = "proxy"; message = "代理要求认证；当前支持无需认证的 HTTP/HTTPS 代理。" }
  else if ([401, 403].includes(status)) { code = "auth"; message = "认证失败，请检查 API Key 和服务权限。" }
  else if ([402, 429].includes(status)) { code = "quota"; message = "服务额度不足或请求过于频繁，请检查账户与配额。" }
  else if ([...codes].some(c => /TIMEOUT|TIMEDOUT|AbortError|TimeoutError/.test(c))) { code = "timeout"; message = "连接超时，请检查代理与服务可达性。" }
  else if ([...codes].some(c => /CERT|TLS|SSL/.test(c))) { code = "tls"; message = "TLS 证书验证失败，请检查系统时间、证书或代理。" }
  return { ok: false, code, message }
}
/** Explicit user action only. Fixed probe never includes conversation content. */
export async function diagnose(target: "model" | "search", env: NodeJS.ProcessEnv = process.env) {
  const started = Date.now()
  let config: ReturnType<typeof readModelConfig> | undefined
  const search = readSearchConfig(env)
  try { if (target === "model") config = readModelConfig(env); else if (!search.config) throw new Error() }
  catch { return { ok: false, code: "config", message: "配置未完成，请先保存该服务的地址、模型和 API Key。" } }
  try {
    if (config) await createAnswerModel({ ...config, timeoutMs: 10_000, maxRetries: 0, maxTokens: 16 }).invoke("Reply OK.", { signal: AbortSignal.timeout(12_000) })
    else {
      let failure: unknown
      const probe: typeof fetch = async (url, init) => {
        try { const res = await fetch(url, init); if (!res.ok) failure = { status: res.status }; return res }
        catch (error) { failure = error; throw error }
      }
      try { await createWebSearchTool(search.config!, { fetch: probe, timeoutMs: 10_000 }).execute({ query: "Orrery connection test", maxResults: 1 }, { cwd: process.cwd(), policy: defaultPolicy([]) }, { level: "egress", gate: "auto", reason: "用户测试", summary: "连接测试" }) }
      catch (error) { throw failure ?? error }
    }
    return { ok: true, code: "ok", message: "连接成功。", ms: Date.now() - started }
  } catch (error) { return { ...networkFailure(error), ms: Date.now() - started } }
}
