import type { Message, Part } from './types.js'

/**
 * Context budgeting. Old tool output (file dumps, command logs, screenshots) is the biggest waste
 * in a long agent run: every step re-sends it. Results from recent steps stay intact; older ones are
 * clipped once the history passes the budget. Clipping is idempotent and returns the same objects
 * when nothing changes, so prompt caches keep hitting between passes.
 */

const sizeCache = new WeakMap<Message, number>()

const IMAGE_TOKENS = 1600

/** Rough token count of one message (≈3.6 characters per token). Cached per message object. */
export function messageTokens(m: Message): number {
  let n = sizeCache.get(m)
  if (n !== undefined) return n
  let chars = 0
  let images = 0
  for (const p of m.parts) {
    if (p.type === 'text' || p.type === 'thinking') chars += p.text.length
    else if (p.type === 'tool_call') chars += p.name.length + jsonLength(p.args)
    else if (p.type === 'tool_result') {
      chars += p.content.length
      images += p.images?.length ?? 0
    } else if (p.type === 'image') images++
  }
  n = Math.ceil(chars / 3.6) + images * IMAGE_TOKENS
  sizeCache.set(m, n)
  return n
}

function jsonLength(v: unknown): number {
  if (v === null || v === undefined) return 2
  if (typeof v === 'string') return v.length + 2
  if (typeof v !== 'object') return String(v).length
  try {
    return JSON.stringify(v).length
  } catch {
    return 0
  }
}

export function estimateTokens(messages: readonly Message[]): number {
  let n = 0
  for (const m of messages) n += messageTokens(m)
  return n
}

const MARK = 'omitted to save context'

const clip = (s: string, keep: number) =>
  s.length <= keep + 200 ? s : `${s.slice(0, Math.floor(keep * 0.6))}\n… [${s.length - keep} characters of old tool output ${MARK}; run the tool again if you need it] …\n${s.slice(s.length - Math.floor(keep * 0.4))}`

/**
 * Clips tool results (dropping their images) and long tool-call arguments in every message except the
 * last `keepLast`. Returns a new array; unchanged messages are the same objects.
 */
export function clipOldToolOutput(history: readonly Message[], keepLast: number, keepChars: number): Message[] {
  const end = Math.max(0, history.length - keepLast)
  let changed = false
  const out = history.map((m, i) => {
    if (i >= end) return m
    const parts = clipParts(m.parts, keepChars)
    if (parts === m.parts) return m
    changed = true
    return { ...m, parts }
  })
  return changed ? out : (history as Message[])
}

function clipParts(parts: Part[], keep: number): Part[] {
  let changed = false
  const next = parts.map((p): Part => {
    if (p.type === 'tool_result') {
      if (!p.images?.length && p.content.length <= keep + 200) return p
      changed = true
      return { ...p, content: clip(p.content, keep) + (p.images?.length ? '\n[old image omitted]' : ''), images: undefined }
    }
    if (p.type === 'tool_call' && p.args && typeof p.args === 'object') {
      // What the model wrote lives in its arguments (a whole file for write_file). It is on disk already.
      let argsChanged = false
      const args: Record<string, any> = {}
      for (const [k, v] of Object.entries(p.args)) {
        if (typeof v === 'string' && v.length > keep + 200) {
          args[k] = clip(v, keep)
          argsChanged = true
        } else args[k] = v
      }
      if (!argsChanged) return p
      changed = true
      return { ...p, args }
    }
    return p
  })
  return changed ? next : parts
}

/** Index of each user message that starts a real turn (not a tool-results message). */
function turnStarts(history: readonly Message[]): number[] {
  const out: number[] = []
  history.forEach((m, i) => {
    if (m.role === 'user' && m.parts.some((p) => p.type !== 'tool_result')) out.push(i)
  })
  return out
}

/**
 * Brings `history` under `budget` tokens if it can, in increasingly firm passes:
 * 1. older turns' tool output clipped to 2000 characters,
 * 2. everything but the last 8 messages clipped to 1200,
 * 3. everything but the last 4 messages clipped to 500.
 * Returns the history unchanged when it already fits.
 */
export function fitHistory(history: readonly Message[], budget: number): Message[] {
  if (estimateTokens(history) <= budget) return history as Message[]
  const starts = turnStarts(history)
  const keepFrom = starts.length >= 2 ? starts[starts.length - 1] : 0
  let h = clipOldToolOutput(history, history.length - keepFrom, 2000)
  if (estimateTokens(h) <= budget) return h
  h = clipOldToolOutput(h, 8, 1200)
  if (estimateTokens(h) <= budget) return h
  return clipOldToolOutput(h, 4, 500)
}

/** Makes sure a conversation is sendable: drops trailing assistant messages and empty ones. */
export function normalizeHistory(history: readonly Message[]): Message[] {
  const out = history.filter((m) => m.parts.length > 0)
  while (out.length && out[out.length - 1].role === 'assistant') out.pop()
  return out
}
