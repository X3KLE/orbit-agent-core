import fs from 'node:fs'
import path from 'node:path'
import { pathKey } from './util.js'

/** Another agent holds the file. The message is written for the model, which reads it as the tool result. */
export class FileConflictError extends Error {
  override name = 'FileConflictError'
  constructor(
    readonly path: string,
    readonly holder: string
  ) {
    super(`${path} is being edited by agent "${holder}" right now. Leave this file to it, or wait for it to finish and read the file again before changing it.`)
  }
}

/** The file changed since this agent last read it. */
export class StaleFileError extends Error {
  override name = 'StaleFileError'
  constructor(
    readonly path: string,
    reason: 'changed' | 'unread'
  ) {
    super(
      reason === 'changed'
        ? `${path} changed since you last read it (another agent or the user edited it). Read it again before writing it, so their changes are not lost.`
        : `${path} already exists and you have not read it. Read it first (or use edit_file), so existing content is not overwritten by accident.`
    )
  }
}

/**
 * Coordinates file writes between agents running at the same time.
 *
 * Two mechanisms:
 * 1. Leases: the first agent to write a file owns it until that agent finishes (sub-agents) or its
 *    step ends (the lead). Another agent trying to write it gets a FileConflictError straight away,
 *    instead of the two silently overwriting each other.
 * 2. A per-file mutex, so writes to one file never interleave even within one agent.
 *
 * Leases are in-process. Keys fold case on Windows and macOS.
 */
export class FileLocks {
  private readonly leases = new Map<string, { owner: string; path: string }>()
  private readonly byOwner = new Map<string, Set<string>>()
  private readonly chains = new Map<string, Promise<unknown>>()

  /** Takes (or re-takes) the lease on `abs` for `owner`; throws FileConflictError if someone else has it. */
  acquire(abs: string, owner: string) {
    const key = pathKey(abs)
    const cur = this.leases.get(key)
    if (cur && cur.owner !== owner) throw new FileConflictError(abs, cur.owner)
    if (cur) return
    this.leases.set(key, { owner, path: abs })
    let set = this.byOwner.get(owner)
    if (!set) this.byOwner.set(owner, (set = new Set()))
    set.add(key)
  }

  holder(abs: string): string | undefined {
    return this.leases.get(pathKey(abs))?.owner
  }

  /** Releases every lease `owner` holds. */
  releaseAll(owner: string) {
    const set = this.byOwner.get(owner)
    if (!set) return
    for (const key of set) if (this.leases.get(key)?.owner === owner) this.leases.delete(key)
    this.byOwner.delete(owner)
  }

  /** Files currently leased, for diagnostics. */
  held(): { path: string; owner: string }[] {
    return [...this.leases.values()].map((l) => ({ ...l }))
  }

  /** Runs `job` once every earlier job on the same file has settled. */
  serialize<T>(abs: string, job: () => Promise<T>): Promise<T> {
    const key = pathKey(abs)
    const prev = this.chains.get(key) ?? Promise.resolve()
    const next = prev.then(job, job)
    const tail = next.catch(() => {})
    this.chains.set(key, tail)
    tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key)
    })
    return next
  }
}

/**
 * What one agent has seen of each file (size + mtime), to catch writes based on stale reads. Cheap:
 * one stat per check, no hashing.
 */
export class FileVersions {
  private readonly seen = new Map<string, string>()

  static async stamp(abs: string): Promise<string | null> {
    try {
      return stampOf(await fs.promises.stat(abs))
    } catch {
      return null
    }
  }

  /** Records a version from a stat the caller already has (e.g. fstat of the handle it read through). */
  markStat(abs: string, st: fs.Stats) {
    this.seen.set(pathKey(abs), stampOf(st))
  }

  async mark(abs: string) {
    const s = await FileVersions.stamp(abs)
    if (s) this.seen.set(pathKey(abs), s)
    else this.seen.delete(pathKey(abs))
  }

  forget(abs: string) {
    this.seen.delete(pathKey(abs))
  }

  /**
   * Throws StaleFileError when the file exists and differs from what this agent last saw.
   * With `requireSeen`, an existing file the agent never read is refused too.
   */
  async check(abs: string, requireSeen: boolean) {
    const now = await FileVersions.stamp(abs)
    if (now === null) return
    const before = this.seen.get(pathKey(abs))
    if (before === undefined) {
      if (requireSeen) throw new StaleFileError(display(abs), 'unread')
      return
    }
    if (before !== now) throw new StaleFileError(display(abs), 'changed')
  }
}

const display = (abs: string) => abs.split(path.sep).join('/')
const stampOf = (st: fs.Stats) => `${st.size}:${Math.round(st.mtimeMs * 1000)}`
