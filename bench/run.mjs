// Micro-benchmarks for the runtime's hot paths. Run with `npm run bench`.
// Numbers are wall-clock on this machine; compare runs, not machines.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AgentRuntime, CheckpointStore, PermissionPolicy, estimateTokens, fitHistory } from '../dist/index.js'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bench-')))
const rows = []
const time = async (name, n, fn, unit = 'op') => {
  await fn(Math.min(n, 3)) // warm up
  const t = performance.now()
  await fn(n)
  const ms = performance.now() - t
  rows.push({ benchmark: name, each: (ms / n < 1 ? `${((ms / n) * 1000).toFixed(1)} µs` : `${(ms / n).toFixed(2)} ms`) + ` / ${unit}`, total: `${ms.toFixed(0)} ms (n=${n})` })
}

try {
  // ---- Policy
  const policy = new PermissionPolicy({ allowCommands: ['npm test', 'npm run *', 'git status', 'git diff'], denyCommands: ['git push'], protectedPaths: ['.env', 'secrets/*'], rules: [{ tool: 'mcp__github__*', action: 'allow' }, { tool: 'run_command', args: { command: 'rm *' }, action: 'ask' }] }, tmp)
  const exec = { name: 'run_command', kind: 'exec', args: { command: 'npm run build && npm test -- --coverage && git status' }, paths: [tmp] }
  const write = { name: 'edit_file', kind: 'write', args: { path: 'src/a.ts' }, paths: [path.join(tmp, 'src', 'a.ts')] }
  await time('policy: compound command decision', 100_000, (n) => { for (let i = 0; i < n; i++) policy.check(exec) })
  await time('policy: file write decision', 100_000, (n) => { for (let i = 0; i < n; i++) policy.check(write) })

  // ---- Checkpoints: new journal vs. the old "rewrite one JSON with every file's content" approach
  const files = []
  for (let i = 0; i < 300; i++) {
    const f = path.join(tmp, `file${i}.ts`)
    fs.writeFileSync(f, `export const v${i} = ${i}\n`.repeat(400)) // ~10 KB each
    files.push(f)
  }
  const store = new CheckpointStore({ dir: path.join(tmp, '.cp') })
  let k = 0
  await time('checkpoint: snapshot 300 × 10 KB files (journal + copyFile)', 1, async () => {
    const id = `b${k++}`
    store.begin(id)
    for (const f of files) await store.snapshot(id, f)
    await store.end(id)
  }, 'turn')
  await time('checkpoint (old approach): JSON rewrite per snapshot', 1, async () => {
    const cp = { files: {} }
    const out = path.join(tmp, 'old.json')
    for (const f of files) {
      cp.files[f] = fs.readFileSync(f, 'utf8')
      fs.writeFileSync(out, JSON.stringify(cp))
    }
  }, 'turn')
  await time('checkpoint: undo 300 files', 1, async () => {
    for (const f of files) fs.appendFileSync(f, '// changed\n')
    const id = `u${k++}`
    store.begin(id)
    for (const f of files) await store.snapshot(id, f)
    await store.end(id)
    await store.restore(id, { force: true })
  }, 'turn')

  // ---- Context budgeting
  const history = []
  for (let i = 0; i < 400; i++) {
    history.push({ role: 'assistant', parts: [{ type: 'tool_call', id: `t${i}`, name: 'read_file', args: { path: `f${i}` } }] })
    history.push({ role: 'user', parts: [{ type: 'tool_result', id: `t${i}`, name: 'read_file', content: 'x'.repeat(4000) }] })
  }
  history.unshift({ role: 'user', parts: [{ type: 'text', text: 'go' }] })
  estimateTokens(history)
  await time('history: estimate 800 messages (cached)', 10_000, (n) => { for (let i = 0; i < n; i++) estimateTokens(history) })
  await time('history: fit 800 messages to budget', 100, (n) => { for (let i = 0; i < n; i++) fitHistory(history, 50_000) })

  // ---- Agent loop overhead: zero-latency model, 200 steps of read_file
  fs.writeFileSync(path.join(tmp, 'r.txt'), 'hello\n'.repeat(200))
  let step = 0
  const model = {
    id: 'bench',
    async *stream(req) {
      if (req.messages.filter((m) => m.role === 'assistant').length >= 200) {
        yield { type: 'text', text: 'done' }
        yield { type: 'done', stopReason: 'end_turn' }
        return
      }
      yield { type: 'tool_call', id: `c${step++}`, name: 'read_file', args: { path: 'r.txt', limit: 50 } }
      yield { type: 'usage', input: 100, output: 10 }
      yield { type: 'done', stopReason: 'tool_use' }
    }
  }
  const rt = new AgentRuntime({ model, workspace: tmp, maxSteps: 500, checkpoints: false })
  await time('loop: agent step (model + read_file + events)', 1, async () => {
    const turn = rt.run('go')
    let n = 0
    for await (const _ of turn) n++
    const r = await turn.result
    if (r.stopReason !== 'end') throw new Error(r.error || r.stopReason)
  }, '200-step turn')

  console.table(rows)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
