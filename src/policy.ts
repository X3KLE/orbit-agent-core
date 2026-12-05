import path from 'node:path'
import type { PermissionAction, ToolKind } from './types.js'
import { analyzeCommand, dangerousCommand, segmentMatches } from './commands.js'
import { CASE_INSENSITIVE_FS, isInside, pathKey, realDir, wildcard } from './util.js'

/**
 * - ask:       reads run; edits, commands, network and MCP calls ask the approver.
 * - auto-edit: reads, edits and network run; commands and MCP calls ask.
 * - full-auto: everything the guards allow runs without asking.
 * - plan:      read-only; edits and commands are refused, MCP calls ask.
 */
export type PermissionMode = 'ask' | 'auto-edit' | 'full-auto' | 'plan'

export interface PolicyCall {
  name: string
  kind: ToolKind
  args: any
  /** Absolute paths the call writes (write) or runs in (exec). */
  paths: string[]
  agent?: string
}

export interface PermissionRule {
  /** Tool name, `*` wildcards allowed: "run_command", "mcp__github__*", "*". */
  tool: string
  /** Match tool arguments: `{ command: "git push*" }`. Strings are case-insensitive wildcards. */
  args?: Record<string, string | RegExp>
  /** Match any written path, relative to the workspace with "/" separators: "src/**", "*.lock". */
  paths?: string
  /** Free-form predicate, evaluated last. */
  when?: (call: PolicyCall) => boolean
  action: PermissionAction
  reason?: string
}

export interface PolicyOptions {
  mode?: PermissionMode
  /** Explicit rules. Among matching rules, deny beats ask beats allow. */
  rules?: PermissionRule[]
  /** Commands that run without asking. Every segment of a compound command must match one. */
  allowCommands?: string[]
  /** Commands that never run. Any matching segment blocks the whole command. */
  denyCommands?: string[]
  /** What to do with the built-in list of destructive commands. Default "deny". */
  dangerousCommands?: 'deny' | 'ask'
  /** Folders besides the workspace that agents may write to and run commands in. */
  roots?: string[]
  /** Reads, writes or commands outside the workspace and `roots`. Default "deny". */
  outsideRoots?: PermissionAction
  /**
   * Paths no agent may write. Absolute paths protect that file or folder; relative ones are resolved
   * against the workspace; `*` wildcards match across folders ("**\/.env", ".git/*").
   */
  protectedPaths?: string[]
  /** Protect OS folders (C:\Windows, /etc, /usr, …). Default true. */
  protectSystemPaths?: boolean
}

export interface PolicyDecision {
  action: PermissionAction
  reason: string
  rule?: PermissionRule
}

/** Grants an approver handed out with "always" for the rest of the session. */
export class Grants {
  private readonly keys = new Set<string>()
  add(key: string) {
    this.keys.add(key)
  }
  has(key: string) {
    return this.keys.has(key)
  }
  clear() {
    this.keys.clear()
  }
  /** The grant an "always" answer creates for this call. Commands are granted exactly, never by prefix. */
  static keyFor(call: Pick<PolicyCall, 'name' | 'kind' | 'args'>): string {
    if (call.kind === 'write') return 'kind:write'
    if (call.kind === 'network') return 'kind:network'
    if (call.kind === 'exec') return `exec:${String(call.args?.command ?? '').trim()}`
    return `tool:${call.name}`
  }
}

const DEFAULTS: Record<PermissionMode, Record<ToolKind, PermissionAction>> = {
  ask: { read: 'allow', meta: 'allow', write: 'ask', exec: 'ask', network: 'ask', mcp: 'ask' },
  'auto-edit': { read: 'allow', meta: 'allow', write: 'allow', exec: 'ask', network: 'allow', mcp: 'ask' },
  'full-auto': { read: 'allow', meta: 'allow', write: 'allow', exec: 'allow', network: 'allow', mcp: 'allow' },
  plan: { read: 'allow', meta: 'allow', write: 'deny', exec: 'deny', network: 'allow', mcp: 'ask' }
}

const RANK: Record<PermissionAction, number> = { allow: 0, ask: 1, deny: 2 }

const slash = (p: string) => p.split(path.sep).join('/')

function systemPaths(): string[] {
  if (process.platform === 'win32') {
    const sys = process.env.SystemRoot || 'C:\\Windows'
    const drive = sys.slice(0, 2)
    return [sys, `${drive}\\Program Files\\WindowsApps`, `${drive}\\Boot`, `${drive}\\Recovery`, `${drive}\\$Recycle.Bin`, `${drive}\\System Volume Information`]
  }
  const unix = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/sbin', '/sys', '/usr', '/var/lib', '/var/log']
  if (process.platform === 'darwin') unix.push('/System', '/Library', '/private/etc', '/private/var/db')
  return unix
}

/** Tests get the path both as-is and as its precomputed key (normalized, case-folded where the FS ignores case). */
type PathTest = (abs: string, key: string) => boolean

const keyPrefix = (dir: string) => {
  const k = pathKey(dir)
  return k.endsWith(path.sep) ? k : k + path.sep
}
/** A folder as given and as its canonical path, which tool paths may use instead (symlinks, 8.3 names, /private/var). */
const spellings = (dir: string) => [dir, realDir(dir)]
const under = (prefix: string, key: string) => key.startsWith(prefix) || key + path.sep === prefix

/**
 * Decides, for every tool call, whether it runs, asks the approver or is refused. Pure and
 * synchronous: patterns are compiled once, so a decision costs microseconds.
 */
export class PermissionPolicy {
  mode: PermissionMode
  private readonly rules: PermissionRule[]
  private readonly allowCommands: string[]
  private readonly denyCommands: string[]
  private readonly dangerous: 'deny' | 'ask'
  private readonly roots: string[]
  private readonly rootPrefixes: string[]
  private readonly realWorkspace: string
  private readonly outsideRoots: PermissionAction
  private readonly protectedTests: { test: PathTest; label: string }[]

  constructor(
    options: PolicyOptions = {},
    readonly workspace: string = process.cwd()
  ) {
    this.workspace = path.resolve(workspace)
    this.realWorkspace = realDir(this.workspace)
    this.mode = options.mode ?? 'ask'
    this.rules = options.rules ?? []
    this.allowCommands = (options.allowCommands ?? []).filter((x) => x.trim())
    this.denyCommands = (options.denyCommands ?? []).filter((x) => x.trim())
    this.dangerous = options.dangerousCommands ?? 'deny'
    this.roots = [this.workspace, ...(options.roots ?? []).map((r) => path.resolve(this.workspace, r))]
    this.rootPrefixes = [...new Set(this.roots.flatMap(spellings).map(keyPrefix))]
    this.outsideRoots = options.outsideRoots ?? 'deny'
    const prot = [...(options.protectSystemPaths === false ? [] : systemPaths()), ...(options.protectedPaths ?? [])]
    this.protectedTests = prot.map((p) => ({ test: this.compilePath(p), label: p }))
  }

  private compilePath(p: string): PathTest {
    if (p.includes('*') || p.includes('?')) {
      const abs = path.isAbsolute(p) || p.startsWith('*') ? p : path.join(this.workspace, p)
      const re = wildcard(slash(abs).replace(/\\/g, '/'), CASE_INSENSITIVE_FS)
      return (x) => re.test(slash(x))
    }
    const prefixes = [...new Set(spellings(path.resolve(this.workspace, p)).map(keyPrefix))]
    return (_x, key) => prefixes.some((pre) => under(pre, key))
  }

  /** Workspace-relative with "/" separators when inside, otherwise absolute with "/". */
  displayPath(abs: string): string {
    if (isInside(this.workspace, abs)) return slash(path.relative(this.workspace, abs)) || '.'
    if (this.realWorkspace !== this.workspace && isInside(this.realWorkspace, abs)) return slash(path.relative(this.realWorkspace, abs)) || '.'
    return slash(abs)
  }

  isInsideRoots(abs: string): boolean {
    const key = pathKey(abs)
    return this.rootPrefixes.some((r) => under(r, key))
  }

  check(call: PolicyCall, grants?: Grants): PolicyDecision {
    const { kind } = call
    if (this.mode === 'plan' && (kind === 'write' || kind === 'exec')) return { action: 'deny', reason: 'Plan mode is read-only: no edits or commands.' }

    let outside: PermissionAction | undefined
    if (call.paths.length) {
      for (const p of call.paths) {
        const key = pathKey(p)
        if (kind === 'write') {
          const hit = this.protectedTests.find((t) => t.test(p, key))
          if (hit) return { action: 'deny', reason: `${this.displayPath(p)} is a protected path (${hit.label}).` }
        }
        if (!this.rootPrefixes.some((r) => under(r, key))) {
          if (this.outsideRoots === 'deny') return { action: 'deny', reason: `${slash(p)} is outside the workspace (${slash(this.workspace)}).` }
          if (this.outsideRoots === 'ask') outside = 'ask'
        }
      }
    }

    let shape: ReturnType<typeof analyzeCommand> | undefined
    if (kind === 'exec' && typeof call.args?.command === 'string') {
      const command = call.args.command
      const danger = dangerousCommand(command)
      if (danger) {
        if (this.dangerous === 'deny') return { action: 'deny', reason: `Blocked for safety: ${danger}. If this is really wanted, tell the user the exact command so they can run it themselves.` }
        return { action: 'ask', reason: `Potentially destructive: ${danger}.` }
      }
      shape = analyzeCommand(command)
      if (this.denyCommands.length) {
        const seg = shape.segments.find((s) => this.denyCommands.some((d) => segmentMatches(s, d)))
        if (seg !== undefined) return { action: 'deny', reason: `Blocked: "${seg}" matches the command deny list.` }
      }
    }

    if (this.rules.length) {
      let best: PermissionRule | undefined
      for (const r of this.rules) {
        if (best && RANK[r.action] <= RANK[best.action]) continue
        if (this.ruleMatches(r, call)) {
          best = r
          if (r.action === 'deny') break
        }
      }
      if (best) return { action: best.action, reason: best.reason || `Rule ${best.action}s ${best.tool}.`, rule: best }
    }

    if (outside) return { action: 'ask', reason: 'Works outside the workspace.' }
    if (grants?.has(Grants.keyFor(call)) || grants?.has(`tool:${call.name}`)) return { action: 'allow', reason: 'Allowed earlier in this session.' }

    if (shape && this.allowCommands.length && !shape.complex && shape.segments.length && shape.segments.every((s) => this.allowCommands.some((a) => segmentMatches(s, a))))
      return { action: 'allow', reason: 'Matches the command allow list.' }

    const action = DEFAULTS[this.mode][kind]
    return { action, reason: action === 'allow' ? `Allowed in ${this.mode} mode.` : action === 'ask' ? `Needs approval in ${this.mode} mode.` : `Not allowed in ${this.mode} mode.` }
  }

  private ruleMatches(r: PermissionRule, call: PolicyCall): boolean {
    if (!wildcard(r.tool).test(call.name)) return false
    if (r.args) {
      for (const [k, want] of Object.entries(r.args)) {
        const v = call.args?.[k]
        if (v === undefined || v === null) return false
        const s = typeof v === 'string' ? v : JSON.stringify(v)
        if (want instanceof RegExp ? !want.test(s) : !wildcard(want, true).test(s.trim())) return false
      }
    }
    if (r.paths !== undefined) {
      const re = wildcard(r.paths, CASE_INSENSITIVE_FS)
      if (!call.paths.some((p) => re.test(this.displayPath(p)))) return false
    }
    if (r.when && !r.when(call)) return false
    return true
  }
}

/** The OS folders protected by default on this platform. */
export const defaultSystemPaths = systemPaths
