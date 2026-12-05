import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** A fresh temp folder, removed by the returned cleanup. */
export function tempDir(prefix = 'rt-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

let n = 0
export const call = (name, args, id = `c${++n}`) => ({ type: 'tool_call', id, name, args })
export const text = (t) => ({ type: 'text', text: t })
export const done = (stopReason = 'end_turn') => ({ type: 'done', stopReason })
export const usage = (input = 10, output = 5) => ({ type: 'usage', input, output })

/** The last user message's text in a request (the prompt for a fresh agent). */
export const firstUserText = (req) => req.messages[0]?.parts.find((p) => p.type === 'text')?.text ?? ''

/** Number of assistant steps already in the request: which step the model is on. */
export const stepOf = (req) => req.messages.filter((m) => m.role === 'assistant').length

/**
 * A model adapter driven by `handler(req) => events[]`. Events may include { type: 'throw', error }
 * and { type: 'wait', ms }.
 */
export function scripted(handler, extra = {}) {
  const requests = []
  return {
    id: 'scripted',
    contextWindow: 200_000,
    requests,
    ...extra,
    async *stream(req) {
      requests.push(req)
      const evs = await handler(req)
      for (const e of evs) {
        if (req.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        if (e.type === 'throw') throw e.error
        if (e.type === 'wait') {
          await new Promise((r) => setTimeout(r, e.ms))
          continue
        }
        yield e
      }
    }
  }
}

export async function collect(turn) {
  const events = []
  for await (const ev of turn) events.push(ev)
  return { events, result: await turn.result }
}
