// Dependency-free demonstration of newline-delimited MCP stdio.
// For larger servers use the official MCP SDK and validate all tool arguments.
import { createInterface } from 'node:readline'

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', line => {
  let request
  try { request = JSON.parse(line) } catch { return }
  if (request.id === undefined) return
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + String.fromCharCode(10))
  const error = (code, message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code, message } }) + String.fromCharCode(10))
  if (request.method === 'initialize') reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'hello-orrery', version: '1.0.0' } })
  else if (request.method === 'ping') reply({})
  else if (request.method === 'tools/list') reply({ tools: [{ name: 'echo', description: 'Return a short text without side effects.', inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 8000 } }, required: ['text'], additionalProperties: false } }] })
  else if (request.method === 'tools/call' && request.params?.name === 'echo') {
    const text = request.params.arguments?.text
    if (typeof text !== 'string' || text.length > 8000) error(-32602, 'text must be a string of at most 8000 characters')
    else reply({ content: [{ type: 'text', text }] })
  } else error(-32601, 'Unknown method or tool')
})
