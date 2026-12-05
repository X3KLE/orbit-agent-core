import type { Message, ModelAdapter, ModelEvent, ModelRequest } from '../types.js'
import { ModelError } from '../types.js'
import { pause } from '../util.js'

/**
 * Any OpenAI-compatible Chat Completions endpoint (OpenAI, OpenRouter, DeepSeek, Groq, Together,
 * Ollama, LM Studio, vLLM…), over plain fetch with no SDK.
 *
 * - Retries rate limits and overloaded hosts quietly, honouring Retry-After.
 * - Splits inline <think>…</think> blocks out of the text stream.
 * - Hands a reasoning model its own reasoning back within the current turn (`reasoningField`), which
 *   tool-calling reasoning models need to keep track of what they were doing.
 */
export interface OpenAICompatibleOptions {
  /** API root including the version, e.g. https://api.openai.com/v1 */
  baseURL: string
  model: string
  apiKey?: string
  /** Header for the key. Default "Authorization" with a Bearer prefix. */
  keyHeader?: string
  headers?: Record<string, string>
  contextWindow?: number
  pricing?: ModelAdapter['pricing']
  /** Default output cap. */
  maxTokens?: number
  /** Send `max_completion_tokens` instead of `max_tokens` (OpenAI reasoning models). Default: auto for api.openai.com. */
  maxCompletionTokens?: boolean
  temperature?: number
  /** How reasoning goes back to the API: "reasoning_content" (DeepSeek style), "reasoning", or false. Default false. */
  reasoningField?: 'reasoning_content' | 'reasoning' | false
  /** Map the runtime's reasoning level to `reasoning_effort`. Default false. */
  reasoningEffort?: boolean
  /** Send `prompt_cache_key` from the conversation's cache key. Default false. */
  promptCacheKey?: boolean
  /** Extra fields merged into every request body. */
  extraBody?: Record<string, any>
  /** Retries for 408/425/429/5xx before the error is shown. Default 3. */
  retries?: number
  fetch?: typeof fetch
}

const TRANSIENT = new Set([408, 425, 429, 500, 502, 503, 504, 529])

function toOpenAI(system: string, messages: Message[], reasoningField: OpenAICompatibleOptions['reasoningField']) {
  const out: any[] = []
  if (system) out.push({ role: 'system', content: system })
  // Reasoning is only sent back for the current turn; older turns' reasoning is ignored by these APIs.
  let turnStart = 0
  messages.forEach((m, i) => {
    if (m.role === 'user' && m.parts.some((p) => p.type === 'text' || p.type === 'image')) turnStart = i
  })
  messages.forEach((m, i) => {
    if (m.role === 'assistant') {
      let text = ''
      let thinking = ''
      const calls: any[] = []
      for (const p of m.parts) {
        if (p.type === 'text') text += p.text
        else if (p.type === 'thinking') thinking += p.text
        else if (p.type === 'tool_call') calls.push({ id: p.id, type: 'function', function: { name: p.name, arguments: JSON.stringify(p.args ?? {}) } })
      }
      const msg: any = { role: 'assistant', content: text || (calls.length ? null : '') }
      if (calls.length) msg.tool_calls = calls
      if (reasoningField && thinking && i > turnStart) msg[reasoningField] = thinking
      out.push(msg)
      return
    }
    const images: any[] = []
    const rest: any[] = []
    for (const p of m.parts) {
      if (p.type === 'tool_result') {
        out.push({ role: 'tool', tool_call_id: p.id, content: p.content || '(no output)' })
        for (const im of p.images ?? []) images.push({ type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.data}` } })
      } else if (p.type === 'text') rest.push({ type: 'text', text: p.text })
      else if (p.type === 'image') rest.push({ type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } })
    }
    // Tool messages cannot carry images here, so they follow as a user message.
    if (images.length) rest.unshift({ type: 'text', text: 'Images returned by the tool calls above:' }, ...images)
    if (!rest.length) return
    out.push({ role: 'user', content: rest.some((p) => p.type !== 'text') ? rest : rest.map((p) => p.text).join('\n\n') })
  })
  return out
}

/** Splits <think>…</think> out of streamed text, holding back a possible partial tag at the end of a chunk. */
export class ThinkSplitter {
  private inThink = false
  private buf = ''
  push(chunk: string): ModelEvent[] {
    this.buf += chunk
    const out: ModelEvent[] = []
    while (this.buf) {
      const tag = this.inThink ? '</think>' : '<think>'
      const i = this.buf.indexOf(tag)
      if (i >= 0) {
        if (i > 0) out.push({ type: this.inThink ? 'thinking' : 'text', text: this.buf.slice(0, i) })
        this.buf = this.buf.slice(i + tag.length)
        this.inThink = !this.inThink
        if (!this.inThink) out.push({ type: 'thinking_done' })
        continue
      }
      let keep = 0
      for (let k = Math.min(tag.length - 1, this.buf.length); k > 0; k--)
        if (tag.startsWith(this.buf.slice(-k))) {
          keep = k
          break
        }
      const emit = this.buf.slice(0, this.buf.length - keep)
      if (emit) out.push({ type: this.inThink ? 'thinking' : 'text', text: emit })
      this.buf = this.buf.slice(this.buf.length - keep)
      break
    }
    return out
  }
  flush(): ModelEvent[] {
    const out: ModelEvent[] = this.buf ? [{ type: this.inThink ? 'thinking' : 'text', text: this.buf }] : []
    this.buf = ''
    return out
  }
}

/** Server-sent events from a fetch body, one `data:` payload at a time. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let data: string[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let start = 0
      for (let nl = buf.indexOf('\n', start); nl >= 0; nl = buf.indexOf('\n', start)) {
        let line = buf.slice(start, nl)
        start = nl + 1
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line === '') {
          if (data.length) yield data.join('\n')
          data = []
        } else if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5))
      }
      buf = buf.slice(start)
    }
    if (buf.startsWith('data:')) data.push(buf.slice(buf[5] === ' ' ? 6 : 5))
    if (data.length) yield data.join('\n')
  } finally {
    reader.releaseLock()
  }
}

const EFFORT = { off: 'low', low: 'low', medium: 'medium', high: 'high', max: 'high' } as const

export function openaiCompatible(options: OpenAICompatibleOptions): ModelAdapter {
  const root = options.baseURL.replace(/\/+$/, '')
  const url = `${root}/chat/completions`
  const official = /(^|\.)api\.openai\.com$/.test(new URL(root).hostname)
  const doFetch = options.fetch ?? fetch
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(options.headers ?? {}) }
  if (options.apiKey) {
    if (options.keyHeader) headers[options.keyHeader] = options.apiKey
    else headers.Authorization = `Bearer ${options.apiKey}`
  }

  return {
    id: `openai-compatible:${options.model}`,
    contextWindow: options.contextWindow,
    pricing: options.pricing,
    async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
      const body: any = {
        model: options.model,
        messages: toOpenAI(req.system, req.messages, options.reasoningField ?? false),
        stream: true,
        stream_options: { include_usage: true },
        ...(options.extraBody ?? {})
      }
      if (req.tools.length) body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
      const max = req.maxTokens ?? options.maxTokens
      if (max) body[(options.maxCompletionTokens ?? official) ? 'max_completion_tokens' : 'max_tokens'] = max
      if (options.temperature !== undefined) body.temperature = options.temperature
      if (options.reasoningEffort && req.reasoning) body.reasoning_effort = EFFORT[req.reasoning]
      if (options.promptCacheKey && req.cacheKey) body.prompt_cache_key = req.cacheKey
      const payload = JSON.stringify(body)

      let res: Response | undefined
      const tries = Math.max(0, options.retries ?? 3)
      for (let attempt = 0; ; attempt++) {
        res = await doFetch(url, { method: 'POST', headers, body: payload, signal: req.signal })
        if (!TRANSIENT.has(res.status) || attempt >= tries) break
        const after = Number(res.headers.get('retry-after'))
        await res.body?.cancel().catch(() => {})
        await pause(Math.min(20_000, Number.isFinite(after) && after > 0 ? after * 1000 : [1500, 4000, 9000, 15000][attempt] ?? 15000), req.signal)
        if (req.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      }
      if (!res.ok || !res.body) {
        let detail = ''
        try {
          detail = await res.text()
          const j = JSON.parse(detail)
          detail = j.error?.message ?? j.message ?? detail
        } catch {}
        throw new ModelError(`${options.model} ${res.status}: ${String(detail).slice(0, 800)}`, res.status)
      }

      const calls = new Map<number, { id: string; name: string; args: string }>()
      const splitter = new ThinkSplitter()
      let usage: Extract<ModelEvent, { type: 'usage' }> | undefined
      let thinkingOpen = false
      let finish: string | undefined
      for await (const data of sseData(res.body)) {
        if (data === '[DONE]') break
        let chunk: any
        try {
          chunk = JSON.parse(data)
        } catch {
          continue
        }
        if (chunk.error) throw new ModelError(`${options.model}: ${chunk.error.message ?? JSON.stringify(chunk.error)}`, Number(chunk.error.code) || undefined)
        if (chunk.usage) {
          const cached = chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.prompt_cache_hit_tokens ?? 0
          usage = { type: 'usage', input: Math.max(0, (chunk.usage.prompt_tokens ?? 0) - cached), output: chunk.usage.completion_tokens ?? 0, cacheRead: cached, cost: typeof chunk.usage.cost === 'number' ? chunk.usage.cost : undefined }
        }
        const choice = chunk.choices?.[0]
        if (!choice) continue
        const d = choice.delta ?? choice.message ?? {}
        const reasoning = d.reasoning_content ?? d.reasoning
        if (typeof reasoning === 'string' && reasoning) {
          thinkingOpen = true
          yield { type: 'thinking', text: reasoning }
        }
        const hasContent = typeof d.content === 'string' && d.content.length > 0
        if (thinkingOpen && (hasContent || Array.isArray(d.tool_calls))) {
          thinkingOpen = false
          yield { type: 'thinking_done' }
        }
        if (hasContent) yield* splitter.push(d.content)
        if (Array.isArray(d.tool_calls)) {
          d.tool_calls.forEach((tc: any, pos: number) => {
            const idx = tc.index ?? pos
            let cur = calls.get(idx)
            if (!cur) calls.set(idx, (cur = { id: '', name: '', args: '' }))
            if (tc.id) cur.id = tc.id
            if (tc.function?.name) cur.name += tc.function.name
            if (tc.function?.arguments != null) cur.args += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments)
          })
        }
        if (choice.finish_reason) finish = choice.finish_reason
      }
      if (thinkingOpen) yield { type: 'thinking_done' }
      yield* splitter.flush()
      for (const k of [...calls.keys()].sort((a, b) => a - b)) {
        const c = calls.get(k)!
        let args: any
        try {
          args = c.args ? JSON.parse(c.args) : {}
        } catch {
          args = { __invalid_json: c.args }
        }
        yield { type: 'tool_call', id: c.id || `call_${k}_${Math.random().toString(36).slice(2, 10)}`, name: c.name, args }
      }
      if (usage) yield usage
      yield { type: 'done', stopReason: finish === 'length' ? 'max_tokens' : finish }
    }
  }
}
