import { spawn, execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { HeadTailBuffer, stripAnsi } from './util.js'

export type ShellKind = 'bash' | 'sh' | 'zsh' | 'powershell' | 'pwsh' | 'cmd'

export const defaultShell = (): ShellKind => (process.platform === 'win32' ? 'powershell' : 'bash')

let gitBash: Promise<string | undefined> | undefined

/** Git for Windows' bash, looked up once per process (the lookup spawns `where`). */
function findGitBash(): Promise<string | undefined> {
  if (!gitBash) {
    gitBash = (async () => {
      const pf = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
      for (const base of pf) {
        if (!base) continue
        const p = path.join(base, 'Git', 'bin', 'bash.exe')
        if (fs.existsSync(p)) return p
      }
      return new Promise<string | undefined>((resolve) =>
        execFile('where.exe', ['git'], { windowsHide: true }, (err, out) => {
          if (err) return resolve(undefined)
          const git = String(out).split(/\r?\n/)[0].trim()
          const b = path.join(path.dirname(path.dirname(git)), 'bin', 'bash.exe')
          resolve(fs.existsSync(b) ? b : undefined)
        })
      )
    })()
  }
  return gitBash
}

/** PowerShell's own quoting rules make passing a command line fragile; base64 UTF-16LE avoids them entirely. */
const encodePs = (script: string) => Buffer.from(script, 'utf16le').toString('base64')
const PS_PRELUDE = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; "
// PowerShell reports a failed native command as exit 1; pass the real code through.
const PS_EPILOGUE = '\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }'

/** [exe, args, verbatim]: verbatim means Node must not re-quote the arguments (cmd.exe). */
export async function shellInvocation(shell: ShellKind, command: string): Promise<[string, string[], boolean?]> {
  switch (shell) {
    case 'cmd':
      // cmd.exe does not understand \" escaping: hand it the line as-is inside one pair of quotes (/s strips them).
      return [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], true]
    case 'pwsh':
      return ['pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePs(PS_PRELUDE + command + PS_EPILOGUE)]]
    case 'powershell':
      return ['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(PS_PRELUDE + command + PS_EPILOGUE)]]
    case 'sh':
      return ['/bin/sh', ['-c', command]]
    case 'zsh':
      return ['zsh', ['-c', command]]
    default:
      if (process.platform === 'win32') return [(await findGitBash()) || 'bash.exe', ['-c', command]]
      return ['bash', ['-c', command]]
  }
}

export function describeShell(shell: ShellKind): string {
  return { bash: 'bash', sh: 'POSIX sh', zsh: 'zsh', powershell: 'Windows PowerShell 5.1', pwsh: 'PowerShell 7', cmd: 'cmd.exe' }[shell]
}

function killTree(pid: number | undefined) {
  if (!pid) return
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
    else process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
}

export interface ProcessResult {
  output: string
  code: number | null
  timedOut: boolean
  aborted: boolean
  error?: string
}

/**
 * Runs a shell command with bounded memory (head + rolling tail of the output), a timeout, and
 * cancellation that kills the whole process tree.
 */
export async function runShell(opts: {
  shell: ShellKind
  command: string
  cwd: string
  env?: NodeJS.ProcessEnv
  timeoutMs: number
  signal?: AbortSignal
  stdin?: string
  onOutput?: (chunk: string) => void
  maxOutput?: number
}): Promise<ProcessResult> {
  const [exe, argv, verbatim] = await shellInvocation(opts.shell, opts.command)
  const max = opts.maxOutput ?? 200_000
  const buf = new HeadTailBuffer(Math.floor(max * 0.4), Math.ceil(max * 0.6))
  return new Promise<ProcessResult>((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    const child = spawn(exe, argv, {
      cwd: opts.cwd,
      env: { ...(opts.env ?? process.env), FORCE_COLOR: '0', NO_COLOR: '1', CI: '1', GIT_TERMINAL_PROMPT: '0' },
      windowsHide: true,
      windowsVerbatimArguments: !!verbatim,
      // Own process group on POSIX so the whole tree can be killed.
      detached: process.platform !== 'win32',
      stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
    })
    // One decoder per stream, so a multi-byte character split across chunks is not garbled.
    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')]
    const onData = (i: number) => (d: Buffer) => {
      const s = decoders[i].write(d)
      if (!s) return
      buf.push(s)
      opts.onOutput?.(s)
    }
    child.stdout?.on('data', onData(0))
    child.stderr?.on('data', onData(1))
    let killWait: NodeJS.Timeout | undefined
    const finish = (code: number | null, error?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killWait)
      opts.signal?.removeEventListener('abort', onAbort)
      for (const d of decoders) {
        const rest = d.end()
        if (rest) buf.push(rest)
      }
      resolve({ output: stripAnsi(buf.toString()), code: timedOut || aborted ? null : code, timedOut, aborted, error })
    }
    // Stopping waits for the process tree to exit (so it no longer holds files or the folder), at most 3 s.
    const stop = () => {
      killTree(child.pid)
      killWait = setTimeout(() => finish(null), 3000)
      killWait.unref?.()
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, opts.timeoutMs)
    const onAbort = () => {
      if (timedOut || aborted) return
      aborted = true
      stop()
    }
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (e) => finish(null, e.message))
    child.on('close', (code) => finish(code))
    if (opts.stdin !== undefined) {
      child.stdin?.on('error', () => {})
      child.stdin?.end(opts.stdin)
    }
  })
}
