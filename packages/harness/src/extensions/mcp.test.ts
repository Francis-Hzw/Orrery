import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { connectMcp, type McpConnection } from './mcp'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

it('speaks real stdio MCP, follows pagination, limits inherited environment and cancels calls', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'orrery-mcp-stdio-')))
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }))
  const previous = [process.env.ORRERY_TEST_REF, process.env.ORRERY_TEST_PRIVATE]
  process.env.ORRERY_TEST_REF = 'fixture-value'; process.env.ORRERY_TEST_PRIVATE = 'do-not-inherit'
  cleanups.push(() => {
    for (const [index, key] of ['ORRERY_TEST_REF', 'ORRERY_TEST_PRIVATE'].entries()) {
      if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]
    }
  })
  const connection = await connectMcp({ id: 'stdio', name: 'Test', enabled: true, transport: 'stdio', command: process.execPath,
    args: [join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'server.mjs')], envRefs: { TEST_REF: 'ORRERY_TEST_REF' } }, cwd)
  cleanups.push(() => connection.close())
  expect((await connection.list()).map(tool => tool.name)).toEqual(['echo', 'second'])
  const result = await connection.call('echo', { text: 'hello' }) as { content: { text: string }[] }
  expect(JSON.parse(result.content[0]!.text)).toEqual({ args: { text: 'hello' }, cwd, fixture: 'fixture-value', inherited: false })
  const controller = new AbortController()
  const pending = connection.call('echo', { wait: true }, controller.signal)
  controller.abort()
  await expect(pending).rejects.toThrow()
  await connection.close()
  await expect(connection.list()).rejects.toThrow(/closed/)
}, 15_000)

it('speaks Streamable HTTP MCP on loopback and refuses redirects', async () => {
  const peers: Server[] = []
  const listener = createServer(async (request, response) => {
    if (request.url === '/redirect') { response.writeHead(307, { location: '/mcp' }); response.end(); return }
    const peer = new Server({ name: 'http-test', version: '1' }, { capabilities: { tools: {} } })
    peer.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }))
    peer.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'pong' }] }))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    peers.push(peer)
    await peer.connect(transport)
    await transport.handleRequest(request, response)
  })
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => { await Promise.all(peers.map(peer => peer.close())); listener.closeAllConnections(); await new Promise<void>(resolve => listener.close(() => resolve())) })
  const address = listener.address() as { port: number }, url = 'http://127.0.0.1:' + address.port
  const config = { id: 'http', name: 'HTTP', transport: 'http' as const, enabled: true, url: url + '/mcp' }
  let connection: McpConnection | undefined
  cleanups.push(async () => { await connection?.close() })
  connection = await connectMcp(config, process.cwd())
  expect((await connection.list())[0]?.name).toBe('ping')
  expect(await connection.call('ping', {})).toMatchObject({ content: [{ text: 'pong' }] })
  await expect(connectMcp({ ...config, url: url + '/redirect' }, process.cwd())).rejects.toThrow(/connection failed/)
}, 15_000)
