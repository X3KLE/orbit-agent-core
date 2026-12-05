import type { CommandHook, FunctionHook, Hook, HookEvent, HookPayload } from './types.js'
import { runShell, defaultShell, type ShellKind } from './shell.js'
import { errorMessage, matchesFilter } from './util.js'

export interface HookLog {
  event: HookEvent
  name: string
  ok: boolean
  message: string
}

export interface HookOutcome {
  /** preToolUse: a hook vetoed the call. */
  blocked?: string
  /** Text for the model. */
  context?: string
  log: HookLog[]
}

const isFunctionHook = (h: Hook): h is FunctionHook => typeof (h as FunctionHook).run === 'function'

/**
 * Runs the hooks for one event in order. Function hooks run in-process; command hooks spawn a shell
 * with the payload as JSON on stdin. The first blocking preToolUse hook stops the rest.
 */
export class HookRunner {
  private readonly byEvent = new Map<HookEvent, Hook[]>()

  constructor(
    hooks: Hook[] = [],
    private readonly opts: { shell?: ShellKind; cwd: string; env?: NodeJS.ProcessEnv }
  ) {
    for (const h of hooks) {
      const list = this.byEvent.get(h.event) ?? []
      list.push(h)
      this.byEvent.set(h.event, list)
    }
  }

  has(event: HookEvent): boolean {
    return !!this.byEvent.get(event)?.length
  }

  async run(payload: HookPayload, signal: AbortSignal): Promise<HookOutcome> {
    const out: HookOutcome = { log: [] }
    const hooks = this.byEvent.get(payload.event)
    if (!hooks?.length) return out
    const notes: string[] = []
    for (const h of hooks) {
      if (payload.tool !== undefined || payload.event === 'preToolUse' || payload.event === 'postToolUse') {
        if (!matchesFilter(h.match, payload.tool)) continue
      }
      const name = h.name || (isFunctionHook(h) ? 'hook' : (h as CommandHook).command.slice(0, 40))
      if (isFunctionHook(h)) {
        try {
          const r = (await h.run(payload, signal)) || {}
          out.log.push({ event: payload.event, name, ok: !r.block, message: r.block || r.context || 'ok' })
          if (r.block && payload.event === 'preToolUse') {
            out.blocked = r.block
            break
          }
          if (r.context) notes.push(r.context)
        } catch (e) {
          out.log.push({ event: payload.event, name, ok: false, message: errorMessage(e) })
        }
        continue
      }
      const ch = h as CommandHook
      const timeoutMs = ch.timeoutMs ?? 30_000
      const r = await runShell({ shell: this.opts.shell ?? defaultShell(), command: ch.command, cwd: this.opts.cwd, env: { ...(this.opts.env ?? process.env), AGENT_HOOK: payload.event }, timeoutMs, signal, stdin: JSON.stringify(payload), maxOutput: 40_000 })
      const output = (r.error ? r.error : r.output).trim()
      const ok = r.code === 0
      const message = r.timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : output || (ok ? 'ok' : `exit ${r.code}`)
      out.log.push({ event: payload.event, name, ok, message: message.slice(0, 4000) })
      if (!ok && ch.block && payload.event === 'preToolUse') {
        out.blocked = `Blocked by hook "${name}": ${message.slice(0, 1200)}`
        break
      }
      if (ok && output) notes.push(`[hook ${name}] ${output.slice(0, 4000)}`)
    }
    if (notes.length) out.context = notes.join('\n\n')
    return out
  }
}
