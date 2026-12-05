import type { AgentEvent, TurnResult } from './types.js'

/**
 * A running turn. Iterate it for events, await `result` for the outcome, or both:
 *
 *   const turn = runtime.run('Fix the failing test')
 *   for await (const ev of turn) if (ev.type === 'text') process.stdout.write(ev.text)
 *   const { checkpointId } = await turn.result
 *
 * Events are only buffered for iterators that exist, so a caller who just awaits `result` costs
 * nothing. Start iterating before the next tick (the turn starts on `setImmediate`) to see every event.
 */
export class Turn implements AsyncIterable<AgentEvent> {
  readonly result: Promise<TurnResult>
  private resolveResult!: (r: TurnResult) => void
  private readonly queues = new Set<EventQueue>()
  private closed = false

  constructor(
    readonly id: string,
    private readonly controller: AbortController
  ) {
    this.result = new Promise((r) => (this.resolveResult = r))
  }

  /** Stops the turn: the model stream is cancelled, running commands are killed, open approvals are refused. */
  stop(reason = 'stopped') {
    if (!this.controller.signal.aborted) this.controller.abort(reason)
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  /** @internal */
  emit(ev: AgentEvent) {
    for (const q of this.queues) q.push(ev)
  }

  /** @internal */
  finish(result: TurnResult) {
    if (this.closed) return
    this.closed = true
    for (const q of this.queues) q.close()
    this.queues.clear()
    this.resolveResult(result)
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    const q = new EventQueue(() => this.queues.delete(q))
    if (this.closed) q.close()
    else this.queues.add(q)
    return q
  }
}

class EventQueue implements AsyncIterator<AgentEvent> {
  private items: AgentEvent[] = []
  private head = 0
  private waiting?: (r: IteratorResult<AgentEvent>) => void
  private done = false

  constructor(private readonly detach: () => void) {}

  push(ev: AgentEvent) {
    if (this.done) return
    if (this.waiting) {
      const w = this.waiting
      this.waiting = undefined
      w({ value: ev, done: false })
    } else this.items.push(ev)
  }

  close() {
    this.done = true
    if (this.waiting) {
      const w = this.waiting
      this.waiting = undefined
      w({ value: undefined, done: true })
    }
  }

  next(): Promise<IteratorResult<AgentEvent>> {
    if (this.head < this.items.length) {
      const value = this.items[this.head++]
      // Compact occasionally so a long turn does not keep every consumed event alive.
      if (this.head > 1024 && this.head * 2 > this.items.length) {
        this.items = this.items.slice(this.head)
        this.head = 0
      }
      return Promise.resolve({ value, done: false })
    }
    if (this.done) return Promise.resolve({ value: undefined, done: true })
    return new Promise((r) => (this.waiting = r))
  }

  return(): Promise<IteratorResult<AgentEvent>> {
    this.done = true
    this.items = []
    this.detach()
    return Promise.resolve({ value: undefined, done: true })
  }
}
