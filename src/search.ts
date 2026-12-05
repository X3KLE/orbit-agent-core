import fs from 'node:fs'
import path from 'node:path'
import fg from 'fast-glob'
import ignore, { type Ignore } from 'ignore'
import { limiter } from './util.js'

/** Folders never worth listing or searching. */
export const ALWAYS_IGNORE = ['node_modules', '.git', '.hg', '.svn', 'dist', 'out', 'build', '.next', '.nuxt', '.turbo', '.venv', 'venv', '__pycache__', '.cache', 'target', '.idea', '.vs', 'obj', 'coverage']

const GLOB_IGNORE = ALWAYS_IGNORE.map((x) => `**/${x}/**`)

const ignoreCache = new Map<string, { ig: Ignore; mtime: number; checked: number }>()

/** The root .gitignore plus the always-ignored folders. Re-read only when .gitignore changes (stat at most every 2 s). */
export function getIgnore(root: string): Ignore {
  const hit = ignoreCache.get(root)
  const now = Date.now()
  if (hit && now - hit.checked < 2000) return hit.ig
  const gi = path.join(root, '.gitignore')
  let mtime = 0
  try {
    mtime = fs.statSync(gi).mtimeMs
  } catch {}
  if (hit && hit.mtime === mtime) {
    hit.checked = now
    return hit.ig
  }
  const ig = ignore().add(ALWAYS_IGNORE.map((x) => x + '/'))
  if (mtime) {
    try {
      ig.add(fs.readFileSync(gi, 'utf8'))
    } catch {}
  }
  if (ignoreCache.size > 64) ignoreCache.clear()
  ignoreCache.set(root, { ig, mtime, checked: now })
  return ig
}

export function isProbablyBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

export async function globFiles(root: string, pattern: string, limit = 500): Promise<string[]> {
  const ig = getIgnore(root)
  const out: string[] = []
  // Streamed, so a huge tree stops as soon as `limit` matches are found.
  const stream = fg.stream(pattern, { cwd: root, dot: true, onlyFiles: true, ignore: GLOB_IGNORE, suppressErrors: true, caseSensitiveMatch: false, followSymbolicLinks: false })
  for await (const entry of stream) {
    const f = String(entry)
    if (ig.ignores(f)) continue
    out.push(f)
    if (out.length >= limit) {
      ;(stream as any).destroy?.()
      break
    }
  }
  return out
}

export interface SearchMatch {
  path: string
  line: number
  text: string
}

/**
 * Regex search over the files under `root`. Reads files with bounded concurrency, skips binaries and
 * files over 2 MB, tests each file as a whole before splitting it into lines, and stops at `limit`.
 */
export async function searchText(root: string, re: RegExp, opts: { include?: string; limit?: number; signal?: AbortSignal } = {}): Promise<SearchMatch[]> {
  const limit = opts.limit ?? 200
  const files = await globFiles(root, opts.include || '**/*', 50_000)
  const flags = re.flags.replace(/[gy]/g, '')
  const whole = new RegExp(re.source, flags + 'm')
  const line = new RegExp(re.source, flags)
  const run = limiter(16)
  const perFile: SearchMatch[][] = new Array(files.length)
  let found = 0
  let stop = false
  await Promise.all(
    files.map((f, i) =>
      run(async () => {
        if (stop || opts.signal?.aborted) return
        const abs = path.join(root, f)
        let buf: Buffer
        try {
          const st = await fs.promises.stat(abs)
          if (st.size > 2_000_000 || st.size === 0) return
          buf = await fs.promises.readFile(abs)
        } catch {
          return
        }
        if (isProbablyBinary(buf)) return
        const text = buf.toString('utf8')
        if (!whole.test(text)) return
        const hits: SearchMatch[] = []
        let start = 0
        let n = 1
        while (start <= text.length) {
          let end = text.indexOf('\n', start)
          if (end < 0) end = text.length
          let l = text.slice(start, end)
          if (l.endsWith('\r')) l = l.slice(0, -1)
          if (line.test(l)) {
            hits.push({ path: f, line: n, text: l.length > 400 ? l.slice(0, 400) + '…' : l })
            if (hits.length >= limit) break
          }
          start = end + 1
          n++
        }
        perFile[i] = hits
        found += hits.length
        // Files finish out of order; keep going until enough matches exist, then trim in file order.
        if (found >= limit * 2) stop = true
      })
    )
  )
  const out: SearchMatch[] = []
  for (const hits of perFile) {
    if (!hits) continue
    for (const h of hits) {
      out.push(h)
      if (out.length >= limit) return out
    }
  }
  return out
}

/** An indented tree of `dir`, respecting ignores, capped at `budget` entries. */
export async function treeListing(root: string, dir: string, depth: number, budget = 600): Promise<string> {
  const ig = getIgnore(root)
  const lines: string[] = []
  let left = budget
  const walk = async (d: string, level: number, prefix: string) => {
    if (level > depth || left <= 0) return
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
    for (const e of entries) {
      const abs = path.join(d, e.name)
      const r = path.relative(root, abs).split(path.sep).join('/')
      if (r && !r.startsWith('..') && ig.ignores(e.isDirectory() ? r + '/' : r)) continue
      if (ALWAYS_IGNORE.includes(e.name) && e.isDirectory()) continue
      if (--left < 0) {
        lines.push(prefix + '…')
        return
      }
      lines.push(prefix + e.name + (e.isDirectory() ? '/' : ''))
      if (e.isDirectory()) await walk(abs, level + 1, prefix + '  ')
    }
  }
  await walk(dir, 0, '')
  return lines.join('\n')
}
