import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { McpServerConfig, McpToolInfo } from '@orrery/shared'
import { spawn } from 'node:child_process'
import { join } from 'node:path'

export interface McpConnection {
  list(signal?: AbortSignal): Promise<McpToolInfo[]>
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  close(): Promise<void>
}
export type McpConnector = (server: McpServerConfig, cwd: string, signal?: AbortSignal) => Promise<McpConnection>

function references(refs: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(refs ?? {}).map(([key, variable]) => {
    const value = process.env[variable]
    if (!value) throw new Error('A configured MCP environment reference is missing')
    return [key, value]
  }))
}

/** Kill only the owned process tree while its root is still alive. */
async function closeTransport(transport: Transport): Promise<void> {
  if (process.platform === 'win32' && transport instanceof StdioClientTransport && transport.pid) {
    const pid = transport.pid
    await new Promise<void>(resolve => {
      const killer = spawn(join(process.env.SystemRoot ?? 'C:/Windows', 'System32/taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore', timeout: 5000,
      })
      killer.once('error', () => resolve())
      killer.once('close', () => resolve())
    })
  }
  await transport.close()
}

export const connectMcp: McpConnector = async (server, cwd, signal) => {
  signal?.throwIfAborted()
  const client = new Client({ name: 'orrery', version: '0.1.1' })
  const transport = server.transport === 'stdio'
    ? new StdioClientTransport({ command: server.command!, args: server.args ?? [], cwd,
        env: { ...getDefaultEnvironment(), ...references(server.envRefs) }, stderr: 'ignore', maxBufferSize: 2 * 1024 * 1024 })
    : new StreamableHTTPClientTransport(new URL(server.url!), { requestInit: { headers: references(server.headerRefs), redirect: 'error' },
        fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
        reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 } })
  let closed = false
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    if (closing) return closing
    closed = true
    closing = (async () => {
      await closeTransport(transport).catch(() => {})
      await client.close().catch(() => {})
    })()
    return closing
  }
  const onAbort = () => { void close() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await client.connect(transport, { timeout: 10_000, ...(signal ? { signal } : {}) })
    signal?.throwIfAborted()
  } catch {
    await close()
    throw new Error('MCP connection failed; check the command, endpoint and environment references')
  } finally { signal?.removeEventListener('abort', onAbort) }
  return {
    async list(signal) {
      if (closed) throw new Error('MCP connection closed')
      signal?.throwIfAborted()
      const onAbort = () => { void close() }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const tools: McpToolInfo[] = []
        const cursors = new Set<string>()
        let cursor: string | undefined
        do {
          const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 15_000, ...(signal ? { signal } : {}) })
          for (const tool of page.tools) {
            if (tools.some(entry => entry.name === tool.name)) throw new Error('Duplicate MCP tool name')
            tools.push({ name: tool.name, ...(tool.description ? { description: tool.description.slice(0, 4096) } : {}), inputSchema: tool.inputSchema })
            if (tools.length > 256) throw new Error('Too many MCP tools')
          }
          cursor = page.nextCursor
          if (cursor && cursors.has(cursor)) throw new Error('Repeated MCP pagination cursor')
          if (cursor) cursors.add(cursor)
          if (cursors.size > 32) throw new Error('Too many MCP pages')
        } while (cursor)
        return tools
      } finally { signal?.removeEventListener('abort', onAbort) }
    },
    async call(name, args, signal) {
      if (closed) throw new Error('MCP connection closed')
      const onAbort = () => { void close() }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        signal?.throwIfAborted()
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000, maxTotalTimeout: 60_000, ...(signal ? { signal } : {}) })
        const output = JSON.stringify(result)
        return output.length > 128_000 ? { truncated: true, text: output.slice(0, 128_000) } : result
      } finally { signal?.removeEventListener('abort', onAbort) }
    },
    close,
  }
}
