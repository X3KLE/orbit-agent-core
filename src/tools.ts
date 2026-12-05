import fs from 'node:fs'
import readline from 'node:readline'
import dns from 'node:dns/promises'
import net from 'node:net'
import path from 'node:path'
import type { Tool, ToolContext } from './types.js'
import { globFiles, isProbablyBinary, searchText, treeListing } from './search.js'
import { defaultShell, describeShell, runShell, type ShellKind } from './shell.js'
import { clipMiddle, isInside } from './util.js'

export interface BuiltinToolOptions {
  /** Leave out write_file, edit_file, delete_file and run_command. */
  readOnly?: boolean
  /** Leave out run_command only. */
  noShell?: boolean
  /** Add web_fetch. Off by default. */
  web?: boolean | WebFetchOptions
  shell?: ShellKind
  /** Default command timeout in seconds (the model may ask for up to `maxCommandTimeoutSec`). Default 120. */
  commandTimeoutSec?: number
  maxCommandTimeoutSec?: number
  /** Environment for commands. Default: this process's environment. */
  env?: NodeJS.ProcessEnv
  /** Cap on each tool result, in characters. Results are re-sent every step, so keep it lean. Default 16000. */
  maxOutputChars?: number
}

export interface WebFetchOptions {
  /** Allow localhost, private and link-local addresses (cloud metadata endpoints live there). Default false. */
  allowPrivateNetwork?: boolean
  maxBytes?: number
  timeoutMs?: number
  userAgent?: string
}

const obj = (properties: Record<string, any>, required: string[] = []) => ({ type: 'object', properties, required })
const rel = (ctx: ToolContext, abs: string) => {
  if (!isInside(ctx.workspace, abs)) return abs.split(path.sep).join('/')
  return path.relative(ctx.workspace, abs).split(path.sep).join('/') || '.'
}

export function builtinTools(o: BuiltinToolOptions = {}): Tool[] {
  const maxOut = o.maxOutputChars ?? 16_000
  const shell = o.shell ?? defaultShell()
  const tools: Tool[] = [listDir, readFile(maxOut), glob, grep(maxOut)]
  if (!o.readOnly) {
    tools.push(writeFile, editFile, deleteFile)
    if (!o.noShell) tools.push(runCommand(shell, o, maxOut))
  }
  if (o.web) tools.push(webFetch(typeof o.web === 'object' ? o.web : {}, maxOut))
  return tools
}

// ---------- Read ----------

const listDir: Tool<{ path?: string; depth?: number }> = {
  name: 'list_dir',
  kind: 'read',
  description: 'List files and folders as an indented tree (respects .gitignore).',
  parameters: obj({ path: { type: 'string', description: 'Folder, relative to the workspace or absolute. Default "."' }, depth: { type: 'number', description: 'Levels to descend (default 2, max 6)' } }),
  paths: (a, ctx) => [ctx.resolve(a.path || '.')],
  async run(a, ctx) {
    const dir = ctx.resolve(a.path || '.')
    const root = isInside(ctx.workspace, dir) ? ctx.workspace : dir
    const depth = Math.max(0, Math.min(Number(a.depth ?? 2) || 2, 6))
    return (await treeListing(root, dir, depth - 1)) || '(empty directory)'
  }
}

const BIG_FILE = 8 * 1024 * 1024

const readFile = (maxOut: number): Tool<{ path: string; offset?: number; limit?: number }> => ({
  name: 'read_file',
  kind: 'read',
  description: 'Read a text file. Returns numbered lines. For large files, find the spot with grep first and pass offset/limit.',
  parameters: obj({ path: { type: 'string' }, offset: { type: 'number', description: '1-based first line' }, limit: { type: 'number', description: 'Max lines (default 400, max 2000)' } }, ['path']),
  paths: (a, ctx) => [ctx.resolve(a.path)],
  async run(a, ctx) {
    const abs = ctx.resolve(a.path)
    const start = Math.max(1, Math.floor(Number(a.offset) || 1))
    const limit = Math.max(1, Math.min(Math.floor(Number(a.limit) || 400), 2000))
    const st = await fs.promises.stat(abs)
    if (st.isDirectory()) throw new Error(`${a.path} is a folder; use list_dir.`)
    let lines: string[]
    let more: number | 'unknown' = 0
    if (st.size > BIG_FILE) {
      ;({ lines, more } = await streamLines(abs, start, limit))
      await ctx.files.markSeen(abs)
    } else {
      const buf = await ctx.files.read(abs)
      if (isProbablyBinary(buf)) return `(binary file, ${buf.length} bytes)`
      ;({ lines, more } = sliceLines(buf.toString('utf8'), start, limit))
    }
    if (!lines.length) return start > 1 ? `(file has fewer than ${start} lines)` : '(empty file)'
    const w = String(start + lines.length - 1).length
    let out = lines.map((l, i) => `${String(start + i).padStart(w)}\t${l.length > 2000 ? l.slice(0, 2000) + '… [line truncated]' : l}`).join('\n')
    if (more) out += `\n… (${more === 'unknown' ? 'more' : more} more lines; continue with offset=${start + lines.length})`
    return clipMiddle(out, Math.max(maxOut * 2, 40_000))
  }
})

/** Lines [start, start+limit) without splitting the whole file. */
export function sliceLines(text: string, start: number, limit: number): { lines: string[]; more: number } {
  if (!text) return { lines: [], more: 0 }
  // A final newline ends the last line; it does not start an empty one.
  const len = text.endsWith('\n') ? text.length - 1 : text.length
  let pos = 0
  for (let n = 1; n < start; n++) {
    const nl = text.indexOf('\n', pos)
    if (nl < 0 || nl >= len) return { lines: [], more: 0 }
    pos = nl + 1
  }
  const lines: string[] = []
  while (lines.length < limit) {
    let nl = text.indexOf('\n', pos)
    if (nl < 0 || nl > len) nl = len
    let l = text.slice(pos, nl)
    if (l.endsWith('\r')) l = l.slice(0, -1)
    lines.push(l)
    if (nl >= len) {
      pos = len + 1
      break
    }
    pos = nl + 1
  }
  let more = 0
  if (pos <= len) {
    more = 1
    for (let i = text.indexOf('\n', pos); i >= 0 && i < len; i = text.indexOf('\n', i + 1)) more++
  }
  return { lines, more }
}

async function streamLines(abs: string, start: number, limit: number): Promise<{ lines: string[]; more: 'unknown' | 0 }> {
  const stream = fs.createReadStream(abs, { encoding: 'utf8' })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
  const lines: string[] = []
  let n = 0
  let more: 'unknown' | 0 = 0
  try {
    for await (const line of rl) {
      n++
      if (n < start) continue
      if (lines.length >= limit) {
        more = 'unknown'
        break
      }
      lines.push(line)
    }
  } finally {
    rl.close()
    stream.destroy()
  }
  return { lines, more }
}

const glob: Tool<{ pattern: string; path?: string }> = {
  name: 'glob',
  kind: 'read',
  description: 'Find files by glob pattern, e.g. "src/**/*.ts". Returns matching paths.',
  parameters: obj({ pattern: { type: 'string' }, path: { type: 'string', description: 'Folder to search in. Default: the workspace.' } }, ['pattern']),
  paths: (a, ctx) => [ctx.resolve(a.path || '.')],
  async run(a, ctx) {
    const root = ctx.resolve(a.path || '.')
    const files = await globFiles(root, String(a.pattern), 500)
    if (!files.length) return 'No files matched.'
    const prefix = rel(ctx, root)
    return files.map((f) => (prefix === '.' ? f : `${prefix}/${f}`)).join('\n') + (files.length >= 500 ? '\n… (first 500 matches)' : '')
  }
}

const grep = (maxOut: number): Tool<{ pattern: string; path?: string; include?: string; case_sensitive?: boolean }> => ({
  name: 'grep',
  kind: 'read',
  description: 'Search file contents with a JavaScript regular expression. Returns path:line: text.',
  parameters: obj(
    {
      pattern: { type: 'string', description: 'Regular expression' },
      path: { type: 'string', description: 'Folder to search in. Default: the workspace.' },
      include: { type: 'string', description: 'Glob to limit files, e.g. "**/*.py"' },
      case_sensitive: { type: 'boolean' }
    },
    ['pattern']
  ),
  paths: (a, ctx) => [ctx.resolve(a.path || '.')],
  async run(a, ctx) {
    const root = ctx.resolve(a.path || '.')
    let re: RegExp
    try {
      re = new RegExp(String(a.pattern), a.case_sensitive ? '' : 'i')
    } catch (e: any) {
      throw new Error(`Invalid regular expression: ${e.message}`)
    }
    const matches = await searchText(root, re, { include: a.include, limit: 150, signal: ctx.signal })
    if (!matches.length) return 'No matches.'
    const prefix = rel(ctx, root)
    const out = matches.map((m) => `${prefix === '.' ? m.path : `${prefix}/${m.path}`}:${m.line}: ${m.text.trim()}`).join('\n')
    return clipMiddle(out + (matches.length >= 150 ? '\n… (first 150 matches; narrow the pattern or use include)' : ''), maxOut)
  }
})

// ---------- Write ----------

const writeFile: Tool<{ path: string; content: string }> = {
  name: 'write_file',
  kind: 'write',
  description: 'Create a file, or overwrite one you have read, with the full content. Prefer edit_file for changes to existing files.',
  parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
  paths: (a, ctx) => [ctx.resolve(a.path)],
  async run(a, ctx) {
    const abs = ctx.resolve(a.path)
    const content = String(a.content ?? '')
    await ctx.files.write(abs, content)
    let lines = content ? 1 : 0
    for (let i = 0; (i = content.indexOf('\n', i) + 1) > 0; ) if (i < content.length) lines++
    return `Wrote ${rel(ctx, abs)} (${lines} lines).`
  }
}

const editFile: Tool<{ path: string; old_string: string; new_string: string; replace_all?: boolean }> = {
  name: 'edit_file',
  kind: 'write',
  description: 'Replace an exact string in a file. old_string must match exactly (including whitespace) and be unique unless replace_all is true. Read the file first.',
  parameters: obj({ path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, ['path', 'old_string', 'new_string']),
  paths: (a, ctx) => [ctx.resolve(a.path)],
  async run(a, ctx) {
    const abs = ctx.resolve(a.path)
    let count = 0
    await ctx.files.update(abs, (content) => {
      const r = applyEdit(content, String(a.old_string ?? ''), String(a.new_string ?? ''), !!a.replace_all)
      count = r.count
      return r.text
    })
    return `Edited ${rel(ctx, abs)} (${count} replacement${count === 1 ? '' : 's'}).`
  }
}

/** Counts up to `stop` occurrences without allocating the split array. */
function countOccurrences(hay: string, needle: string, stop = Infinity): number {
  let n = 0
  for (let i = hay.indexOf(needle); i >= 0 && n < stop; i = hay.indexOf(needle, i + needle.length)) n++
  return n
}

export function applyEdit(content: string, oldS: string, newS: string, all: boolean): { text: string; count: number } {
  if (!oldS) throw new Error('old_string must not be empty (use write_file to create files).')
  if (oldS === newS) throw new Error('old_string and new_string are the same; nothing to change.')
  let find = oldS
  let rep = newS
  let count = countOccurrences(content, find, all ? Infinity : 2)
  // Models usually write LF; tolerate that against a CRLF file and keep the file's line endings.
  if (count === 0 && content.includes('\r\n') && oldS.includes('\n') && !oldS.includes('\r\n')) {
    find = oldS.replace(/\n/g, '\r\n')
    rep = newS.replace(/\r?\n/g, '\r\n')
    count = countOccurrences(content, find, all ? Infinity : 2)
  }
  if (count === 0) throw new Error('old_string was not found in the file. Read the file again and copy the exact text, including indentation.')
  if (count > 1 && !all) throw new Error('old_string matches more than one place. Add surrounding lines to make it unique, or set replace_all.')
  const text = all ? content.split(find).join(rep) : content.replace(find, () => rep)
  return { text, count }
}

const deleteFile: Tool<{ path: string }> = {
  name: 'delete_file',
  kind: 'write',
  description: 'Delete a file.',
  parameters: obj({ path: { type: 'string' } }, ['path']),
  paths: (a, ctx) => [ctx.resolve(a.path)],
  async run(a, ctx) {
    const abs = ctx.resolve(a.path)
    await ctx.files.remove(abs)
    return `Deleted ${rel(ctx, abs)}.`
  }
}

// ---------- Exec ----------

const runCommand = (shell: ShellKind, o: BuiltinToolOptions, maxOut: number): Tool<{ command: string; cwd?: string; timeout_seconds?: number }> => {
  const def = o.commandTimeoutSec ?? 120
  const max = Math.max(def, o.maxCommandTimeoutSec ?? 1800)
  return {
    name: 'run_command',
    kind: 'exec',
    description: `Run a ${describeShell(shell)} command and return its output (stdout and stderr) and exit code. Non-interactive only. Use it for builds, tests, git and package managers.`,
    parameters: obj({ command: { type: 'string' }, cwd: { type: 'string', description: 'Working folder, relative to the workspace. Default: the workspace.' }, timeout_seconds: { type: 'number', description: `Default ${def}` } }, ['command']),
    paths: (a, ctx) => [ctx.resolve(a.cwd || '.')],
    async run(a, ctx) {
      const cwd = ctx.resolve(a.cwd || '.')
      const timeout = Math.max(1, Math.min(Number(a.timeout_seconds) || def, max))
      const r = await runShell({ shell, command: String(a.command), cwd, env: o.env, timeoutMs: timeout * 1000, signal: ctx.signal, onOutput: ctx.emitOutput, maxOutput: maxOut * 4 })
      const status = r.error ? `[failed to start: ${r.error}]` : r.timedOut ? `[timed out after ${timeout}s and was stopped]` : r.aborted ? '[cancelled]' : `[exit code ${r.code}]`
      const body = clipMiddle(r.output.trimEnd(), maxOut)
      return { content: (body ? body + '\n' : '') + status, isError: !!r.error || r.timedOut || (r.code !== 0 && r.code !== null) }
    }
  }
}

// ---------- Web ----------

function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
  }
  const v = ip.toLowerCase()
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7))
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb')
}

async function assertPublic(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) throw new Error(`Refusing to fetch ${host}: local and private addresses are blocked.`)
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((x) => x.address)
  if (addrs.some(isPrivateAddress)) throw new Error(`Refusing to fetch ${host}: it resolves to a local or private address.`)
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head|template)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/h\d|\/li|\/tr|\/section|\/article)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim()
}

const webFetch = (w: WebFetchOptions, maxOut: number): Tool<{ url: string }> => ({
  name: 'web_fetch',
  kind: 'network',
  description: 'Fetch a public http(s) URL and return its readable text.',
  parameters: obj({ url: { type: 'string' } }, ['url']),
  async run(a, ctx) {
    let url = new URL(/^https?:\/\//i.test(a.url) ? a.url : `https://${a.url}`)
    const maxBytes = w.maxBytes ?? 2_000_000
    const timer = AbortSignal.timeout(w.timeoutMs ?? 30_000)
    const signal = AbortSignal.any([ctx.signal, timer])
    let res: Response | undefined
    for (let hop = 0; hop < 6; hop++) {
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Unsupported protocol ${url.protocol}`)
      if (!w.allowPrivateNetwork) await assertPublic(url)
      res = await fetch(url, { redirect: 'manual', signal, headers: { 'User-Agent': w.userAgent ?? 'orbit-agent-core (+web_fetch)', Accept: 'text/html,application/json,text/plain,*/*;q=0.8' } })
      const loc = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel().catch(() => {})
        url = new URL(loc, url)
        continue
      }
      break
    }
    if (!res) throw new Error('No response.')
    const chunks: Uint8Array[] = []
    let size = 0
    let cut = false
    if (res.body) {
      const reader = res.body.getReader()
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        chunks.push(value)
        size += value.length
        if (size >= maxBytes) {
          cut = true
          await reader.cancel().catch(() => {})
          break
        }
      }
    }
    const body = Buffer.concat(chunks).toString('utf8')
    const type = res.headers.get('content-type') || ''
    const text = /html/i.test(type) ? htmlToText(body) : body
    return { content: `HTTP ${res.status} ${url.href}${cut ? ` (first ${maxBytes} bytes)` : ''}\n\n${clipMiddle(text, Math.max(maxOut, 30_000))}`, isError: res.status >= 400 }
  }
})
