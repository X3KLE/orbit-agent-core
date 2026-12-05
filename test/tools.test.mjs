import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { applyEdit, builtinTools, FileLocks, FileVersions } from '../dist/index.js'
import { sliceLines } from '../dist/tools.js'
import { guardedFiles } from '../dist/files.js'
import { tempDir } from './helpers.mjs'

function ctxFor(ws) {
  return {
    workspace: ws,
    resolve: (p) => (!p ? ws : path.isAbsolute(p) ? p : path.resolve(ws, p)),
    signal: new AbortController().signal,
    agentId: 'main',
    emitOutput() {},
    files: guardedFiles({ agentId: 'main', locks: new FileLocks(), versions: new FileVersions(), requireReadBeforeOverwrite: true, onChanged() {} })
  }
}
const tool = (name) => builtinTools({ web: true }).find((t) => t.name === name)

test('sliceLines', () => {
  assert.deepEqual(sliceLines('a\nb\n', 1, 10), { lines: ['a', 'b'], more: 0 })
  assert.deepEqual(sliceLines('a\r\nb', 1, 10), { lines: ['a', 'b'], more: 0 })
  assert.deepEqual(sliceLines('a\nb\nc', 1, 1), { lines: ['a'], more: 2 })
  assert.deepEqual(sliceLines('a\nb\nc\n', 2, 1), { lines: ['b'], more: 1 })
  assert.deepEqual(sliceLines('a\nb\n', 3, 5), { lines: [], more: 0 })
  assert.deepEqual(sliceLines('', 1, 5), { lines: [], more: 0 })
})

test('applyEdit: exact, unique, CRLF-tolerant', () => {
  assert.equal(applyEdit('a b a', 'b', 'c', false).text, 'a c a')
  assert.throws(() => applyEdit('a b a', 'a', 'c', false), /more than one place/)
  assert.equal(applyEdit('a b a', 'a', 'c', true).text, 'c b c')
  assert.equal(applyEdit('x\r\ny\r\nz', 'x\ny', 'p\nq', false).text, 'p\r\nq\r\nz')
  assert.throws(() => applyEdit('abc', 'zzz', 'y', false), /not found/)
  assert.equal(applyEdit('cost: $1', '$1', '$&$2', false).text, 'cost: $&$2', 'no regex replacement patterns')
})

test('read_file numbers lines, pages, and refuses binaries', async (t) => {
  const { dir, cleanup } = tempDir('tools-')
  t.after(cleanup)
  fs.writeFileSync(path.join(dir, 'f.txt'), Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n'))
  fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.from([1, 0, 2]))
  const out = await tool('read_file').run({ path: 'f.txt', offset: 10, limit: 3 }, ctxFor(dir))
  assert.equal(out.split('\n')[0], '10\tline 10')
  assert.match(out, /988 more lines; continue with offset=13/)
  assert.match(await tool('read_file').run({ path: 'b.bin' }, ctxFor(dir)), /binary file/)
})

test('grep and glob respect .gitignore and node_modules', async (t) => {
  const { dir, cleanup } = tempDir('tools-')
  t.after(cleanup)
  fs.mkdirSync(path.join(dir, 'src'))
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'gen'))
  fs.writeFileSync(path.join(dir, '.gitignore'), 'gen/\n')
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const needle = 1\nconst other = 2\n')
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'i.js'), 'needle')
  fs.writeFileSync(path.join(dir, 'gen', 'g.ts'), 'needle')
  const g = await tool('grep').run({ pattern: 'NEEDLE' }, ctxFor(dir))
  assert.equal(g, 'src/a.ts:1: export const needle = 1')
  assert.equal(await tool('glob').run({ pattern: '**/*.ts' }, ctxFor(dir)), 'src/a.ts')
  const tree = await tool('list_dir').run({}, ctxFor(dir))
  assert.match(tree, /src\//)
  assert.doesNotMatch(tree, /node_modules|gen\//)
})

const shells = process.platform === 'win32' ? ['powershell', 'cmd', 'bash'] : ['bash', 'sh']
for (const shell of shells) {
  test(`run_command (${shell}): quoting, output, exit code, timeout`, async (t) => {
    const { dir, cleanup } = tempDir('tools-')
    t.after(cleanup)
    const run = builtinTools({ shell }).find((x) => x.name === 'run_command')
    const ok = await run.run({ command: 'node -e "console.log(\'a b\', 40 + 2)"' }, ctxFor(dir))
    assert.match(ok.content, /a b 42/)
    assert.match(ok.content, /\[exit code 0\]/)
    const bad = await run.run({ command: 'node -e "process.exit(3)"' }, ctxFor(dir))
    assert.equal(bad.isError, true)
    assert.match(bad.content, /\[exit code 3\]/)
    const slow = await run.run({ command: 'node -e "setTimeout(()=>{},30000)"', timeout_seconds: 1 }, ctxFor(dir))
    assert.match(slow.content, /timed out after 1s/)
  })
}

test('web_fetch refuses private addresses', async () => {
  await assert.rejects(tool('web_fetch').run({ url: 'http://127.0.0.1:9/' }, ctxFor(process.cwd())), /private|local/)
  await assert.rejects(tool('web_fetch').run({ url: 'http://169.254.169.254/latest/meta-data' }, ctxFor(process.cwd())), /private|local/)
  await assert.rejects(tool('web_fetch').run({ url: 'http://localhost/' }, ctxFor(process.cwd())), /private|local/)
})
