import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { CheckpointStore } from '../dist/index.js'
import { tempDir } from './helpers.mjs'

for (const mode of ['memory', 'disk']) {
  test(`${mode}: undo restores bytes, deletes new files and the folders they needed`, async (t) => {
    const { dir, cleanup } = tempDir('cp-')
    t.after(cleanup)
    const store = new CheckpointStore(mode === 'disk' ? { dir: path.join(dir, '.cp') } : {})
    const bin = path.join(dir, 'img.bin')
    const crlf = path.join(dir, 'a.txt')
    const binBytes = Buffer.from([0, 255, 1, 128, 13, 10, 0, 0xc3, 0x28])
    fs.writeFileSync(bin, binBytes)
    fs.writeFileSync(crlf, 'line1\r\nline2\r\n')
    store.begin('t1')
    await Promise.all([store.snapshot('t1', bin), store.snapshot('t1', bin), store.snapshot('t1', crlf)])
    fs.writeFileSync(bin, 'changed')
    fs.writeFileSync(crlf, 'changed')
    const created = path.join(dir, 'new', 'deep', 'file.txt')
    await store.snapshot('t1', created)
    fs.mkdirSync(path.dirname(created), { recursive: true })
    fs.writeFileSync(created, 'hi')
    await store.snapshot('t1', crlf) // second snapshot of a file is ignored
    const info = await store.end('t1')
    assert.equal(info.files.length, 3)
    const r = await store.restore('t1')
    assert.deepEqual(r.conflicts, [])
    assert.deepEqual(r.failed, [])
    assert.deepEqual(fs.readFileSync(bin), binBytes)
    assert.equal(fs.readFileSync(crlf, 'utf8'), 'line1\r\nline2\r\n')
    assert.equal(fs.existsSync(created), false)
    assert.equal(fs.existsSync(path.join(dir, 'new')), false, 'created folders removed')
    await assert.rejects(store.restore('t1'), /already undone/)
  })

  test(`${mode}: files changed after the turn are conflicts, not overwritten`, async (t) => {
    const { dir, cleanup } = tempDir('cp-')
    t.after(cleanup)
    const store = new CheckpointStore(mode === 'disk' ? { dir: path.join(dir, '.cp') } : {})
    const a = path.join(dir, 'a.txt')
    const b = path.join(dir, 'b.txt')
    fs.writeFileSync(a, 'A0')
    fs.writeFileSync(b, 'B0')
    store.begin('t1')
    await store.snapshot('t1', a)
    await store.snapshot('t1', b)
    fs.writeFileSync(a, 'A1')
    fs.writeFileSync(b, 'B1')
    await store.end('t1')
    await new Promise((r) => setTimeout(r, 20))
    fs.writeFileSync(b, 'B2 user edit, longer')
    const r = await store.restore('t1')
    assert.deepEqual(r.restored, [a])
    assert.deepEqual(r.conflicts, [b])
    assert.equal(fs.readFileSync(a, 'utf8'), 'A0')
    assert.equal(fs.readFileSync(b, 'utf8'), 'B2 user edit, longer')
    const forced = await store.restore('t1', { force: true })
    assert.ok(forced.restored.includes(b))
    assert.equal(fs.readFileSync(b, 'utf8'), 'B0')
  })
}

test('a turn that changed nothing leaves nothing behind', async (t) => {
  const { dir, cleanup } = tempDir('cp-')
  t.after(cleanup)
  const store = new CheckpointStore({ dir: path.join(dir, '.cp') })
  store.begin('empty')
  assert.equal(await store.end('empty'), null)
  assert.deepEqual(await store.list(), [])
})

test('disk checkpoints survive a new store (process restart) and prune', async (t) => {
  const { dir, cleanup } = tempDir('cp-')
  t.after(cleanup)
  const cpDir = path.join(dir, '.cp')
  const f = path.join(dir, 'f.txt')
  fs.writeFileSync(f, 'v0')
  const s1 = new CheckpointStore({ dir: cpDir, keep: 3 })
  for (let i = 1; i <= 5; i++) {
    s1.begin(`t${i}`)
    await s1.snapshot(`t${i}`, f)
    fs.writeFileSync(f, `v${i}`)
    await s1.end(`t${i}`)
  }
  await s1.prune()
  const s2 = new CheckpointStore({ dir: cpDir })
  const list = await s2.list()
  assert.deepEqual(
    list.map((c) => c.id),
    ['t5', 't4', 't3']
  )
  await s2.restore('t5')
  assert.equal(fs.readFileSync(f, 'utf8'), 'v4')
})

test('snapshots are O(1) per file: 2000 files in one turn', async (t) => {
  const { dir, cleanup } = tempDir('cp-')
  t.after(cleanup)
  const store = new CheckpointStore({ dir: path.join(dir, '.cp') })
  const files = []
  for (let i = 0; i < 2000; i++) {
    const f = path.join(dir, `f${i}.txt`)
    fs.writeFileSync(f, `content ${i}\n`.repeat(50))
    files.push(f)
  }
  store.begin('big')
  const t0 = performance.now()
  await Promise.all(files.map((f) => store.snapshot('big', f)))
  const ms = performance.now() - t0
  const info = await store.end('big')
  assert.equal(info.files.length, 2000)
  const journal = fs.readFileSync(path.join(dir, '.cp', 'big', 'journal.jsonl'), 'utf8').trim().split('\n')
  assert.equal(journal.length, 2000)
  assert.ok(ms < 15_000, `${ms.toFixed(0)} ms`)
})
