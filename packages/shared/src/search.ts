export const SEARCH_PROVIDERS = [
  { id: "tavily", label: "Tavily", keyEnv: "TAVILY_API_KEY", endpointEnv: "TAVILY_SEARCH_URL", defaultEndpoint: "https://api.tavily.com/search" },
  { id: "brave", label: "Brave Search", keyEnv: "BRAVE_SEARCH_API_KEY", endpointEnv: "BRAVE_SEARCH_URL", defaultEndpoint: "https://api.search.brave.com/res/v1/web/search" },
  { id: "serper", label: "Serper", keyEnv: "SERPER_API_KEY", endpointEnv: "SERPER_SEARCH_URL", defaultEndpoint: "https://google.serper.dev/search" },
] as const

export type SearchProvider = (typeof SEARCH_PROVIDERS)[number]["id"]

/** Public status only: credentials and custom addresses never cross this API. */
export interface SearchSettingsStatus {
  provider: SearchProvider | null
  enabled: boolean
  configured: boolean
  customEndpoint: boolean
  error: string | null
}

export function validSearchEndpoint(value: string): boolean {
  try {
    const url = new URL(value)
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    return (url.protocol === "https:" || (url.protocol === "http:" && local)) &&
      !url.username && !url.password && !url.search && !url.hash && value.length <= 2048
  } catch { return false }
}
