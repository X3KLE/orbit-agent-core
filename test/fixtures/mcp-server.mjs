// A tiny stdio MCP server for tests. Tool count comes from argv[2].
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const extra = Number(process.argv[2] || 0)
const server = new McpServer({ name: 'fixture', version: '1.0.0' })
server.tool('add', 'Add two numbers', { a: z.number(), b: z.number(), title: z.string().optional() }, async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }))
server.tool('fail', 'Always fails', {}, async () => ({ content: [{ type: 'text', text: 'nope' }], isError: true }))
for (let i = 0; i < extra; i++) server.tool(`filler_${i}`, `Filler tool ${i}`, {}, async () => ({ content: [{ type: 'text', text: `filler ${i}` }] }))
await server.connect(new StdioServerTransport())
