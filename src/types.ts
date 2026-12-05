/**
 * Core types shared by the runtime, its tools and model adapters.
 *
 * The conversation format is provider-neutral: assistant messages hold text, thinking and tool calls;
 * user messages hold text, images and tool results. Adapters translate it to and from each API.
 */

export interface ImageData {
  /** MIME type, e.g. image/png. */
  mime: string
  /** Base64-encoded bytes (no data: prefix). */
  data: string
}

export type Part =
  | { type: 'text'; text: string }
  | { type: 'image'; mime: string; data: string }
  | { type: 'thinking'; text: string; signature?: string; redacted?: string }
  | { type: 'tool_call'; id: string; name: string; args: any }
  | { type: 'tool_result'; id: string; name: string; content: string; isError?: boolean; images?: ImageData[] }

export interface Message {
  role: 'user' | 'assistant'
  parts: Part[]
}

/** JSON-Schema tool description sent to the model. */
export interface ToolSchema {
  name: string
  description: string
  parameters: Record<string, any>
}

export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'max'

// ---------- Model adapters ----------

export interface ModelRequest {
  system: string
  messages: Message[]
  tools: ToolSchema[]
  /** Output cap for this request. Adapters fall back to their own default when unset. */
  maxTokens?: number
  reasoning?: ReasoningEffort
  signal: AbortSignal
  /** Stable per-conversation key: lets prefix caches route repeat requests to the same shard. */
  cacheKey?: string
}

export type ModelEvent =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'thinking_done'; signature?: string; redacted?: string }
  | { type: 'tool_call'; id: string; name: string; args: any }
  | { type: 'usage'; input: number; output: number; cacheRead?: number; cacheWrite?: number; /** USD, when the provider reports it. */ cost?: number }
  | { type: 'done'; stopReason?: string }

/**
 * Anything that can stream a model reply. Bring your own, or use `anthropic()` / `openaiCompatible()`.
 *
 * Usage convention: `input` counts uncached prompt tokens only; tokens read from or written to a
 * prompt cache go in `cacheRead` / `cacheWrite`. Emit `done` last; throw ModelError for errors the
 * provider sent on purpose so they are not retried as dropped connections.
 */
export interface ModelAdapter {
  /** Human-readable id, e.g. "anthropic:claude-opus-5-5". Used in events and sub-agent reports. */
  readonly id: string
  /** Context window in tokens, used to budget history. Defaults to 128k when unknown. */
  readonly contextWindow?: number
  /** USD per 1M tokens, used for cost caps when the provider does not report cost itself. */
  readonly pricing?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
  stream(req: ModelRequest): AsyncIterable<ModelEvent>
}

/** Thrown by adapters for errors the provider sent on purpose (never retried as a dropped connection). */
export class ModelError extends Error {
  override name = 'ModelError'
  constructor(
    message: string,
    public readonly status?: number
  ) {
    super(message)
  }
}

// ---------- Usage ----------

export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** USD, reported by the provider or computed from adapter pricing. Undefined when neither is known. */
  cost?: number
}

// ---------- Tools ----------

/**
 * What a tool does, for the permission policy:
 * - read:    only reads (files, search). Safe to run in parallel.
 * - write:   modifies files; must report the paths it writes via `paths()`.
 * - exec:    runs processes.
 * - network: talks to the network.
 * - mcp:     an MCP server tool (side effects unknown).
 * - meta:    the runtime's own bookkeeping (todo list, sub-agents, MCP lookups).
 */
export type ToolKind = 'read' | 'write' | 'exec' | 'network' | 'mcp' | 'meta'

export interface ToolOutput {
  content: string
  images?: ImageData[]
  isError?: boolean
}

export interface Tool<A = any> extends ToolSchema {
  kind: ToolKind
  /**
   * Absolute paths this call reads (kind "read"), writes (kind "write") or works in (kind "exec": its
   * cwd). Used for workspace confinement and protected-path checks. Resolve relative paths with
   * `ctx.resolve()`.
   */
  paths?(args: A, ctx: ToolPathContext): string[]
  /** Read-only tools that may run concurrently with each other. Defaults to true for kind "read". */
  parallel?: boolean
  run(args: A, ctx: ToolContext): Promise<ToolOutput | string>
}

export interface ToolPathContext {
  workspace: string
  resolve(p: string | undefined): string
}

export interface ToolContext extends ToolPathContext {
  signal: AbortSignal
  /** Which agent is calling: "main", or a sub-agent id like "task-2". */
  agentId: string
  /** Stream partial output (e.g. a running command's log) to `tool_output` events. */
  emitOutput(chunk: string): void
  /**
   * Guarded file access for write tools: confinement already checked by the policy, plus a lease
   * (no two agents write the same file at once), the per-file mutex, stale-read detection and a
   * checkpoint snapshot before the first change. Custom write tools should use these too.
   */
  files: GuardedFiles
}

export interface GuardedFiles {
  read(abs: string): Promise<Buffer>
  readText(abs: string): Promise<string>
  write(abs: string, data: string | Uint8Array): Promise<void>
  /** Read-modify-write under one lock: `edit` gets the current text and returns the new text (or throws). */
  update(abs: string, edit: (current: string) => string): Promise<void>
  remove(abs: string): Promise<void>
  /** Record that the agent has seen the current contents (for stale-write detection). */
  markSeen(abs: string): Promise<void>
}

// ---------- Agent events ----------

export interface ToolCallInfo {
  id: string
  name: string
  args: any
  kind: ToolKind
}

export type PermissionAction = 'allow' | 'ask' | 'deny'

export type AgentEvent =
  | { type: 'turn_start'; turnId: string }
  | { type: 'step_start'; agent: string; step: number }
  /** The connection dropped mid-reply and the step is being requested again: discard this step's text and thinking. */
  | { type: 'step_retry'; agent: string; step: number; attempt: number }
  | { type: 'text'; agent: string; text: string }
  | { type: 'thinking'; agent: string; text: string }
  | { type: 'tool_call'; agent: string; call: ToolCallInfo }
  | { type: 'tool_decision'; agent: string; id: string; action: PermissionAction | 'approved' | 'rejected'; reason: string }
  | { type: 'tool_output'; agent: string; id: string; chunk: string }
  | { type: 'tool_result'; agent: string; id: string; name: string; content: string; isError: boolean; ms: number }
  | { type: 'file_changed'; agent: string; path: string }
  | { type: 'todos'; agent: string; todos: Todo[] }
  | { type: 'usage'; agent: string; usage: Usage; total: Usage }
  | { type: 'subagent_start'; agent: string; parent: string; kind: 'explore' | 'worker'; description: string }
  | { type: 'subagent_end'; agent: string; ok: boolean }
  | { type: 'hook'; event: HookEvent; name: string; ok: boolean; message: string }
  | { type: 'notice'; agent: string; text: string }
  | { type: 'error'; error: string }
  | { type: 'turn_end'; result: TurnResult }

export interface Todo {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

/**
 * - end:        the model finished.
 * - max_tokens: the final reply hit the output cap.
 * - max_steps:  the step limit was reached.
 * - budget:     the turn's cost cap was reached.
 * - aborted:    `turn.stop()` or the caller's signal.
 * - refusal:    the model declined.
 * - error:      see `error`.
 */
export type StopReason = 'end' | 'max_tokens' | 'max_steps' | 'budget' | 'aborted' | 'refusal' | 'error'

export interface TurnResult {
  turnId: string
  /** The final assistant text of the turn. */
  text: string
  /** Messages produced by this turn (assistant replies and tool results), to append to your history. */
  messages: Message[]
  stopReason: StopReason
  error?: string
  /** Set when the turn changed files and checkpoints are on: pass it to `runtime.undo()`. */
  checkpointId?: string
  changedFiles: string[]
  usage: Usage
}

// ---------- Hooks ----------

export type HookEvent = 'turnStart' | 'preToolUse' | 'postToolUse' | 'turnEnd'

export interface HookPayload {
  event: HookEvent
  turnId: string
  agent?: string
  tool?: string
  args?: any
  result?: string
  isError?: boolean
  workspace: string
}

export interface HookResult {
  /** preToolUse: cancel the call; the text is handed to the model as the tool's result. */
  block?: string
  /** Extra context for the model (turnStart: added to the system prompt; postToolUse: appended to the result). */
  context?: string
}

interface HookBase {
  event: HookEvent
  /** Tool filter for tool events: "*", a comma list ("write_file,edit_file") or /regex/. Default "*". */
  match?: string
  name?: string
}

/** An in-process hook: no process spawn, the fastest kind. */
export interface FunctionHook extends HookBase {
  run(payload: HookPayload, signal: AbortSignal): HookResult | void | Promise<HookResult | void>
}

/**
 * A shell hook in the Claude Code style: gets the payload as JSON on stdin; stdout becomes context.
 * With `block: true`, a non-zero exit on preToolUse cancels the call.
 */
export interface CommandHook extends HookBase {
  command: string
  block?: boolean
  timeoutMs?: number
}

export type Hook = FunctionHook | CommandHook
