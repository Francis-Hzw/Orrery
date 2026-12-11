export interface InstalledSkill {
  id: string
  name: string
  description: string
  path: string
  source: 'installed' | 'workspace' | 'plugin'
  pluginId?: string
  enabled: boolean
  available: boolean
}

export interface McpServerConfig {
  id: string
  name: string
  enabled: boolean
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  /** Map child environment/header names to existing environment variable names. */
  envRefs?: Record<string, string>
  headerRefs?: Record<string, string>
}

export interface InstalledMcpServer {
  id: string
  name: string
  enabled: boolean
  transport: 'stdio' | 'http'
  status: 'idle' | 'connected' | 'error'
  toolCount: number
  pluginId?: string
}

export interface ExtensionList {
  skills: InstalledSkill[]
  mcpServers: InstalledMcpServer[]
  configAvailable: boolean
  plugins: import('./plugins').InstalledPlugin[]
  selectedTheme: string | null
}

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}
