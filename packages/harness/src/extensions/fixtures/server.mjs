import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const server = new Server({ name: 'orrery-test', version: '1' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async request => ({
  tools: [{ name: request.params?.cursor ? 'second' : 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
  ...(request.params?.cursor ? {} : { nextCursor: 'page-2' }),
}))
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  if (request.params.arguments?.wait) await new Promise(resolve => {
    const timer = setTimeout(resolve, 60_000)
    extra.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
  return { content: [{ type: 'text', text: JSON.stringify({ args: request.params.arguments, cwd: process.cwd(),
    fixture: process.env.TEST_REF, inherited: Boolean(process.env.ORRERY_TEST_PRIVATE) }) }] }
})
await server.connect(new StdioServerTransport())
