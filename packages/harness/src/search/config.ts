import { SEARCH_PROVIDERS, validSearchEndpoint, type SearchProvider, type SearchSettingsStatus } from "@orrery/shared"

export interface SearchConfig { provider: SearchProvider; apiKey: string; endpoint: string }

export function readSearchConfig(env: NodeJS.ProcessEnv = process.env): { status: SearchSettingsStatus; config?: SearchConfig } {
  const profile = SEARCH_PROVIDERS.find((entry) => entry.id === (env.ORRERY_SEARCH_PROVIDER ?? "tavily"))
  const enabled = env.ORRERY_SEARCH_ENABLED === "1"
  const apiKey = profile ? (env[profile.keyEnv] ?? "").trim() : ""
  const custom = profile ? (env[profile.endpointEnv] ?? "").trim() : ""
  const endpoint = custom || profile?.defaultEndpoint || ""
  const error = !profile ? "请选择支持的搜索服务。"
    : !apiKey ? "请在设置中填写所选搜索服务的 API Key。"
    : /[\r\n]/.test(apiKey) ? "搜索 API Key 格式无效，请重新填写。"
    : !validSearchEndpoint(endpoint) ? "搜索接口地址无效：请使用 HTTPS（本机代理可用 HTTP），不要包含凭据、查询参数或片段。" : null
  const status: SearchSettingsStatus = { provider: profile?.id ?? null, enabled, configured: error === null, customEndpoint: custom.length > 0, error }
  return { status, ...(enabled && !error && profile ? { config: { provider: profile.id, apiKey, endpoint } } : {}) }
}
