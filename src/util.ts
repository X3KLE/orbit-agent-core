import fs from 'node:fs'
import path from 'node:path'

/**
 * The folder's canonical location: symlinks and junctions resolved, Windows 8.3 short names expanded
 * (C:UsersRUNNER~1 → C:Usersunneradmin), macOS /var → /private/var. Tool paths are resolved the
 * same way, so confinement compares like with like. For a path that does not exist yet, its deepest existing folder is resolved.
 */
export function realDir(p: string): string {
  const abs = path.resolve(p)
  const rest: string[] = []
  for (let probe = abs; ; ) {
    try {
      const real = fs.realpathSync.native(probe)
      return rest.length ? path.join(real, ...rest.reverse()) : real
    } catch {
      // Not there (yet): resolve the deepest folder that exists and keep the rest as written.
      const up = path.dirname(probe)
      if (up === probe) return abs
      rest.push(path.basename(probe))
      probe = up
    }
  }
}

/** File systems that ignore case: keys for locks and leases must fold case there. */
export const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'

/** Canonical key for a path: normalized, and case-folded where the file system ignores case. */
export function pathKey(abs: string): string {
  const n = path.resolve(abs)
  return CASE_INSENSITIVE_FS ? n.toLowerCase() : n
}

/** True when `child` is `parent` or inside it. Both must be absolute. */
export function isInside(parent: string, child: string): boolean {
  const p = pathKey(parent)
  const c = pathKey(child)
  if (c === p) return true
  const withSep = p.endsWith(path.sep) ? p : p + path.sep
  return c.startsWith(withSep)
}

export function abortError(message = 'aborted'): Error {
  return Object.assign(new Error(message), { name: 'AbortError' })
}

export function isAbort(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as any).name === 'AbortError'
}

/** Resolves after `ms`, or as soon as `signal` aborts (never rejects). */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(t)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const t = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** Rejects with an AbortError when the signal fires, for jobs that cannot be cancelled themselves. */
export function untilAborted<T>(job: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError('cancelled'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError('cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Rejects after `ms`; the timer is always cleared, so it never keeps the process alive. */
export function withTimeout<T>(job: Promise<T>, ms: number, message: string): Promise<T> {
  let t: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(message)), ms)
    t.unref?.()
  })
  return Promise.race([job, timeout]).finally(() => clearTimeout(t))
}

/** Runs at most `n` jobs at once, in arrival order. */
export function limiter(n: number) {
  let active = 0
  const queue: (() => void)[] = []
  const next = () => {
    active--
    queue.shift()?.()
  }
  return <T>(job: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        active++
        let p: Promise<T>
        try {
          p = job()
        } catch (e) {
          p = Promise.reject(e)
        }
        p.then(resolve, reject).finally(next)
      }
      if (active < n) start()
      else queue.push(start)
    })
}

/** Keeps the head and tail of long text, so both the start and the end of a log survive. */
export function clipMiddle(s: string, max: number, note = 'characters truncated'): string {
  if (s.length <= max) return s
  const head = Math.floor(max * 0.5)
  const tail = max - head
  return `${s.slice(0, head)}\n\n… [${s.length - max} ${note}] …\n\n${s.slice(s.length - tail)}`
}

/**
 * Collects streamed output with bounded memory: the first `headMax` characters and a rolling
 * window of the last `tailMax`. Appending is O(chunk), not O(total) like `out += s; out = out.slice()`.
 */
export class HeadTailBuffer {
  private head = ''
  private tail: string[] = []
  private tailLen = 0
  private dropped = 0
  constructor(
    private readonly headMax: number,
    private readonly tailMax: number
  ) {}

  push(s: string) {
    if (this.head.length < this.headMax) {
      const room = this.headMax - this.head.length
      this.head += s.slice(0, room)
      s = s.slice(room)
      if (!s) return
    }
    this.tail.push(s)
    this.tailLen += s.length
    while (this.tailLen - this.tail[0].length >= this.tailMax) {
      const first = this.tail.shift()!
      this.tailLen -= first.length
      this.dropped += first.length
    }
  }

  toString(): string {
    let tail = this.tail.join('')
    let dropped = this.dropped
    if (tail.length > this.tailMax) {
      dropped += tail.length - this.tailMax
      tail = tail.slice(tail.length - this.tailMax)
    }
    return dropped ? `${this.head}\n\n… [${dropped} characters omitted] …\n\n${tail}` : this.head + tail
  }
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
export const stripAnsi = (s: string) => (s.includes('\x1b') ? s.replace(ANSI, '') : s)

const wildcardCache = new Map<string, RegExp>()

/**
 * Compiles a wildcard pattern once: `*` matches any run of characters (including `/` and spaces),
 * `?` one character. Everything else is literal. Case-insensitive when `ci` is set.
 */
export function wildcard(pattern: string, ci = false): RegExp {
  const key = (ci ? 'i:' : 's:') + pattern
  let re = wildcardCache.get(key)
  if (!re) {
    const src = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')
    re = new RegExp(`^${src}$`, ci ? 'is' : 's')
    if (wildcardCache.size > 2000) wildcardCache.clear()
    wildcardCache.set(key, re)
  }
  return re
}

/** Tool filters: "*", "a,b,c" or "/regex/". */
export function matchesFilter(filter: string | undefined, name: string | undefined): boolean {
  const m = (filter || '*').trim()
  if (!m || m === '*') return true
  if (!name) return false
  const rx = m.match(/^\/(.+)\/([a-z]*)$/)
  if (rx) {
    try {
      return new RegExp(rx[1], rx[2] || 'i').test(name)
    } catch {
      return false
    }
  }
  return m.split(',').some((x) => {
    const t = x.trim()
    return !!t && wildcard(t, true).test(name)
  })
}

let seq = 0
/** Short unique id: time + counter + randomness. */
export function newId(prefix = ''): string {
  return `${prefix}${Date.now().toString(36)}${(seq++ & 0xfff).toString(36)}${Math.random().toString(36).slice(2, 7)}`
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}
