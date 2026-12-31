import type { TtsEngine, TtsQueueEvents } from './types.js'

interface QueueItem {
  turnId: string
  text: string
  epoch: number
}

export interface TtsQueueOptions {
  maxRetries?: number
  retryDelayMs?: number
}

/**
 * Serial TTS synthesis queue with epoch-based interruption.
 * Design adapted from dsh-voice-mode's TtsQueue: cancel() bumps epoch so in-flight
 * results and queued items from older turns are silently discarded.
 */
export class TtsQueue {
  private engine: TtsEngine
  private events: TtsQueueEvents
  private readonly maxRetries: number
  private readonly retryDelayMs: number
  private epoch = 0
  private currentTurnId = ''
  private seq = 0
  private items: QueueItem[] = []
  private pumping = false
  private closed = false
  private readonly endedTurns = new Set<string>()
  private readonly idleWaiters = new Map<string, Array<() => void>>()

  constructor(engine: TtsEngine, events: TtsQueueEvents, options: TtsQueueOptions = {}) {
    this.engine = engine
    this.events = events
    this.maxRetries = options.maxRetries ?? 2
    this.retryDelayMs = options.retryDelayMs ?? 400
  }

  get activeEpoch(): number {
    return this.epoch
  }

  get activeTurnId(): string {
    return this.currentTurnOrEmpty()
  }

  private currentTurnOrEmpty(): string {
    return this.currentTurnId
  }

  /** Begin a new turn; implicitly cancels any previous unfinished synthesis. */
  beginTurn(turnId: string): number {
    this.cancel()
    this.currentTurnId = turnId
    this.seq = 0
    return this.epoch
  }

  /** Enqueue a sentence for the current turn. */
  enqueue(text: string): void {
    const trimmed = text.trim()
    if (!trimmed || this.closed || !this.currentTurnId) return
    this.items.push({ turnId: this.currentTurnId, text: trimmed, epoch: this.epoch })
    void this.pump()
  }

  /** Mark a turn's text stream complete; onIdle fires once remaining audio is synthesized. */
  finishTurn(turnId?: string): void {
    const id = turnId ?? this.currentTurnId
    if (!id || id !== this.currentTurnId) return
    this.endedTurns.add(id)
    this.checkIdle(id)
  }

  /** Abort everything immediately (barge-in / manual stop). */
  cancel(): void {
    this.epoch += 1
    this.items = []
    this.endedTurns.clear()
    this.engine.interrupt?.()
  }

  async close(): Promise<void> {
    this.closed = true
    this.cancel()
    await this.engine.close()
  }

  /** Wait until synthesis for `turnId` has drained (used by tests and shutdown). */
  whenIdle(turnId?: string): Promise<void> {
    const id = turnId ?? this.currentTurnId
    if (this.closed || (id && id === this.currentTurnId && this.items.length === 0 && !this.isBusyOnTurn(id))) {
      return Promise.resolve()
    }
    return new Promise(resolve => {
      const arr = this.idleWaiters.get(id) ?? []
      arr.push(resolve)
      this.idleWaiters.set(id, arr)
    })
  }

  private idleTurn: string | null = null
  private isBusyOnTurn(id: string): boolean {
    if (!this.pumping && this.items.length === 0) return false
    return this.currentTurnId === id || this.items.some(i => i.turnId === id)
  }

  private checkIdle(turnId: string): void {
    if (this.closed) return
    if (turnId !== this.currentTurnId) return
    if (this.items.length === 0 && !this.pumping) {
      this.resolveWaiters(turnId)
      if (this.endedTurns.delete(turnId)) this.events.onIdle?.(turnId)
    }
  }

  private resolveWaiters(turnId: string): void {
    const arr = this.idleWaiters.get(turnId)
    if (arr) {
      this.idleWaiters.delete(turnId)
      for (const fn of arr) fn()
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return
    this.pumping = true
    const myEpoch = this.epoch
    try {
      while (this.items.length > 0 && this.epoch === myEpoch && !this.closed) {
        const item = this.items.shift()!
        if (item.epoch !== this.epoch || item.turnId !== this.currentTurnId) continue
        const seq = this.seq++
        let produced: Buffer | null = null
        let lastError: unknown = null
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
          if (this.epoch !== myEpoch || this.closed) break
          try {
            const buf = await this.engine.synthesize(item.text)
            if (buf && buf.length > 0) {
              produced = buf
            }
            lastError = null
            break
          } catch (err) {
            lastError = err
            if (this.epoch !== myEpoch || this.closed) break
            if (attempt < this.maxRetries) {
              await new Promise(r => setTimeout(r, this.retryDelayMs))
            }
          }
        }
        if (this.epoch !== myEpoch || item.epoch !== this.epoch || this.closed) continue
        if (produced && produced.length > 0) {
          this.events.onAudio({ turnId: item.turnId, seq, text: item.text, buf: produced, mime: this.engine.mime })
        } else if (lastError) {
          this.events.onError?.({ turnId: item.turnId, text: item.text, message: lastError instanceof Error ? lastError.message : String(lastError) })
        }
      }
    } finally {
      this.pumping = false
      if (this.items.length > 0 && this.currentTurnId) {
        void this.pump()
      } else if (this.currentTurnId) {
        this.checkIdle(this.currentTurnId)
      }
    }
  }
}
