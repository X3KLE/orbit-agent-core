import fs from 'node:fs'
import path from 'node:path'
import { limiter, pathKey } from './util.js'

/**
 * Per-turn snapshots of every file an agent changes, so a whole turn can be undone in one call.
 *
 * - Only the first version of each file in a turn is kept (the state before the turn touched it).
 * - Disk mode copies originals with `copyFile` (no file is ever loaded into memory, copy-on-write
 *   where the file system supports it) and appends one journal line per file: O(1) per snapshot,
 *   crash-safe, never rewrites what was already saved.
 * - Bytes are kept exactly, so binary files, encodings and line endings survive an undo.
 * - Folders a turn created are removed again when they are empty after the undo.
 * - When a turn ends, each file's size and mtime are recorded. Undo skips files changed after that
 *   (by the user or a later turn) and reports them as conflicts instead of overwriting the newer work.
 * - Restores are atomic per file: written next to the target, then renamed over it.
 */

export interface CheckpointStoreOptions {
  /** Folder for snapshots. Omit to keep them in memory (lost when the process exits). */
  dir?: string
  /** Finished checkpoints to keep; older ones are pruned when a new one is saved. Default 50. */
  keep?: number
}

export interface CheckpointInfo {
  id: string
  label?: string
  createdAt: number
  endedAt?: number
  restoredAt?: number
  files: string[]
}

export interface RestoreResult {
  restored: string[]
  /** Changed since the turn ended; left alone unless `force` was set. */
  conflicts: string[]
  failed: { path: string; error: string }[]
}

interface Entry {
  path: string
  existed: boolean
  /** Disk mode: blob file name. */
  blob?: string
  /** Memory mode: the original bytes. */
  data?: Buffer
  mode?: number
  link?: boolean
  /** Folders that did not exist before this file was created, deepest first. */
  createdDirs?: string[]
}

interface Record_ {
  id: string
  label?: string
  createdAt: number
  endedAt?: number
  restoredAt?: number
  entries: Entry[]
  /** Fingerprint of each file when the turn ended (null = did not exist). Keyed by pathKey. */
  after?: Record<string, string | null>
}

interface Live extends Record_ {
  pending: Map<string, Promise<void>>
  journal: Promise<void>
  dirReady?: Promise<void>
  blobs: number
}

const fingerprint = (st: fs.Stats | undefined) => (st ? `${st.size}:${Math.round(st.mtimeMs * 1000)}` : null)

async function statOrUndefined(p: string, link = false): Promise<fs.Stats | undefined> {
  try {
    return await (link ? fs.promises.lstat(p) : fs.promises.stat(p))
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return undefined
    throw e
  }
}

const safeId = (id: string) => {
  const s = id.replace(/[^a-zA-Z0-9_.-]/g, '_')
  if (!s || s === '.' || s === '..') throw new Error(`Invalid checkpoint id: ${id}`)
  return s
}

export class CheckpointStore {
  private readonly live = new Map<string, Live>()
  private readonly memory = new Map<string, Record_>()
  private readonly keep: number
  readonly dir?: string

  constructor(options: CheckpointStoreOptions = {}) {
    this.dir = options.dir ? path.resolve(options.dir) : undefined
    this.keep = Math.max(1, options.keep ?? 50)
  }

  get persistent() {
    return !!this.dir
  }

  private folder(id: string) {
    return path.join(this.dir!, safeId(id))
  }

  /** Starts recording a checkpoint. Snapshots before this call (or after `end`) are ignored. */
  begin(id: string, label?: string) {
    safeId(id)
    if (this.live.has(id) || this.memory.has(id)) throw new Error(`Checkpoint ${id} already exists.`)
    this.live.set(id, { id, label, createdAt: Date.now(), entries: [], pending: new Map(), journal: Promise.resolve(), blobs: 0 })
  }

  isRecording(id: string | undefined): boolean {
    return !!id && this.live.has(id)
  }

  /**
   * Saves the current state of `abs` once per checkpoint; call it before changing the file. Concurrent
   * calls for the same file share one capture.
   */
  snapshot(id: string | undefined, abs: string): Promise<void> {
    const cp = id ? this.live.get(id) : undefined
    if (!cp) return Promise.resolve()
    const key = pathKey(abs)
    let job = cp.pending.get(key)
    if (!job) {
      job = this.capture(cp, path.resolve(abs))
      cp.pending.set(key, job)
      // A failed capture may be retried by the next write.
      job.catch(() => cp.pending.get(key) === job && cp.pending.delete(key))
    }
    return job
  }

  private async capture(cp: Live, abs: string) {
    const lst = await statOrUndefined(abs, true)
    const link = !!lst?.isSymbolicLink()
    const st = link ? await statOrUndefined(abs) : lst
    if (st && !st.isFile()) throw new Error(`${abs} is not a regular file.`)
    const entry: Entry = { path: abs, existed: !!st }
    if (st) {
      entry.mode = st.mode & 0o7777
      if (link) entry.link = true
      if (this.dir) {
        await this.ensureDir(cp)
        entry.blob = String(cp.blobs++)
        await fs.promises.copyFile(abs, path.join(this.folder(cp.id), 'blobs', entry.blob))
      } else entry.data = await fs.promises.readFile(abs)
    } else entry.createdDirs = await missingAncestors(abs)
    cp.entries.push(entry)
    if (this.dir) {
      await this.ensureDir(cp)
      const line = JSON.stringify({ p: entry.path, e: entry.existed, b: entry.blob, m: entry.mode, l: entry.link || undefined, d: entry.createdDirs }) + '\n'
      const file = path.join(this.folder(cp.id), 'journal.jsonl')
      cp.journal = cp.journal.then(() => fs.promises.appendFile(file, line))
      await cp.journal
    }
  }

  private ensureDir(cp: Live) {
    if (!cp.dirReady) {
      const dir = this.folder(cp.id)
      cp.dirReady = fs.promises.mkdir(path.join(dir, 'blobs'), { recursive: true }).then(() =>
        fs.promises.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ id: cp.id, label: cp.label, createdAt: cp.createdAt }))
      )
    }
    return cp.dirReady
  }

  /**
   * Stops recording. Returns the checkpoint, or null when the turn changed nothing (in which case
   * nothing is kept).
   */
  async end(id: string): Promise<CheckpointInfo | null> {
    const cp = this.live.get(id)
    if (!cp) return null
    await Promise.allSettled(cp.pending.values())
    await cp.journal.catch(() => {})
    this.live.delete(id)
    if (!cp.entries.length) {
      if (cp.dirReady) await fs.promises.rm(this.folder(id), { recursive: true, force: true }).catch(() => {})
      return null
    }
    const after: Record<string, string | null> = {}
    await Promise.all(cp.entries.map(async (e) => (after[pathKey(e.path)] = fingerprint(await statOrUndefined(e.path).catch(() => undefined)))))
    const rec: Record_ = { id, label: cp.label, createdAt: cp.createdAt, endedAt: Date.now(), entries: cp.entries, after }
    if (this.dir) {
      await this.writeMeta(rec)
      await this.autoPrune()
    } else {
      this.memory.set(id, rec)
      while (this.memory.size > this.keep) this.memory.delete(this.memory.keys().next().value!)
    }
    return info(rec)
  }

  private writeMeta(rec: Record_) {
    const meta = { id: rec.id, label: rec.label, createdAt: rec.createdAt, endedAt: rec.endedAt, restoredAt: rec.restoredAt, after: rec.after }
    const file = path.join(this.folder(rec.id), 'meta.json')
    const tmp = `${file}.${process.pid}.tmp`
    return fs.promises.writeFile(tmp, JSON.stringify(meta)).then(() => fs.promises.rename(tmp, file))
  }

  private async load(id: string): Promise<Record_ | undefined> {
    if (!this.dir) return this.memory.get(id)
    const dir = this.folder(id)
    let meta: any
    try {
      meta = JSON.parse(await fs.promises.readFile(path.join(dir, 'meta.json'), 'utf8'))
    } catch {
      return undefined
    }
    let journal = ''
    try {
      journal = await fs.promises.readFile(path.join(dir, 'journal.jsonl'), 'utf8')
    } catch {}
    const entries: Entry[] = []
    for (const line of journal.split('\n')) {
      if (!line) continue
      try {
        const j = JSON.parse(line)
        entries.push({ path: j.p, existed: !!j.e, blob: j.b, mode: j.m, link: !!j.l, createdDirs: j.d })
      } catch {
        // A torn last line from a crash: everything before it is intact.
      }
    }
    return { id: meta.id ?? id, label: meta.label, createdAt: meta.createdAt, endedAt: meta.endedAt, restoredAt: meta.restoredAt, after: meta.after, entries }
  }

  async get(id: string): Promise<CheckpointInfo | undefined> {
    const cp = this.live.get(id)
    if (cp) return info(cp)
    const rec = await this.load(id)
    return rec && info(rec)
  }

  /** Finished checkpoints, newest first. */
  async list(): Promise<CheckpointInfo[]> {
    if (!this.dir) return [...this.memory.values()].map(info).reverse()
    let names: string[] = []
    try {
      names = await fs.promises.readdir(this.dir)
    } catch {
      return []
    }
    const recs = await Promise.all(names.map((n) => this.load(n)))
    return recs
      .filter((r): r is Record_ => !!r && !!r.endedAt)
      .map(info)
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  async delete(id: string) {
    this.memory.delete(id)
    if (this.dir) await fs.promises.rm(this.folder(id), { recursive: true, force: true })
  }

  /** Keeps the newest `keep` finished checkpoints. */
  async prune(keep = this.keep) {
    if (!this.dir) {
      while (this.memory.size > keep) this.memory.delete(this.memory.keys().next().value!)
      return
    }
    const all = await this.list()
    await Promise.all(all.slice(keep).map((c) => this.delete(c.id)))
  }

  private async autoPrune() {
    try {
      const n = (await fs.promises.readdir(this.dir!)).length
      if (n > this.keep + 5) await this.prune(this.keep)
    } catch {}
  }

  /**
   * Puts every file the checkpoint touched back the way it was before the turn. Files changed after
   * the turn ended are reported as conflicts and left alone, unless `force` is set.
   */
  async restore(id: string, opts: { force?: boolean } = {}): Promise<RestoreResult> {
    if (this.live.has(id)) throw new Error(`Checkpoint ${id} is still recording: stop the turn first.`)
    const rec = await this.load(id)
    if (!rec) throw new Error(`Checkpoint ${id} not found (it may have been pruned).`)
    if (rec.restoredAt && !opts.force) throw new Error(`Checkpoint ${id} was already undone.`)
    const result: RestoreResult = { restored: [], conflicts: [], failed: [] }
    const run = limiter(8)
    const dirs: string[] = []
    await Promise.all(
      rec.entries.map((e) =>
        run(async () => {
          try {
            const now = await statOrUndefined(e.path)
            const expected = rec.after?.[pathKey(e.path)]
            if (!opts.force && expected !== undefined && fingerprint(now) !== expected) {
              result.conflicts.push(e.path)
              return
            }
            if (e.existed) await this.writeBack(rec, e)
            else if (now) {
              if (now.isDirectory()) throw new Error('a folder now exists at this path')
              await fs.promises.unlink(e.path)
            }
            if (e.createdDirs) dirs.push(...e.createdDirs)
            result.restored.push(e.path)
          } catch (err: any) {
            result.failed.push({ path: e.path, error: String(err?.message || err) })
          }
        })
      )
    )
    // Deepest first, so a nested set of new folders unwinds completely. rmdir only removes empty ones.
    for (const d of [...new Set(dirs)].sort((a, b) => b.length - a.length)) await fs.promises.rmdir(d).catch(() => {})
    rec.restoredAt = Date.now()
    if (this.dir) await this.writeMeta(rec).catch(() => {})
    return result
  }

  private async writeBack(rec: Record_, e: Entry) {
    await fs.promises.mkdir(path.dirname(e.path), { recursive: true })
    const blob = e.blob !== undefined ? path.join(this.folder(rec.id), 'blobs', e.blob) : undefined
    if (blob === undefined && !e.data) throw new Error('snapshot data missing')
    if (e.link) {
      // Write through the link so it keeps pointing where it did.
      if (blob) await fs.promises.copyFile(blob, e.path)
      else await fs.promises.writeFile(e.path, e.data!)
      return
    }
    const tmp = `${e.path}.restore-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    try {
      if (blob) await fs.promises.copyFile(blob, tmp)
      else await fs.promises.writeFile(tmp, e.data!)
      if (e.mode !== undefined && process.platform !== 'win32') await fs.promises.chmod(tmp, e.mode)
      await fs.promises.rename(tmp, e.path)
    } catch (err) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {})
      // Windows refuses to rename over a file another program holds open; write in place instead.
      if (blob) await fs.promises.copyFile(blob, e.path)
      else await fs.promises.writeFile(e.path, e.data!)
      void err
    }
  }
}

function info(r: Record_): CheckpointInfo {
  return { id: r.id, label: r.label, createdAt: r.createdAt, endedAt: r.endedAt, restoredAt: r.restoredAt, files: r.entries.map((e) => e.path) }
}

/** Folders between `abs` and its nearest existing ancestor, deepest first. */
async function missingAncestors(abs: string): Promise<string[] | undefined> {
  const out: string[] = []
  let dir = path.dirname(abs)
  for (;;) {
    const st = await statOrUndefined(dir).catch(() => undefined)
    if (st) break
    out.push(dir)
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  return out.length ? out : undefined
}
