import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { AgentRuntime } from '../dist/index.js'
import { tempDir, scripted, call, text, done, usage, stepOf, firstUserText, collect } from './helpers.mjs'

const resultsOf = (req) => req.messages.at(-1).parts.filter((p) => p.type === 'tool_result')

test('a turn edits files, reports a checkpoint, and undoLast puts everything back', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  fs.writeFileSync(path.join(dir, 'app.js'), 'const x = 1\n')
  const model = scripted((req) => {
    switch (stepOf(req)) {
      case 0:
        return [text('Reading.'), call('read_file', { path: 'app.js' }), usage(), done('tool_use')]
      case 1:
        return [call('edit_file', { path: 'app.js', old_string: 'const x = 1', new_string: 'const x = 2' }), call('write_file', { path: 'lib/new.js', content: 'export {}\n' }), usage(), done('tool_use')]
      default:
        return [text('Done.'), usage(), done()]
    }
  })
  const rt = new AgentRuntime({ model, workspace: dir, policy: { mode: 'auto-edit' } })
  const { events, result } = await collect(rt.run('bump x'))
  assert.equal(result.stopReason, 'end', result.error)
  assert.equal(result.text, 'Done.')
  assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), 'const x = 2\n')
  assert.ok(fs.existsSync(path.join(dir, 'lib', 'new.js')))
  assert.equal(result.changedFiles.length, 2)
  assert.ok(result.checkpointId)
  assert.equal(result.messages.length, 5, 'assistant, results, assistant, results, final assistant')
  assert.deepEqual(result.usage, { input: 30, output: 15, cacheRead: 0, cacheWrite: 0, cost: undefined })
  assert.ok(events.some((e) => e.type === 'file_changed'))
  assert.equal(events.at(-1).type, 'turn_end')
  const r = await rt.undoLast()
  assert.equal(r.restored.length, 2)
  assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), 'const x = 1\n')
  assert.equal(fs.existsSync(path.join(dir, 'lib')), false)
})

test('ask mode: the approver sees a diff; deny is reported to the model; always grants', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  fs.writeFileSync(path.join(dir, 'a.txt'), 'old')
  const seen = []
  const model = scripted((req) => {
    const s = stepOf(req)
    if (s === 0) return [call('edit_file', { path: 'a.txt', old_string: 'old', new_string: 'new' }), done('tool_use')]
    if (s === 1) {
      seen.push(resultsOf(req)[0])
      return [call('write_file', { path: 'b.txt', content: 'b' }), done('tool_use')]
    }
    if (s === 2) return [call('write_file', { path: 'c.txt', content: 'c' }), done('tool_use')]
    return [text('ok'), done()]
  })
  const asks = []
  const answers = ['deny', 'always']
  const rt = new AgentRuntime({
    model,
    workspace: dir,
    approve: (req) => {
      asks.push(req)
      return answers.shift() ?? 'deny'
    }
  })
  const { result } = await collect(rt.run('go'))
  assert.equal(result.stopReason, 'end')
  assert.equal(asks.length, 2, 'c.txt rode on the "always" grant')
  assert.equal(asks[0].preview.before, 'old')
  assert.equal(asks[0].preview.after, 'new')
  assert.equal(seen[0].isError, true)
  assert.match(seen[0].content, /denied/)
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'old')
  assert.ok(fs.existsSync(path.join(dir, 'c.txt')))
})

test('without an approver, calls that need approval are refused', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  let got
  const model = scripted((req) => {
    if (stepOf(req) === 0) return [call('run_command', { command: 'echo hi' }), done('tool_use')]
    got = resultsOf(req)[0]
    return [text('ok'), done()]
  })
  const rt = new AgentRuntime({ model, workspace: dir })
  await rt.run('x').result
  assert.equal(got.isError, true)
  assert.match(got.content, /No approver/)
})

test('parallel workers cannot write the same file; leases release when a worker ends', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  const reports = {}
  const model = scripted(async (req) => {
    const prompt = firstUserText(req)
    if (prompt === 'lead') {
      if (stepOf(req) === 0)
        return [
          call('task', { description: 'w1', prompt: 'worker one', agent_type: 'worker' }),
          call('task', { description: 'w2', prompt: 'worker two', agent_type: 'worker' }),
          done('tool_use')
        ]
      for (const r of resultsOf(req)) reports[r.id] = r
      return [text('merged'), done()]
    }
    // Workers: both try shared.txt; worker one holds it a while.
    const s = stepOf(req)
    if (prompt === 'worker one') {
      if (s === 0) return [call('write_file', { path: 'shared.txt', content: 'one' }), done('tool_use')]
      if (s === 1) return [{ type: 'wait', ms: 150 }, call('write_file', { path: 'one.txt', content: '1' }), done('tool_use')]
      return [text('one finished'), done()]
    }
    if (s === 0) return [{ type: 'wait', ms: 60 }, call('write_file', { path: 'shared.txt', content: 'two' }), done('tool_use')]
    reports.twoSaw = resultsOf(req)[0]
    return [text('two finished'), done()]
  })
  const rt = new AgentRuntime({ model, workspace: dir, policy: { mode: 'full-auto' } })
  const { events, result } = await collect(rt.run('lead'))
  assert.equal(result.stopReason, 'end', result.error)
  assert.equal(fs.readFileSync(path.join(dir, 'shared.txt'), 'utf8'), 'one')
  assert.equal(reports.twoSaw.isError, true)
  assert.match(reports.twoSaw.content, /being edited by agent/)
  assert.equal(events.filter((e) => e.type === 'subagent_start').length, 2)
  assert.deepEqual(rt.locks.held(), [], 'every lease released')
  // Both workers' edits belong to the turn's checkpoint.
  await rt.undo(result.checkpointId)
  assert.equal(fs.existsSync(path.join(dir, 'shared.txt')), false)
  assert.equal(fs.existsSync(path.join(dir, 'one.txt')), false)
})

test('read-only calls in one step run concurrently', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  let active = 0
  let peak = 0
  const slowRead = {
    name: 'slow_read',
    kind: 'read',
    description: 'test',
    parameters: { type: 'object', properties: {} },
    async run() {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 50))
      active--
      return 'ok'
    }
  }
  const model = scripted((req) => (stepOf(req) === 0 ? [call('slow_read', {}), call('slow_read', {}), call('slow_read', {}), done('tool_use')] : [text('ok'), done()]))
  const rt = new AgentRuntime({ model, workspace: dir, extraTools: [slowRead] })
  const t0 = performance.now()
  await rt.run('x').result
  assert.equal(peak, 3)
  assert.ok(performance.now() - t0 < 140)
})

test('stale write: overwriting a file the agent never read is refused', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'precious')
  let got
  const model = scripted((req) => {
    if (stepOf(req) === 0) return [call('write_file', { path: 'keep.txt', content: 'oops' }), done('tool_use')]
    got = resultsOf(req)[0]
    return [text('ok'), done()]
  })
  const rt = new AgentRuntime({ model, workspace: dir, policy: { mode: 'full-auto' } })
  await rt.run('x').result
  assert.equal(got.isError, true)
  assert.match(got.content, /have not read it/)
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'precious')
})

test('bad arguments: invalid JSON, schema errors and truncated replies never run a tool', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  const got = []
  const model = scripted((req) => {
    const s = stepOf(req)
    if (s > 0) got.push(...resultsOf(req))
    if (s === 0) return [call('write_file', { __invalid_json: '{"path": "a.txt", "content": "unterm' }), call('read_file', { offset: 3 }), done('tool_use')]
    if (s === 1) return [call('write_file', { path: 'cut.txt', content: 'partial' }), done('max_tokens')]
    return [text('ok'), done()]
  })
  const rt = new AgentRuntime({ model, workspace: dir, policy: { mode: 'full-auto' } })
  const r = await rt.run('x').result
  assert.equal(r.stopReason, 'end')
  assert.match(got[0].content, /INVALID_JSON/)
  assert.match(got[1].content, /Missing required argument "path"/)
  assert.match(got[2].content, /output token limit/)
  assert.equal(fs.existsSync(path.join(dir, 'cut.txt')), false)
})

test('a dropped connection is retried; provider errors are not', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  let calls = 0
  const model = scripted(() => {
    calls++
    if (calls === 1) return [text('partial'), { type: 'throw', error: Object.assign(new TypeError('terminated'), { cause: { code: 'ECONNRESET' } }) }]
    return [text('whole reply'), done()]
  })
  const rt = new AgentRuntime({ model, workspace: dir })
  const { events, result } = await collect(rt.run('x'))
  assert.equal(result.text, 'whole reply')
  assert.equal(events.filter((e) => e.type === 'step_retry').length, 1)

  const { ModelError } = await import('../dist/index.js')
  const failing = scripted(() => [{ type: 'throw', error: new ModelError('bad key', 401) }])
  const r2 = await new AgentRuntime({ model: failing, workspace: dir }).run('x').result
  assert.equal(r2.stopReason, 'error')
  assert.equal(r2.error, 'bad key')
  assert.equal(failing.requests.length, 1)
})

test('stop kills a running command and ends the turn quickly', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  const model = scripted((req) => (stepOf(req) === 0 ? [call('run_command', { command: 'node -e "setTimeout(()=>{}, 60000)"' }), done('tool_use')] : [text('ok'), done()]))
  const rt = new AgentRuntime({ model, workspace: dir, policy: { mode: 'full-auto' }, tools: { shell: process.platform === 'win32' ? 'cmd' : 'sh' } })
  const turn = rt.run('x')
  let stoppedAt = 0
  for await (const ev of turn)
    if (ev.type === 'tool_call')
      setTimeout(() => {
        stoppedAt = performance.now()
        turn.stop()
      }, 300)
  const r = await turn.result
  assert.equal(r.stopReason, 'aborted')
  assert.ok(performance.now() - stoppedAt < 2000)
  assert.equal(model.requests.length, 1, 'no further model request after the stop')
})

test('hooks: a function hook can block a tool and add context', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  let got
  const model = scripted((req) => {
    if (stepOf(req) === 0) return [call('write_file', { path: 'x.lock', content: '' }), call('list_dir', {}), done('tool_use')]
    got = resultsOf(req)
    return [text('ok'), done()]
  })
  const rt = new AgentRuntime({
    model,
    workspace: dir,
    policy: { mode: 'full-auto' },
    hooks: [
      { event: 'preToolUse', match: 'write_file', run: (p) => (p.args.path.endsWith('.lock') ? { block: 'Lock files are generated; do not edit them.' } : undefined) },
      { event: 'postToolUse', match: 'list_dir', run: () => ({ context: 'note from hook' }) },
      { event: 'turnStart', run: () => ({ context: 'branch: main' }) }
    ]
  })
  await rt.run('x').result
  assert.match(got[0].content, /Lock files are generated/)
  assert.match(got[1].content, /note from hook/)
  assert.match(model.requests[0].system, /branch: main/)
})

test('plan mode: no write tools offered, nothing recorded', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  const model = scripted(() => [text('plan'), done()])
  const rt = new AgentRuntime({ model, workspace: dir, policy: { mode: 'plan' } })
  const r = await rt.run('x').result
  const names = model.requests[0].tools.map((t) => t.name)
  assert.ok(!names.includes('write_file') && !names.includes('run_command'))
  assert.equal(r.checkpointId, undefined)
})

test('cost cap stops the turn', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  const model = scripted(() => [call('list_dir', {}), { type: 'usage', input: 1_000_000, output: 0 }, done('tool_use')], { pricing: { input: 3, output: 15 } })
  const rt = new AgentRuntime({ model, workspace: dir, maxCostUsd: 5 })
  const r = await rt.run('x').result
  assert.equal(r.stopReason, 'budget')
  assert.equal(model.requests.length, 2)
  assert.equal(r.usage.cost, 6)
})

test('history is clipped to the context budget, and the same objects come back while it fits', async (t) => {
  const { fitHistory, estimateTokens } = await import('../dist/index.js')
  const big = 'x'.repeat(50_000)
  const h = []
  for (let i = 0; i < 6; i++) {
    h.push({ role: 'user', parts: [{ type: 'text', text: `q${i}` }] })
    h.push({ role: 'assistant', parts: [{ type: 'tool_call', id: `t${i}`, name: 'read_file', args: { path: 'a' } }] })
    h.push({ role: 'user', parts: [{ type: 'tool_result', id: `t${i}`, name: 'read_file', content: big }] })
  }
  assert.equal(fitHistory(h, 1e9), h)
  const fitted = fitHistory(h, 20_000)
  assert.ok(estimateTokens(fitted) <= 20_000, String(estimateTokens(fitted)))
  assert.equal(fitted.at(-1).parts[0].content, big, 'newest result kept whole')
  assert.equal(fitHistory(fitted, 20_000), fitted, 'stable once it fits')
})

test('a workspace given through a symlink, junction or short name still confines correctly', async (t) => {
  const { dir, cleanup } = tempDir('rt-')
  t.after(cleanup)
  const real = path.join(dir, 'real')
  fs.mkdirSync(real)
  const link = path.join(dir, 'link')
  fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir')
  const model = scripted((req) => (stepOf(req) === 0 ? [call('write_file', { path: 'a.txt', content: 'hi\n' }), done('tool_use')] : [text('ok'), done()]))
  const rt = new AgentRuntime({ model, workspace: link, policy: { mode: 'auto-edit' } })
  const { result } = await collect(rt.run('write'))
  assert.equal(result.stopReason, 'end', result.error)
  assert.equal(fs.readFileSync(path.join(real, 'a.txt'), 'utf8'), 'hi\n')
  assert.deepEqual(result.changedFiles.length, 1)
})
