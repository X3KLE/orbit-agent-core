import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { AgentRuntime, McpHub } from '../dist/index.js'
import { scripted, call, text, done, stepOf, tempDir } from './helpers.mjs'

const server = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))

test('connects over stdio, exposes prefixed tools and calls them', async (t) => {
  const hub = new McpHub()
  t.after(() => hub.close())
  const [state] = await hub.sync([{ name: 'calc', command: process.execPath, args: [server] }])
  assert.equal(state.status, 'connected', state.error)
  const tools = hub.tools()
  assert.deepEqual(tools.map((x) => x.name).sort(), ['mcp__calc__add', 'mcp__calc__fail'])
  const add = tools.find((x) => x.name === 'mcp__calc__add')
  assert.ok(add.parameters.properties.title, 'a parameter named "title" survives schema slimming')
  assert.equal((await hub.call('mcp__calc__add', { a: 2, b: 3 })).content, '5')
  assert.equal((await hub.call('mcp__calc__fail', {})).isError, true)
  await assert.rejects(hub.call('mcp__calc__nope', {}), /not available/)
})

test('big tool sets switch to on-demand schemas', async (t) => {
  const hub = new McpHub({ lazyThreshold: 5 })
  t.after(() => hub.close())
  await hub.sync([{ name: 'big', command: process.execPath, args: [server, '10'] }])
  assert.equal(hub.toolCount(), 12)
  assert.deepEqual(hub.tools().map((x) => x.name), ['mcp_find_tools', 'mcp_call'])
  assert.match(hub.find('add numbers'), /mcp__big__add/)
  assert.match(hub.promptBlock(), /load on demand/)
})

test('agents call MCP tools through the runtime and policy', async (t) => {
  const { dir, cleanup } = tempDir('mcp-')
  const hub = new McpHub()
  t.after(async () => {
    await hub.close()
    cleanup()
  })
  await hub.sync([{ name: 'calc', command: process.execPath, args: [server] }])
  let result
  const model = scripted((req) => {
    if (stepOf(req) === 0) return [call('mcp__calc__add', { a: '20', b: 22 }), done('tool_use')]
    result = req.messages.at(-1).parts[0]
    return [text('ok'), done()]
  })
  const rt = new AgentRuntime({ model, workspace: dir, mcp: hub, policy: { rules: [{ tool: 'mcp__calc__*', action: 'allow' }] } })
  await rt.run('x').result
  assert.equal(result.content, '42', 'string "20" coerced to a number by the schema check')
  assert.match(model.requests[0].system, /mcp_servers/)
})

test('a server that fails to start reports an error and blocks nobody', async (t) => {
  const hub = new McpHub()
  t.after(() => hub.close())
  const states = await hub.sync([
    { name: 'broken', command: 'definitely-not-a-real-command-xyz' },
    { name: 'calc', command: process.execPath, args: [server] }
  ])
  assert.equal(states.find((s) => s.name === 'broken').status, 'error')
  assert.equal(states.find((s) => s.name === 'calc').status, 'connected')
})
