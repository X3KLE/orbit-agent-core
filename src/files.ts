import fs from 'node:fs'
import path from 'node:path'
import type { GuardedFiles } from './types.js'
import type { CheckpointStore } from './checkpoints.js'
import { FileVersions, type FileLocks } from './locks.js'

export interface GuardDeps {
  agentId: string
  locks: FileLocks
  versions: FileVersions
  checkpoints?: CheckpointStore
  checkpointId?: string
  requireReadBeforeOverwrite: boolean
  onChanged(abs: string): void
}

/**
 * The only way built-in tools touch files they change. Each write: takes the agent's lease (conflict
 * error if another agent holds it), queues on the file's mutex, checks for a stale read, snapshots the
 * original into the turn's checkpoint, writes, and records the new version as seen.
 */
export function guardedFiles(d: GuardDeps): GuardedFiles {
  const guarded = <T>(abs: string, job: () => Promise<T>) => {
    d.locks.acquire(abs, d.agentId)
    return d.locks.serialize(abs, job)
  }
  return {
    async read(abs) {
      const fh = await fs.promises.open(abs, 'r')
      try {
        const st = await fh.stat()
        const buf = await fh.readFile()
        d.versions.markStat(abs, st)
        return buf
      } finally {
        await fh.close()
      }
    },
    async readText(abs) {
      return (await this.read(abs)).toString('utf8')
    },
    markSeen: (abs) => d.versions.mark(abs),
    write: (abs, data) =>
      guarded(abs, async () => {
        await d.versions.check(abs, d.requireReadBeforeOverwrite)
        await d.checkpoints?.snapshot(d.checkpointId, abs)
        await fs.promises.mkdir(path.dirname(abs), { recursive: true })
        await fs.promises.writeFile(abs, data)
        await d.versions.mark(abs)
        d.onChanged(abs)
      }),
    update: (abs, edit) =>
      guarded(abs, async () => {
        const current = await fs.promises.readFile(abs, 'utf8')
        const next = edit(current)
        if (next === current) return
        await d.checkpoints?.snapshot(d.checkpointId, abs)
        await fs.promises.writeFile(abs, next)
        await d.versions.mark(abs)
        d.onChanged(abs)
      }),
    remove: (abs) =>
      guarded(abs, async () => {
        const st = await fs.promises.stat(abs)
        if (st.isDirectory()) throw new Error(`${abs} is a folder; only files can be deleted.`)
        await d.checkpoints?.snapshot(d.checkpointId, abs)
        await fs.promises.unlink(abs)
        d.versions.forget(abs)
        d.onChanged(abs)
      })
  }
}
