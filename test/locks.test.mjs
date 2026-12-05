import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { FileLocks, FileVersions, FileConflictError, StaleFileError } from '../dist/index.js'
import { tempDir } from './helpers.mjs'

test('leases: one owner per file until released', () => {
  const locks = new FileLocks()
  const f = path.resolve('some/file.ts')
  locks.acquire(f, 'a')
  locks.acquire(f, 'a')
  assert.throws(() => locks.acquire(f, 'b'), FileConflictError)
  if (process.platform === 'win32' || process.platform === 'darwin') assert.throws(() => locks.acquire(f.toUpperCase(), 'b'), FileConflictError, 'case folded')
  locks.releaseAll('a')
  locks.acquire(f, 'b')
  assert.equal(locks.holder(f), 'b')
})

test('serialize runs jobs on one file in order, other files in parallel', async () => {
  const locks = new FileLocks()
  const order = []
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const a = path.resolve('a'), b = path.resolve('b')
  await Promise.all([
    locks.serialize(a, async () => (await wait(30), order.push('a1'))),
    locks.serialize(a, async () => order.push('a2')),
    locks.serialize(b, async () => order.push('b1'))
  ])
  assert.deepEqual(order, ['b1', 'a1', 'a2'])
  // A failing job does not block the next one.
  await assert.rejects(locks.serialize(a, async () => { throw new Error('x') }))
  assert.equal(await locks.serialize(a, async () => 'ok'), 'ok')
})

test('versions catch writes based on a stale read', async (t) => {
  const { dir, cleanup } = tempDir('ver-')
  t.after(cleanup)
  const f = path.join(dir, 'x.txt')
  const v = new FileVersions()
  await v.check(f, true) // new file: fine
  fs.writeFileSync(f, 'one')
  await assert.rejects(v.check(f, true), StaleFileError, 'unread')
  await v.check(f, false)
  await v.mark(f)
  await v.check(f, true)
  await new Promise((r) => setTimeout(r, 20))
  fs.writeFileSync(f, 'two, from someone else')
  await assert.rejects(v.check(f, false), /changed since you last read it/)
})
