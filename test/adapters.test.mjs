import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { anthropic, openaiCompatible } from '../dist/index.js'

async function drain(adapter, req) {
  const out = []
  for await (const ev of adapter.stream({ system: 'sys', messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }], tools: [{ name: 'add', description: 'd', parameters: { type: 'object', properties: {} } }], signal: new AbortController().signal, ...req })) out.push(ev)
  return out
}

test('openaiCompatible: streams text, think tags, tool calls and usage; retries 429', async (t) => {
  let hits = 0
  let body
  const server = http.createServer(async (req, res) => {
    hits++
    if (hits === 1) {
      res.writeHead(429, { 'retry-after': '0.01' })
      return res.end('{}')
    }
    let raw = ''
    for await (const c of req) raw += c
    body = JSON.parse(raw)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`)
    send({ choices: [{ delta: { content: '<thi' } }] })
    send({ choices: [{ delta: { content: 'nk>pondering</think>Hello' } }] })
    send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'add', arguments: '{"a":' } }] } }] })
    send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }] })
    send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 60 } } })
    res.end('data: [DONE]\n\n')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const a = openaiCompatible({ baseURL: `http://127.0.0.1:${server.address().port}/v1`, model: 'm', apiKey: 'k' })
  const evs = await drain(a, { maxTokens: 50 })
  assert.equal(hits, 2)
  assert.equal(body.max_tokens, 50)
  assert.equal(body.messages[0].role, 'system')
  assert.equal(evs.filter((e) => e.type === 'thinking').map((e) => e.text).join(''), 'pondering')
  assert.equal(evs.filter((e) => e.type === 'text').map((e) => e.text).join(''), 'Hello')
  assert.deepEqual(evs.find((e) => e.type === 'tool_call'), { type: 'tool_call', id: 'call_1', name: 'add', args: { a: 1 } })
  assert.deepEqual(evs.find((e) => e.type === 'usage'), { type: 'usage', input: 40, output: 7, cacheRead: 60, cost: undefined })
  assert.equal(evs.at(-1).type, 'done')
})

test('anthropic: request shape (adaptive thinking, effort, caching, eager input) and event mapping', async () => {
  let params
  let viaBeta = false
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 12, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hi' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu1', name: 'add' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"a": 1' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }
  ]
  const stream = async function* () {
    yield* events
  }
  const client = {
    messages: { create: async (p) => ((params = p), stream()) },
    beta: { messages: { create: async (p) => ((viaBeta = true), (params = p), stream()) } }
  }
  const a = anthropic({ model: 'claude-opus-5-5', client })
  const evs = await drain(a, { reasoning: 'high' })
  assert.equal(viaBeta, true, 'refusal fallbacks on by default for the Claude API')
  assert.equal(params.fallbacks, 'default')
  assert.deepEqual(params.thinking, { type: 'adaptive', display: 'summarized' })
  assert.deepEqual(params.output_config, { effort: 'high' })
  assert.equal(params.temperature, undefined)
  assert.equal(params.tools[0].eager_input_streaming, true)
  assert.deepEqual(params.tools[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(params.system[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(params.messages[0].content.at(-1).cache_control, { type: 'ephemeral' })
  assert.deepEqual(evs.find((e) => e.type === 'thinking_done'), { type: 'thinking_done', signature: 'sig' })
  assert.deepEqual(evs.find((e) => e.type === 'tool_call').args, { __invalid_json: '{"a": 1' }, 'truncated JSON is reported, not guessed')
  assert.deepEqual(evs.find((e) => e.type === 'usage'), { type: 'usage', input: 12, output: 9, cacheRead: 100, cacheWrite: 5 })
  assert.deepEqual(evs.at(-1), { type: 'done', stopReason: 'tool_use' })

  // "off" lowers effort instead of disabling thinking; a custom baseURL turns off beta-only features.
  const b = anthropic({ model: 'claude-opus-5-5', client, baseURL: 'https://proxy.example' })
  viaBeta = false
  await drain(b, { reasoning: 'off' })
  assert.equal(viaBeta, false)
  assert.equal(params.thinking, undefined)
  assert.deepEqual(params.output_config, { effort: 'low' })
  assert.equal(params.tools[0].eager_input_streaming, undefined)
})

test('anthropic: thinking blocks go back only with their signature', async () => {
  let params
  const client = { messages: { create: async (p) => ((params = p), (async function* () {})()) } }
  const a = anthropic({ model: 'claude-opus-5-5', client, fallbacks: false })
  await drain(a, {
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'q' }] },
      { role: 'assistant', parts: [{ type: 'thinking', text: 'signed', signature: 's1' }, { type: 'thinking', text: 'unsigned' }, { type: 'tool_call', id: 't', name: 'add', args: {} }] },
      { role: 'user', parts: [{ type: 'tool_result', id: 't', name: 'add', content: '2' }] }
    ]
  })
  const blocks = params.messages[1].content
  assert.deepEqual(blocks.map((b) => b.type), ['thinking', 'tool_use'])
})
