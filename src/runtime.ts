import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  AgentEvent,
  Hook,
  HookEvent,
  Message,
  ModelAdapter,
  ModelEvent,
  Part,
  ReasoningEffort,
  StopReason,
  Todo,
  Tool,
  ToolCallInfo,
  ToolContext,
  ToolOutput,
  ToolSchema,
  TurnResult,
  Usage
} from './types.js'
import { ModelError } from './types.js'
import { Grants, PermissionPolicy, type PolicyOptions } from './policy.js'
import { CheckpointStore, type CheckpointStoreOptions, type RestoreResult } from './checkpoints.js'
import { FileLocks, FileVersions } from './locks.js'
import { guardedFiles } from './files.js'
import { builtinTools, applyEdit, type BuiltinToolOptions } from './tools.js'
import { HookRunner } from './hooks.js'
import type { McpHub } from './mcp.js'
import { estimateTokens, fitHistory, normalizeHistory } from './history.js'
import { describeShell, defaultShell } from './shell.js'
import { Turn } from './turn.js'
import { clipMiddle, errorMessage, isAbort, limiter, newId, pause, realDir } from './util.js'

// ---------- Public options ----------

export interface ApprovalRequest {
  turnId: string
  agent: string
  call: ToolCallInfo
  /** Why the policy asks. */
  reason: string
  /** For file edits: the file before and after, so the approver can show a diff. */
  preview?: { path: string; before: string; after: string }
  signal: AbortSignal
}

/** "always" allows this call and, for the rest of the runtime's life, others like it (see Grants.keyFor). */
export type ApprovalAnswer = 'allow' | 'deny' | 'always' | { deny: string }

export type Approver = (req: ApprovalRequest) => ApprovalAnswer | Promise<ApprovalAnswer>

export interface SubagentOptions {
  /** Sub-agents running at once. Default 3, max 16. */
  maxParallel?: number
  /** Step cap per sub-agent. Default 20. */
  maxSteps?: number
  /** Model for sub-agents, e.g. a cheaper sibling of the main one. Default: the main model. */
  model?: ModelAdapter
  /** Allow "worker" sub-agents that edit files (still subject to the policy). Default true. */
  workers?: boolean
  /** Output cap per sub-agent request. Default 8000 (explore) / 16000 (worker). */
  maxOutputTokens?: number
  /** Report length cap, in characters. Default 12000. */
  maxReportChars?: number
}

export interface RuntimeOptions {
  model: ModelAdapter
  /** The project folder. Relative tool paths resolve here, and agents are confined to it by default. */
  workspace: string
  policy?: PolicyOptions | PermissionPolicy
  /** Answers "ask" decisions. Without one, calls that need approval are refused. */
  approve?: Approver
  /**
   * Per-turn checkpoints for undo. `true` (default) keeps them in memory; pass `{ dir }` to keep them
   * on disk, a CheckpointStore to share one, or `false` to turn them off.
   */
  checkpoints?: boolean | CheckpointStoreOptions | CheckpointStore
  /** Options for the built-in file, search and shell tools, or `false` to leave them out. */
  tools?: BuiltinToolOptions | false
  /** Your own tools, added to every agent that is not read-only (read tools go to all). */
  extraTools?: Tool[]
  mcp?: McpHub
  hooks?: Hook[]
  /** Parallel sub-agents through the `task` tool. Default on; `false` to disable. */
  subagents?: SubagentOptions | false
  /** The `todo_write` tool. Default true. */
  todos?: boolean
  /** Replaces the built-in system prompt. A function receives the workspace and tool names. */
  systemPrompt?: string | ((info: { workspace: string; tools: string[] }) => string)
  /** Appended to the system prompt (project rules, persona…). */
  instructions?: string
  reasoning?: ReasoningEffort
  /** Steps (model requests) per turn for the main agent. Default 50. */
  maxSteps?: number
  /** Output cap per request. Default: the adapter's own default. */
  maxOutputTokens?: number
  /** Tokens of history to send before older tool output is clipped. Default: 60% of the model's window, at most 100k. */
  contextBudget?: number
  /** Stop a turn once it has cost this many USD (main agent and sub-agents together). */
  maxCostUsd?: number
  /** Refuse write_file over an existing file the agent has not read. Default true. */
  requireReadBeforeOverwrite?: boolean
  /** How often a step is requested again when the connection drops mid-reply. Default 2. */
  dropRetries?: number
}

export interface RunOptions {
  turnId?: string
  /** Aborting it stops the turn, like `turn.stop()`. */
  signal?: AbortSignal
  /** Called synchronously for every event: the zero-buffer alternative to iterating the turn. */
  onEvent?(ev: AgentEvent): void
  /** Label stored with the checkpoint. */
  label?: string
}

// ---------- Internals ----------

interface TurnState {
  turnId: string
  signal: AbortSignal
  emit(ev: AgentEvent): void
  total: Usage
  costKnown: boolean
  checkpointId?: string
  changed: Set<string>
  taskSeq: number
  subLimit: <T>(job: () => Promise<T>) => Promise<T>
  budgetHit: boolean
  /** Context added by turnStart hooks. */
  hookContext?: string
}

interface AgentSpec {
  id: string
  model: ModelAdapter
  system: string
  history: Message[]
  tools: Map<string, Tool>
  schemas: ToolSchema[]
  maxSteps: number
  maxOutputTokens?: number
  reasoning?: ReasoningEffort
  versions: FileVersions
  lead: boolean
}

interface AgentOutcome {
  text: string
  messages: Message[]
  stopReason: StopReason
}

const SUB_TOOLS_EXCLUDED = new Set(['task', 'todo_write'])
const DROP_WAITS = [1500, 5000, 12000]

/** True when the connection died while a reply was arriving (as opposed to an error the provider sent). */
export function isDroppedConnection(e: any): boolean {
  if (!e || e instanceof ModelError || isAbort(e)) return false
  const code = String(e.cause?.code || e.code || '')
  return (e instanceof TypeError && /terminated|fetch failed|network/i.test(e.message)) || /^(ECONNRESET|EPIPE|ETIMEDOUT|ECONNABORTED|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)$/.test(code)
}

/** Light schema check (required keys, top-level types, enums) with safe coercion of "12" → 12 and "true" → true. */
export function checkArgs(schema: any, args: any): { args: any; error?: string } {
  if (!schema || schema.type !== 'object') return { args }
  if (args === undefined || args === null) args = {}
  if (typeof args !== 'object' || Array.isArray(args)) return { args, error: 'Arguments must be a JSON object.' }
  let out = args
  const set = (k: string, v: any) => {
    if (out === args) out = { ...args }
    out[k] = v
  }
  for (const k of schema.required ?? []) if (args[k] === undefined || args[k] === null) return { args, error: `Missing required argument "${k}".` }
  for (const [k, prop] of Object.entries<any>(schema.properties ?? {})) {
    const v = args[k]
    if (v === undefined || v === null || !prop || typeof prop !== 'object') continue
    const t = prop.type
    if (typeof t === 'string') {
      if (t === 'string' && typeof v !== 'string') {
        if (typeof v === 'number' || typeof v === 'boolean') set(k, String(v))
        else return { args, error: `Argument "${k}" must be a string.` }
      } else if ((t === 'number' || t === 'integer') && typeof v !== 'number') {
        const n = typeof v === 'string' && v.trim() ? Number(v) : NaN
        if (Number.isFinite(n)) set(k, n)
        else return { args, error: `Argument "${k}" must be a number.` }
      } else if (t === 'boolean' && typeof v !== 'boolean') {
        if (v === 'true' || v === 'false') set(k, v === 'true')
        else return { args, error: `Argument "${k}" must be true or false.` }
      } else if (t === 'array' && !Array.isArray(v)) return { args, error: `Argument "${k}" must be an array.` }
      else if (t === 'object' && (typeof v !== 'object' || Array.isArray(v))) return { args, error: `Argument "${k}" must be an object.` }
    }
    if (Array.isArray(prop.enum) && !prop.enum.includes(out[k])) return { args, error: `Argument "${k}" must be one of: ${prop.enum.join(', ')}.` }
  }
  return { args: out }
}

/** Resolves symlinks in the deepest existing part of `abs`, so confinement checks see the real location. */
async function realLocation(abs: string): Promise<string> {
  let probe = abs
  const rest: string[] = []
  for (;;) {
    try {
      const real = await fs.promises.realpath(probe)
      return rest.length ? path.join(real, ...rest.reverse()) : real
    } catch {
      const up = path.dirname(probe)
      if (up === probe) return abs
      rest.push(path.basename(probe))
      probe = up
    }
  }
}

function addUsage(total: Usage, u: Usage) {
  total.input += u.input
  total.output += u.output
  total.cacheRead += u.cacheRead
  total.cacheWrite += u.cacheWrite
  if (u.cost !== undefined) total.cost = (total.cost ?? 0) + u.cost
}

function priceOf(model: ModelAdapter, ev: Extract<ModelEvent, { type: 'usage' }>): number | undefined {
  if (typeof ev.cost === 'number') return ev.cost
  const p = model.pricing
  if (!p) return undefined
  return (ev.input * p.input + ev.output * p.output + (ev.cacheRead ?? 0) * (p.cacheRead ?? p.input * 0.1) + (ev.cacheWrite ?? 0) * (p.cacheWrite ?? p.input * 1.25)) / 1e6
}

const ASK_MORE = 'Ask the user what they would like instead, or try a different approach.'

// ---------- Runtime ----------

/**
 * A headless agent runtime. One instance per workspace; turns may run concurrently and share the
 * file leases, so concurrent agents never write the same file at once.
 */
export class AgentRuntime {
  readonly workspace: string
  readonly policy: PermissionPolicy
  readonly checkpoints?: CheckpointStore
  readonly locks = new FileLocks()
  readonly grants = new Grants()
  /** What the main agent has seen of each file, across turns (for stale-write detection). */
  readonly versions = new FileVersions()
  private readonly opts: RuntimeOptions
  private readonly hooks: HookRunner
  private readonly baseTools: Tool[]
  private readonly readTools: Tool[]
  private readonly running = new Set<Turn>()
  private lastCheckpoint?: string

  constructor(options: RuntimeOptions) {
    if (!options?.model) throw new Error('AgentRuntime needs a model adapter.')
    if (!options.workspace) throw new Error('AgentRuntime needs a workspace folder.')
    this.opts = options
    this.workspace = realDir(options.workspace)
    this.policy = options.policy instanceof PermissionPolicy ? options.policy : new PermissionPolicy(options.policy, this.workspace)
    const cp = options.checkpoints ?? true
    this.checkpoints = cp === false ? undefined : cp instanceof CheckpointStore ? cp : new CheckpointStore(cp === true ? {} : cp)
    const toolOpts = options.tools === false ? undefined : (options.tools ?? {})
    this.baseTools = [...(toolOpts ? builtinTools(toolOpts) : []), ...(options.extraTools ?? [])]
    this.readTools = [...(toolOpts ? builtinTools({ ...toolOpts, readOnly: true }) : []), ...(options.extraTools ?? []).filter((t) => t.kind === 'read')]
    this.hooks = new HookRunner(options.hooks, { shell: toolOpts?.shell, cwd: this.workspace, env: toolOpts?.env })
    const names = new Set<string>()
    for (const t of this.baseTools) {
      if (names.has(t.name)) throw new Error(`Two tools are named "${t.name}".`)
      names.add(t.name)
    }
  }

  /** The checkpoint of the most recent turn that changed files. */
  get lastCheckpointId(): string | undefined {
    return this.lastCheckpoint
  }

  /**
   * Starts a turn. `input` is the new user message, or the whole conversation ending with a user
   * message. Append `result.messages` to your history to continue the conversation.
   */
  run(input: string | Message | Message[], options: RunOptions = {}): Turn {
    const controller = new AbortController()
    const turnId = options.turnId ?? newId('turn_')
    const turn = new Turn(turnId, controller)
    const external = options.signal
    const onExternal = () => turn.stop('aborted')
    if (external?.aborted) controller.abort()
    else external?.addEventListener('abort', onExternal, { once: true })
    this.running.add(turn)
    const history: Message[] = typeof input === 'string' ? [{ role: 'user', parts: [{ type: 'text', text: input }] }] : Array.isArray(input) ? input : [input]
    // Start on the next macrotask so callers can attach `for await` first.
    setImmediate(() => {
      this.execute(turn, controller.signal, history, options)
        .then(
          (r) => turn.finish(r),
          (e) => {
            const error = errorMessage(e)
            turn.emit({ type: 'error', error })
            turn.finish({ turnId, text: '', messages: [], stopReason: 'error', error, changedFiles: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })
          }
        )
        .finally(() => {
          external?.removeEventListener('abort', onExternal)
          this.running.delete(turn)
        })
    })
    return turn
  }

  /** Undoes a turn: every file it changed goes back to how it was. Files changed since are reported, not overwritten. */
  async undo(checkpointId: string, options: { force?: boolean } = {}): Promise<RestoreResult> {
    if (!this.checkpoints) throw new Error('Checkpoints are turned off for this runtime.')
    const r = await this.checkpoints.restore(checkpointId, options)
    // The agent's knowledge of these files is out of date now.
    for (const p of [...r.restored]) this.versions.forget(p)
    return r
  }

  /** Undoes the most recent turn that changed files. */
  async undoLast(options: { force?: boolean } = {}): Promise<RestoreResult & { checkpointId: string }> {
    if (!this.lastCheckpoint) throw new Error('No turn has changed files yet.')
    const id = this.lastCheckpoint
    const r = await this.undo(id, options)
    this.lastCheckpoint = undefined
    return { ...r, checkpointId: id }
  }

  /** Stops every running turn and waits for them to settle. Does not close the MCP hub you passed in. */
  async close() {
    const turns = [...this.running]
    for (const t of turns) t.stop('closed')
    await Promise.all(turns.map((t) => t.result))
  }

  // ---------- Turn ----------

  private async execute(turn: Turn, signal: AbortSignal, input: Message[], options: RunOptions): Promise<TurnResult> {
    const emit = (ev: AgentEvent) => {
      try {
        options.onEvent?.(ev)
      } catch {}
      turn.emit(ev)
    }
    const st: TurnState = {
      turnId: turn.id,
      signal,
      emit,
      total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      costKnown: true,
      changed: new Set(),
      taskSeq: 0,
      subLimit: limiter(Math.max(1, Math.min(16, (this.opts.subagents || {}).maxParallel ?? 3))),
      budgetHit: false
    }
    emit({ type: 'turn_start', turnId: turn.id })
    let outcome: AgentOutcome = { text: '', messages: [], stopReason: 'end' }
    let error: string | undefined
    const recording = !!this.checkpoints && this.policy.mode !== 'plan'
    if (recording) {
      st.checkpointId = turn.id
      this.checkpoints!.begin(turn.id, options.label)
    }
    try {
      if (this.hooks.has('turnStart')) {
        const r = await this.runHooks(st, 'turnStart', {})
        if (r.context) st.hookContext = r.context
      }
      const history = normalizeHistory(input)
      if (!history.length || history[history.length - 1].role !== 'user') throw new Error('The conversation must end with a user message.')
      const tools = this.mainTools(st)
      outcome = await this.runAgent(st, {
        id: 'main',
        model: this.opts.model,
        system: this.systemPrompt(st, tools),
        history,
        tools: new Map(tools.map((t) => [t.name, t])),
        schemas: tools.map(schemaOf),
        maxSteps: Math.max(1, this.opts.maxSteps ?? 50),
        maxOutputTokens: this.opts.maxOutputTokens,
        reasoning: this.opts.reasoning,
        versions: this.versions,
        lead: true
      })
    } catch (e) {
      if (signal.aborted || isAbort(e)) outcome.stopReason = 'aborted'
      else {
        outcome.stopReason = 'error'
        error = errorMessage(e)
        emit({ type: 'error', error })
      }
    } finally {
      this.locks.releaseAll(owner(turn.id, 'main'))
    }
    let checkpointId: string | undefined
    if (recording) {
      const info = await this.checkpoints!.end(turn.id).catch(() => null)
      if (info) {
        checkpointId = info.id
        this.lastCheckpoint = info.id
      }
    }
    if (this.hooks.has('turnEnd')) await this.runHooks(st, 'turnEnd', { result: outcome.text, isError: !!error }, new AbortController().signal).catch(() => {})
    const result: TurnResult = {
      turnId: turn.id,
      text: outcome.text,
      messages: outcome.messages,
      stopReason: signal.aborted ? 'aborted' : outcome.stopReason,
      error,
      checkpointId,
      changedFiles: [...st.changed],
      usage: { ...st.total, cost: st.costKnown ? st.total.cost : undefined }
    }
    emit({ type: 'turn_end', result })
    return result
  }

  private mainTools(st: TurnState): Tool[] {
    const plan = this.policy.mode === 'plan'
    const tools = [...(plan ? this.readTools : this.baseTools)]
    if (this.opts.todos !== false) tools.push(todoTool(st))
    if (this.opts.subagents !== false) tools.push(this.taskTool(st))
    if (this.opts.mcp) tools.push(...this.opts.mcp.tools())
    return tools
  }

  private systemPrompt(st: TurnState, tools: Tool[]): string {
    const names = tools.map((t) => t.name)
    let p: string
    if (typeof this.opts.systemPrompt === 'function') p = this.opts.systemPrompt({ workspace: this.workspace, tools: names })
    else if (typeof this.opts.systemPrompt === 'string') p = this.opts.systemPrompt
    else {
      const shell = this.opts.tools === false ? undefined : (this.opts.tools?.shell ?? defaultShell())
      p = `<environment>
Workspace: ${this.workspace}
Platform: ${os.platform()} ${os.release()} (${os.arch()})${shell && names.includes('run_command') ? `\nShell for run_command: ${describeShell(shell)}` : ''}
Date: ${new Date().toISOString().slice(0, 10)}
</environment>

<how_to_work>
- Understand before changing: explore with list_dir, glob, grep and read_file. Find the spot with grep, then read around it with offset/limit rather than reading whole large files.
- Change existing files with edit_file (exact, unique old_string); create files with write_file. Read a file before you overwrite it.
- Keep changes focused on the request and match the existing style.
- After changing code, verify it: build, run the tests or linters when the project has them, and fix what fails.
- Use paths relative to the workspace. Commands must be non-interactive.
- Older tool output may be shortened to save context; run the tool again if you need it.
- Finish with a short summary of what changed. Do not paste whole files back.
</how_to_work>`
      if (this.policy.mode === 'plan') p += '\n\n<plan_mode>Plan mode is on: read and research only, no edits or commands. Investigate, then present a clear step-by-step plan.</plan_mode>'
      if (names.includes('task'))
        p += `\n\n<sub_agents>For broad research or work that splits into independent parts, call the task tool several times in one response: the sub-agents run in parallel and each returns a short report. Give each one complete, self-contained instructions (they cannot see this conversation).${this.workersAllowed() ? ' Workers may edit files: give each worker its own files; two agents cannot edit the same file at once.' : ''} Do small jobs yourself.</sub_agents>`
    }
    const mcp = this.opts.mcp?.promptBlock()
    if (mcp) p += `\n\n${mcp}`
    if (this.opts.instructions?.trim()) p += `\n\n${this.opts.instructions.trim()}`
    if (st.hookContext) p += `\n\n<session_hooks>\n${st.hookContext}\n</session_hooks>`
    return p
  }

  private workersAllowed() {
    const s = this.opts.subagents
    return s !== false && (s?.workers ?? true) && this.policy.mode !== 'plan'
  }

  private budgetFor(model: ModelAdapter): number {
    if (this.opts.contextBudget) return Math.max(8_000, this.opts.contextBudget)
    const window = model.contextWindow || 128_000
    return Math.max(8_000, Math.min(Math.floor(window * 0.6), 100_000))
  }

  private async runHooks(st: TurnState, event: HookEvent, extra: { agent?: string; tool?: string; args?: any; result?: string; isError?: boolean }, signal = st.signal) {
    const r = await this.hooks.run({ event, turnId: st.turnId, workspace: this.workspace, ...extra }, signal)
    for (const l of r.log) st.emit({ type: 'hook', event: l.event, name: l.name, ok: l.ok, message: l.message })
    return r
  }

  // ---------- Agent loop ----------

  private async runAgent(st: TurnState, a: AgentSpec): Promise<AgentOutcome> {
    const produced: Message[] = []
    let history = a.history
    let text = ''
    const budget = this.budgetFor(a.model)
    const agentOwner = owner(st.turnId, a.id)
    const maxDrops = Math.max(0, Math.min(this.opts.dropRetries ?? 2, DROP_WAITS.length))

    for (let step = 0; step < a.maxSteps; step++) {
      if (st.signal.aborted) return { text, messages: produced, stopReason: 'aborted' }
      st.emit({ type: 'step_start', agent: a.id, step })
      history = fitHistory(history, budget)

      let parts: Part[] = []
      let stopReason: string | undefined
      let stepText = ''
      for (let attempt = 0; ; attempt++) {
        parts = []
        stopReason = undefined
        stepText = ''
        let thinking: Extract<Part, { type: 'thinking' }> | undefined
        let textPart: Extract<Part, { type: 'text' }> | undefined
        let sawTool = false
        try {
          for await (const ev of a.model.stream({ system: a.system, messages: history, tools: a.schemas, maxTokens: a.maxOutputTokens, reasoning: a.reasoning, signal: st.signal, cacheKey: st.turnId })) {
            switch (ev.type) {
              case 'text':
                if (!ev.text) break
                if (!textPart) {
                  textPart = { type: 'text', text: '' }
                  parts.push(textPart)
                  thinking = undefined
                }
                textPart.text += ev.text
                stepText += ev.text
                st.emit({ type: 'text', agent: a.id, text: ev.text })
                break
              case 'thinking':
                if (!thinking) {
                  thinking = { type: 'thinking', text: '' }
                  parts.push(thinking)
                  textPart = undefined
                }
                thinking.text += ev.text
                if (ev.text) st.emit({ type: 'thinking', agent: a.id, text: ev.text })
                break
              case 'thinking_done':
                if (!thinking) parts.push((thinking = { type: 'thinking', text: '' }))
                if (ev.signature) thinking.signature = ev.signature
                if (ev.redacted) thinking.redacted = ev.redacted
                thinking = undefined
                break
              case 'tool_call':
                sawTool = true
                parts.push({ type: 'tool_call', id: ev.id || newId('call_'), name: ev.name, args: ev.args })
                textPart = undefined
                thinking = undefined
                break
              case 'usage': {
                const cost = priceOf(a.model, ev)
                if (cost === undefined) st.costKnown = false
                const u: Usage = { input: ev.input || 0, output: ev.output || 0, cacheRead: ev.cacheRead || 0, cacheWrite: ev.cacheWrite || 0, cost }
                addUsage(st.total, u)
                st.emit({ type: 'usage', agent: a.id, usage: u, total: { ...st.total } })
                break
              }
              case 'done':
                stopReason = ev.stopReason
                break
            }
          }
          break
        } catch (e) {
          if (st.signal.aborted) {
            // Keep what was said before the stop, so the conversation can carry on from it.
            const kept = parts.filter((p) => p.type === 'text' && p.text)
            if (kept.length) produced.push({ role: 'assistant', parts: kept })
            return { text: stepText || text, messages: produced, stopReason: 'aborted' }
          }
          // Tools run only after the whole reply is in, so asking again can never run anything twice.
          if (!isDroppedConnection(e) || attempt >= maxDrops || sawTool) throw e
          st.emit({ type: 'step_retry', agent: a.id, step, attempt: attempt + 1 })
          await pause(DROP_WAITS[attempt], st.signal)
        }
      }

      // Thinking alone cannot be replayed (some APIs reject an empty assistant turn).
      const assistant: Message = { role: 'assistant', parts }
      const calls = parts.filter((p): p is Extract<Part, { type: 'tool_call' }> => p.type === 'tool_call')
      if (stepText) text = stepText
      if (stopReason === 'refusal') {
        if (parts.some((p) => p.type !== 'thinking')) produced.push(assistant)
        return { text, messages: produced, stopReason: 'refusal' }
      }
      if (!calls.length) {
        if (parts.some((p) => p.type !== 'thinking')) produced.push(assistant)
        const cut = stopReason === 'max_tokens' || stopReason === 'length' || stopReason === 'MAX_TOKENS'
        if (cut) st.emit({ type: 'notice', agent: a.id, text: 'The reply hit the output token limit.' })
        return { text, messages: produced, stopReason: cut ? 'max_tokens' : 'end' }
      }

      // A reply cut off at the output cap may carry a truncated tool call that still parses: never run it.
      const truncated = stopReason === 'max_tokens' || stopReason === 'length' || stopReason === 'MAX_TOKENS'
      const results = truncated
        ? calls.map(
            (c): Part => ({ type: 'tool_result', id: c.id, name: c.name, content: 'Not run: your reply hit the output token limit, so this call may be incomplete. Send it again with smaller arguments (split big files into several edits).', isError: true })
          )
        : await this.runCalls(st, a, calls)
      if (a.lead) this.locks.releaseAll(agentOwner)
      const toolMsg: Message = { role: 'user', parts: results }
      history = [...history, assistant, toolMsg]
      produced.push(assistant, toolMsg)

      if (st.signal.aborted) return { text, messages: produced, stopReason: 'aborted' }
      if (this.opts.maxCostUsd && (st.total.cost ?? 0) >= this.opts.maxCostUsd) {
        if (!st.budgetHit) st.emit({ type: 'notice', agent: a.id, text: `Stopped: this turn has cost about $${(st.total.cost ?? 0).toFixed(2)}, reaching the $${this.opts.maxCostUsd.toFixed(2)} cap.` })
        st.budgetHit = true
        return { text, messages: produced, stopReason: 'budget' }
      }
    }
    st.emit({ type: 'notice', agent: a.id, text: `Stopped after ${a.maxSteps} steps.` })
    return { text, messages: produced, stopReason: 'max_steps' }
  }

  /**
   * Runs one step's tool calls. Sub-agent tasks start at once (up to the parallel limit); consecutive
   * read-only calls run together; everything else runs in order. Results keep the call order.
   */
  private async runCalls(st: TurnState, a: AgentSpec, calls: Extract<Part, { type: 'tool_call' }>[]): Promise<Part[]> {
    const early = new Map<string, Promise<Part>>()
    for (const c of calls) if (c.name === 'task' && a.tools.has('task')) early.set(c.id, st.subLimit(() => this.runCall(st, a, c)))
    const results: Part[] = []
    let batch: Promise<Part>[] = []
    const flush = async () => {
      if (batch.length) results.push(...(await Promise.all(batch)))
      batch = []
    }
    for (const c of calls) {
      const pre = early.get(c.id)
      if (pre) {
        batch.push(pre)
        continue
      }
      const tool = a.tools.get(c.name)
      const parallel = tool ? (tool.parallel ?? tool.kind === 'read') : true
      if (parallel) batch.push(this.runCall(st, a, c))
      else {
        await flush()
        results.push(await this.runCall(st, a, c))
      }
    }
    await flush()
    return results
  }

  private async runCall(st: TurnState, a: AgentSpec, call: Extract<Part, { type: 'tool_call' }>): Promise<Part> {
    const tool = a.tools.get(call.name)
    const started = Date.now()
    const info: ToolCallInfo = { id: call.id, name: call.name, args: call.args, kind: tool?.kind ?? 'meta' }
    st.emit({ type: 'tool_call', agent: a.id, call: info })
    const finish = (out: ToolOutput): Part => {
      const content = out.content || '(no output)'
      st.emit({ type: 'tool_result', agent: a.id, id: call.id, name: call.name, content, isError: !!out.isError, ms: Date.now() - started })
      return { type: 'tool_result', id: call.id, name: call.name, content, isError: !!out.isError, images: out.images }
    }
    const refuse = (action: 'deny' | 'rejected', reason: string): Part => {
      st.emit({ type: 'tool_decision', agent: a.id, id: call.id, action, reason })
      return finish({ content: reason, isError: true })
    }
    if (st.signal.aborted) return finish({ content: '(cancelled)', isError: true })
    if (!tool) return finish({ content: `Unknown tool "${call.name}". Available: ${[...a.tools.keys()].join(', ')}.`, isError: true })
    if (call.args && typeof call.args === 'object' && '__invalid_json' in call.args)
      return finish({ content: JSON.stringify({ INVALID_JSON: String(call.args.__invalid_json).slice(0, 2000), hint: 'The arguments were not valid JSON (possibly cut off). Send the call again; split very large content into several smaller edits.' }), isError: true })
    const checked = checkArgs(tool.parameters, call.args)
    if (checked.error) return finish({ content: `${checked.error} Check the tool's schema and call it again.`, isError: true })
    const args = checked.args

    const resolve = (p: string | undefined) => (!p ? this.workspace : path.isAbsolute(p) ? path.normalize(p) : path.resolve(this.workspace, p))
    let paths: string[] = []
    try {
      paths = await Promise.all((tool.paths?.(args, { workspace: this.workspace, resolve }) ?? []).map(realLocation))
    } catch (e) {
      return finish({ content: `Error: ${errorMessage(e)}`, isError: true })
    }

    const decision = this.policy.check({ name: tool.name, kind: tool.kind, args, paths, agent: a.id }, this.grants)
    if (decision.action === 'deny') return refuse('deny', decision.reason)

    if (this.hooks.has('preToolUse')) {
      const pre = await this.runHooks(st, 'preToolUse', { agent: a.id, tool: tool.name, args })
      if (pre.blocked) return refuse('deny', pre.blocked)
    }

    if (decision.action === 'ask') {
      if (!this.opts.approve) return refuse('deny', `${decision.reason} No approver is configured, so the call was refused.`)
      st.emit({ type: 'tool_decision', agent: a.id, id: call.id, action: 'ask', reason: decision.reason })
      let answer: ApprovalAnswer
      try {
        answer = await this.opts.approve({ turnId: st.turnId, agent: a.id, call: { ...info, args }, reason: decision.reason, preview: tool.kind === 'write' ? await previewEdit(tool.name, args, paths[0]) : undefined, signal: st.signal })
      } catch (e) {
        answer = { deny: `The approval failed: ${errorMessage(e)}` }
      }
      if (st.signal.aborted) return finish({ content: '(cancelled)', isError: true })
      if (answer === 'deny' || typeof answer === 'object') return refuse('rejected', typeof answer === 'object' ? answer.deny : `The user denied this call. ${ASK_MORE}`)
      if (answer === 'always') this.grants.add(Grants.keyFor({ name: tool.name, kind: tool.kind, args }))
      st.emit({ type: 'tool_decision', agent: a.id, id: call.id, action: 'approved', reason: answer === 'always' ? 'Approved for the session.' : 'Approved.' })
    }

    const ctx: ToolContext = {
      workspace: this.workspace,
      resolve,
      signal: st.signal,
      agentId: a.id,
      emitOutput: (chunk) => st.emit({ type: 'tool_output', agent: a.id, id: call.id, chunk }),
      files: guardedFiles({
        agentId: owner(st.turnId, a.id),
        locks: this.locks,
        versions: a.versions,
        checkpoints: this.checkpoints,
        checkpointId: st.checkpointId,
        requireReadBeforeOverwrite: this.opts.requireReadBeforeOverwrite !== false,
        onChanged: (abs) => {
          st.changed.add(abs)
          st.emit({ type: 'file_changed', agent: a.id, path: abs })
        }
      })
    }
    let out: ToolOutput
    try {
      const r = await tool.run(args, ctx)
      out = typeof r === 'string' ? { content: r } : r
    } catch (e) {
      out = { content: st.signal.aborted ? '(cancelled)' : `Error: ${errorMessage(e)}`, isError: true }
    }
    if (this.hooks.has('postToolUse') && !st.signal.aborted) {
      const post = await this.runHooks(st, 'postToolUse', { agent: a.id, tool: tool.name, args, result: out.content, isError: !!out.isError })
      if (post.context) out = { ...out, content: `${out.content}\n\n${post.context}` }
    }
    return finish(out)
  }

  // ---------- Sub-agents ----------

  private taskTool(st: TurnState): Tool<{ description: string; prompt: string; agent_type?: 'explore' | 'worker' }> {
    const workers = this.workersAllowed()
    return {
      name: 'task',
      kind: 'meta',
      parallel: true,
      description:
        'Hand a self-contained job to a sub-agent, which returns a short report. Call task several times in ONE response to run independent jobs in parallel. "explore" (default) is read-only: use it for research so your own context stays small.' +
        (workers ? ' "worker" can also edit files: give each worker its own files.' : '') +
        ' Sub-agents cannot see this conversation, so include every detail they need. Do not delegate tiny jobs.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'Short label' },
          prompt: { type: 'string', description: 'Complete, self-contained instructions' },
          ...(workers ? { agent_type: { type: 'string', enum: ['explore', 'worker'], description: 'explore = read-only (default); worker = may edit files' } } : {})
        },
        required: ['description', 'prompt']
      },
      run: async (args, ctx) => {
        const kind = workers && args.agent_type === 'worker' ? 'worker' : 'explore'
        const id = `task-${++st.taskSeq}`
        const sub = this.opts.subagents || {}
        const model = sub.model ?? this.opts.model
        const tools = (kind === 'worker' ? this.baseTools : this.readTools).filter((t) => !SUB_TOOLS_EXCLUDED.has(t.name))
        const shell = this.opts.tools === false ? undefined : (this.opts.tools?.shell ?? defaultShell())
        const env = `Workspace: ${this.workspace}\nPlatform: ${os.platform()} (${os.arch()})${shell && tools.some((t) => t.name === 'run_command') ? `\nShell: ${describeShell(shell)}` : ''}`
        const system =
          kind === 'worker'
            ? `You are doing one focused implementation job handed over by a lead agent.\n${env}\nRead files before editing them and only touch the files the job is about. Another agent may be working on other files at the same time; if a file is being edited by another agent, leave it. When done, reply with a concise report (under 250 words): what you changed, file paths, anything left undone.`
            : `You are doing one read-only research job handed over by a lead agent.\n${env}\nInvestigate efficiently (grep and glob before reading whole files), then reply with a concise, self-contained report (under 400 words) with file paths and line numbers. Report facts, not plans.`
        st.emit({ type: 'subagent_start', agent: id, parent: ctx.agentId, kind, description: String(args.description || '') })
        let ok = false
        try {
          const r = await this.runAgent(st, {
            id,
            model,
            system: this.opts.instructions?.trim() ? `${system}\n\n${this.opts.instructions.trim()}` : system,
            history: [{ role: 'user', parts: [{ type: 'text', text: String(args.prompt) }] }],
            tools: new Map(tools.map((t) => [t.name, t])),
            schemas: tools.map(schemaOf),
            maxSteps: Math.max(2, Math.min(sub.maxSteps ?? 20, 200)),
            maxOutputTokens: sub.maxOutputTokens ?? (kind === 'worker' ? 16_000 : 8_000),
            reasoning: this.opts.reasoning === 'max' || this.opts.reasoning === 'high' ? 'medium' : this.opts.reasoning,
            versions: new FileVersions(),
            lead: false
          })
          ok = r.stopReason === 'end' || r.stopReason === 'max_steps'
          const report = r.text || '(the sub-agent returned no report)'
          const note = r.stopReason === 'max_steps' ? '\n(stopped at its step limit; the work may be incomplete)' : r.stopReason === 'aborted' ? '\n(cancelled)' : ''
          return { content: clipMiddle(report, sub.maxReportChars ?? 12_000, 'characters of the report cut') + note, isError: !ok }
        } finally {
          this.locks.releaseAll(owner(st.turnId, id))
          st.emit({ type: 'subagent_end', agent: id, ok })
        }
      }
    }
  }
}

const owner = (turnId: string, agent: string) => `${agent}@${turnId}`

const schemaOf = (t: Tool): ToolSchema => ({ name: t.name, description: t.description, parameters: t.parameters })

function todoTool(st: TurnState): Tool<{ todos: Todo[] }> {
  return {
    name: 'todo_write',
    kind: 'meta',
    description: 'Create or update the task list for the current job. Send the whole list each time and keep exactly one item in_progress.',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } }, required: ['content', 'status'] }
        }
      },
      required: ['todos']
    },
    async run(a, ctx) {
      const todos: Todo[] = (a.todos ?? []).map((t: any) => ({ content: String(t?.content ?? ''), status: t?.status === 'completed' || t?.status === 'in_progress' ? t.status : 'pending' }))
      st.emit({ type: 'todos', agent: ctx.agentId, todos })
      return 'Task list updated.\n' + todos.map((t) => `[${t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '~' : ' '}] ${t.content}`).join('\n')
    }
  }
}

/** Before/after for an edit, computed only when an approver will look at it. */
async function previewEdit(name: string, args: any, abs: string | undefined): Promise<ApprovalRequest['preview']> {
  if (!abs) return undefined
  try {
    let before = ''
    try {
      before = await fs.promises.readFile(abs, 'utf8')
    } catch {}
    if (name === 'write_file') return { path: abs, before, after: String(args.content ?? '') }
    if (name === 'delete_file') return { path: abs, before, after: '' }
    if (name === 'edit_file') return { path: abs, before, after: applyEdit(before, String(args.old_string ?? ''), String(args.new_string ?? ''), !!args.replace_all).text }
  } catch {}
  return undefined
}
