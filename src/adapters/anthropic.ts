import type { Message, ModelAdapter, ModelEvent, ModelRequest, ReasoningEffort } from '../types.js'
import { ModelError } from '../types.js'

/**
 * Claude through the official Anthropic SDK (`@anthropic-ai/sdk`, an optional peer dependency).
 *
 * - Streams with adaptive thinking by default (readable summaries via `display: "summarized"`) and
 *   maps the runtime's reasoning level to `output_config.effort`.
 * - Marks prompt-cache breakpoints on the tool list, the system prompt and the last two messages, so
 *   each agent step re-reads the conversation from cache.
 * - Streams tool input eagerly and parses it strictly: unparseable input reaches the runtime as
 *   invalid JSON, which answers the model with an error instead of running the tool.
 */
export interface AnthropicOptions {
  model: string
  /** Defaults to the SDK's own lookup (ANTHROPIC_API_KEY, or a signed-in profile). */
  apiKey?: string
  baseURL?: string
  /** An existing SDK client; when given, apiKey and baseURL are ignored. */
  client?: any
  /** Default output cap per request. Default 64000. */
  maxTokens?: number
  /** Context window in tokens, for history budgeting. Default 1,000,000. */
  contextWindow?: number
  /**
   * "adaptive" (default) for current models; `{ budgetTokens }` for older models that take a fixed
   * thinking budget; "omit" to send no thinking parameter.
   */
  thinking?: 'adaptive' | 'omit' | { budgetTokens: number }
  /** How thinking is shown: "summarized" (default) streams a readable summary. */
  thinkingDisplay?: 'summarized' | 'omitted'
  /** Send output_config.effort from the reasoning level. Default true. */
  effort?: boolean
  /** Prompt caching breakpoints. Default true. */
  promptCaching?: boolean
  /**
   * Server-side refusal fallback: on a policy decline the API re-runs the request on a fallback model
   * inside the same call. "default" lets the API pick by refusal category. Default "default" on the
   * Claude API itself; off when `baseURL` points elsewhere (proxies and gateways may reject it).
   */
  fallbacks?: 'default' | { model: string }[] | false
  /** Stream tool input as it is generated. Default true on the Claude API, off behind a custom baseURL. */
  eagerToolInput?: boolean
  /** Extra request headers. */
  headers?: Record<string, string>
  /** USD per 1M tokens, for cost caps. */
  pricing?: ModelAdapter['pricing']
}

const EPHEMERAL = { type: 'ephemeral' } as const
const CACHEABLE = new Set(['text', 'image', 'tool_result', 'tool_use', 'document'])

let sdkModule: Promise<any> | undefined
const loadSdk = () =>
  (sdkModule ??= import('@anthropic-ai/sdk').catch((e) => {
    sdkModule = undefined
    throw new ModelError(`The Anthropic adapter needs the "@anthropic-ai/sdk" package: npm install @anthropic-ai/sdk (${e?.message || e})`)
  }))

function toAnthropic(messages: Message[]): any[] {
  const out: any[] = []
  for (const m of messages) {
    const content: any[] = []
    for (const p of m.parts) {
      switch (p.type) {
        case 'text':
          if (p.text) content.push({ type: 'text', text: p.text })
          break
        case 'image':
          content.push({ type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } })
          break
        case 'thinking':
          // Thinking goes back unchanged, and only with the signature that proves where it came from.
          if (p.redacted) content.push({ type: 'redacted_thinking', data: p.redacted })
          else if (p.signature) content.push({ type: 'thinking', thinking: p.text, signature: p.signature })
          break
        case 'tool_call':
          content.push({ type: 'tool_use', id: p.id, name: p.name, input: p.args ?? {} })
          break
        case 'tool_result': {
          const body = p.images?.length
            ? [{ type: 'text', text: p.content || '(no output)' }, ...p.images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.data } }))]
            : p.content || '(no output)'
          content.push({ type: 'tool_result', tool_use_id: p.id, content: body, is_error: !!p.isError })
          break
        }
      }
    }
    if (!content.length) continue
    const prev = out[out.length - 1]
    if (prev && prev.role === m.role) prev.content.push(...content)
    else out.push({ role: m.role, content })
  }
  return out
}

function markLast(content: any[]): boolean {
  for (let i = content.length - 1; i >= 0; i--) {
    if (CACHEABLE.has(content[i]?.type)) {
      content[i] = { ...content[i], cache_control: EPHEMERAL }
      return true
    }
  }
  return false
}

/** Up to 4 breakpoints: tools, system, the newest message, and the user message before it. */
function cacheBreakpoints(params: any) {
  if (params.tools?.length) params.tools[params.tools.length - 1] = { ...params.tools[params.tools.length - 1], cache_control: EPHEMERAL }
  if (typeof params.system === 'string' && params.system) params.system = [{ type: 'text', text: params.system, cache_control: EPHEMERAL }]
  let marks = 0
  for (let i = params.messages.length - 1; i >= 0 && marks < 2; i--) {
    if (marks === 1 && params.messages[i].role !== 'user') continue
    if (markLast(params.messages[i].content)) marks++
  }
}

const EFFORT: Record<ReasoningEffort, string> = { off: 'low', low: 'low', medium: 'medium', high: 'high', max: 'max' }

export function anthropic(options: AnthropicOptions): ModelAdapter {
  const custom = !!options.baseURL
  const fallbacks = options.fallbacks ?? (custom ? false : 'default')
  const eager = options.eagerToolInput ?? !custom
  let client: Promise<any> | undefined
  const getClient = () =>
    (client ??= options.client
      ? Promise.resolve(options.client)
      : loadSdk().then((m) => {
          const Anthropic = m.default ?? m.Anthropic
          return new Anthropic({ ...(options.apiKey ? { apiKey: options.apiKey } : {}), ...(options.baseURL ? { baseURL: options.baseURL } : {}), defaultHeaders: options.headers, maxRetries: 2 })
        }))

  return {
    id: `anthropic:${options.model}`,
    contextWindow: options.contextWindow ?? 1_000_000,
    pricing: options.pricing,
    async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
      const c = await getClient()
      const params: any = {
        model: options.model,
        max_tokens: req.maxTokens ?? options.maxTokens ?? 64_000,
        messages: toAnthropic(req.messages),
        stream: true
      }
      if (req.system) params.system = req.system
      if (req.tools.length) params.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters, ...(eager ? { eager_input_streaming: true } : {}) }))
      const thinking = options.thinking ?? 'adaptive'
      const reasoning = req.reasoning
      if (thinking === 'adaptive') {
        // Current models think adaptively; "off" lowers effort instead of disabling thinking (rejected on several models).
        if (reasoning !== 'off') params.thinking = { type: 'adaptive', display: options.thinkingDisplay ?? 'summarized' }
      } else if (typeof thinking === 'object' && reasoning !== 'off') {
        params.thinking = { type: 'enabled', budget_tokens: Math.max(1024, Math.min(thinking.budgetTokens, params.max_tokens - 1024)) }
      }
      if (options.effort !== false && reasoning && thinking !== 'omit' && typeof thinking !== 'object') params.output_config = { effort: EFFORT[reasoning] }
      if (options.promptCaching !== false) cacheBreakpoints(params)

      let stream: AsyncIterable<any>
      try {
        stream = fallbacks
          ? await c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks }, { signal: req.signal })
          : await c.messages.create(params, { signal: req.signal })
      } catch (e: any) {
        throw toError(e)
      }

      const blocks = new Map<number, { type: string; id?: string; name?: string; json: string; sig?: string; data?: string }>()
      let input = 0
      let cacheRead = 0
      let cacheWrite = 0
      let output = 0
      let stopReason: string | undefined
      try {
        for await (const ev of stream) {
          switch (ev.type) {
            case 'message_start': {
              const u = ev.message?.usage ?? {}
              input = u.input_tokens ?? 0
              cacheWrite = u.cache_creation_input_tokens ?? 0
              cacheRead = u.cache_read_input_tokens ?? 0
              if (u.output_tokens) output = u.output_tokens
              break
            }
            case 'content_block_start': {
              const cb = ev.content_block ?? {}
              blocks.set(ev.index, { type: cb.type, id: cb.id, name: cb.name, json: '', data: cb.data })
              if (cb.type === 'text' && cb.text) yield { type: 'text', text: cb.text }
              else if (cb.type === 'thinking' && cb.thinking) yield { type: 'thinking', text: cb.thinking }
              break
            }
            case 'content_block_delta': {
              const d = ev.delta ?? {}
              const b = blocks.get(ev.index)
              if (d.type === 'text_delta') yield { type: 'text', text: d.text }
              else if (d.type === 'thinking_delta') yield { type: 'thinking', text: d.thinking }
              else if (d.type === 'signature_delta' && b) b.sig = (b.sig ?? '') + d.signature
              else if (d.type === 'input_json_delta' && b) b.json += d.partial_json
              break
            }
            case 'content_block_stop': {
              const b = blocks.get(ev.index)
              if (!b) break
              if (b.type === 'tool_use') {
                let args: any
                try {
                  args = b.json ? JSON.parse(b.json) : {}
                } catch {
                  args = { __invalid_json: b.json }
                }
                yield { type: 'tool_call', id: b.id!, name: b.name!, args }
              } else if (b.type === 'thinking') yield { type: 'thinking_done', signature: b.sig }
              else if (b.type === 'redacted_thinking') yield { type: 'thinking_done', redacted: b.data }
              blocks.delete(ev.index)
              break
            }
            case 'message_delta': {
              const u = ev.usage ?? {}
              if (u.output_tokens != null) output = u.output_tokens
              if (u.input_tokens != null) input = u.input_tokens
              if (u.cache_read_input_tokens != null) cacheRead = u.cache_read_input_tokens
              if (u.cache_creation_input_tokens != null) cacheWrite = u.cache_creation_input_tokens
              if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason
              break
            }
          }
        }
      } catch (e: any) {
        throw toError(e)
      }
      yield { type: 'usage', input, output, cacheRead, cacheWrite }
      yield { type: 'done', stopReason }
    }
  }
}

/** API errors become ModelErrors (never retried as dropped connections); network failures pass through. */
function toError(e: any): Error {
  if (!e || e.name === 'AbortError' || e.name === 'APIUserAbortError') return Object.assign(new Error('aborted'), { name: 'AbortError' })
  if (typeof e.status === 'number') {
    const msg = e.error?.error?.message ?? e.message ?? String(e)
    return new ModelError(`Anthropic ${e.status}: ${msg}`, e.status)
  }
  return e
}
