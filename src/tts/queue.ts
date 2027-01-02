export interface TtsSynthesizeOptions {
  voice?: string
  rate?: number
}

export interface TtsSynthesizedAudio {
  buf: Buffer
  mime: string
}

export interface TtsEngine {
  readonly mime: string
  synthesize(text: string, options?: TtsSynthesizeOptions): Promise<Buffer>
  synthesizeWithMime?(text: string, options?: TtsSynthesizeOptions): Promise<TtsSynthesizedAudio>
  interrupt?(): void
  close(): Promise<void>
}

export interface TtsQueueEvents {
  onAudio: (frame: { turnId: string; seq: number; text: string; buf: Buffer; mime: string }) => void
  onError?: (info: { turnId: string; text: string; message: string }) => void
  onIdle?: (turnId: string) => void
}

const EMOTION_TAG_RE = /<\/?(?:laugh|sigh|cry|pause|breath|chuckle|emotion|whisper|emphasis)[^>]*>/gi
const BREAK_TAG_RE = /<break\b[^>]*>/i
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu

export function sanitizeForSpeech(input: string): string {
  let text = String(input ?? '')
  text = text.replace(/```[\s\S]*?```/g, ' 代码片段略过。 ')
  text = text.replace(/~~~[\s\S]*?~~~/g, ' ')
  text = text.replace(/~~~[\s\S]*$/g, ' ')
  text = text.replace(/`([^`\n]+)`/g, (_m, body: string) => (body.trim().length <= 32 ? body.trim() : ' 代码片段 '))
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/https?:\/\/[^\s，。！？、）)\]]+/gi, '链接')
  text = text.replace(/www\.[^\s，。！？、]+/gi, '链接')
  text = text.replace(EMOTION_TAG_RE, (tag) => BREAK_TAG_RE.test(tag) ? tag : '')
  text = text.replace(EMOJI_RE, ' ')
  text = text.replace(/^\s*>\s?/gm, '')
  text = text.replace(/^\s*#{1,6}\s*/gm, '')
  text = text.replace(/^\s*\|.*\|\s*$/gm, ' ')
  text = text.replace(/^\s*[-*+]\s+/gm, '')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/__([^_]+)__/g, '$1')
  text = text.replace(/\*([^*\s][^*]*)\*/g, '$1')
  text = text.replace(/~~([^~]+)~~/g, '$1')
  text = text.replace(/[*_`#]/g, '')
  text = text.replace(/[\u3000\t ]+/g, ' ')
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

export function cleanForSynthesis(text: string): string {
  return text.replace(/<[^>]{1,40}>/g, '').replace(/\s+/g, ' ').trim()
}

export interface EmotionPiece {
  text: string
  pauseAfterMs: number
}

export function splitEmotionBreaks(text: string): EmotionPiece[] {
  const re = /<break\b([^>]*)\/?>/gi
  const pieces: EmotionPiece[] = []
  let last = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const before = cleanForSynthesis(text.slice(last, match.index))
    const attrs = match[1] ?? ''
    const timeMatch = attrs.match(/time\s*=\s*["']?(\d+(?:\.\d+)?)\s*(ms|s)?/i)
    const bareMatch = attrs.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*(ms|s)?/i)
    const rawNum = Number((timeMatch ?? bareMatch)?.[1] ?? 0)
    const unit = ((timeMatch ?? bareMatch)?.[2] ?? 'ms').toLowerCase()
    const ms = unit === 's' ? Math.round(rawNum * 1000) : Math.round(rawNum)
    const bounded = Math.max(0, Math.min(5000, Number.isFinite(ms) ? ms : 0))
    if (before || bounded > 0) pieces.push({ text: before, pauseAfterMs: bounded })
    last = re.lastIndex
  }
  const tail = cleanForSynthesis(text.slice(last))
  if (tail) pieces.push({ text: tail, pauseAfterMs: 0 })
  return pieces
}

export interface SentenceSegmenterOptions {
  minLength?: number
  maxLength?: number
}

const CJK_CUT_RE = /[。！？!?；;\n]|[…]{2,}|…/g

export class SentenceSegmenter {
  private buf = ''
  private readonly minLength: number
  private readonly maxLength: number

  constructor(options: SentenceSegmenterOptions = {}) {
    this.minLength = options.minLength ?? 2
    this.maxLength = options.maxLength ?? 140
  }

  push(delta: string): string[] {
    this.buf += delta
    const out: string[] = []
    while (true) {
      const idx = this.findCut()
      if (idx < 0) break
      const piece = this.buf.slice(0, idx + 1).trim()
      this.buf = this.buf.slice(idx + 1)
      if (piece) out.push(piece)
    }
    return out
  }

  flush(): string[] {
    const tail = this.buf.trim()
    this.buf = ''
    return tail ? [tail] : []
  }

  private findCut(): number {
    CJK_CUT_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = CJK_CUT_RE.exec(this.buf)) !== null) {
      const endIdx = match.index + match[0].length - 1
      if (this.buf.slice(0, endIdx + 1).trim().length >= this.minLength) return endIdx
    }
    for (let i = 1; i < this.buf.length; i++) {
      if (this.buf[i] === '.') {
        const prev = this.buf[i - 1]
        const next = this.buf[i + 1]
        if (!/\d/.test(prev) && (i === this.buf.length - 1 || !/\d/.test(next))) {
          if (i === this.buf.length - 1 || next === ' ' || next === '\n') {
            if (this.buf.slice(0, i + 1).trim().length >= 3) return i
          }
        }
      }
    }
    if (this.buf.length >= this.maxLength) {
      const window = this.buf.slice(0, this.maxLength)
      const comma = Math.max(window.lastIndexOf('，'), window.lastIndexOf(','), window.lastIndexOf(' '), window.lastIndexOf('、'))
      if (comma > this.maxLength * 0.4) return comma
      return this.maxLength - 1
    }
    return -1
  }
}

export function splitSentences(text: string): string[] {
  const seg = new SentenceSegmenter()
  return [...seg.push(text), ...seg.flush()].map(s => s.trim()).filter(Boolean)
}

function silenceWav(ms: number, sampleRate = 16_000): Buffer {
  const frames = Math.max(0, Math.round((ms / 1000) * sampleRate))
  const dataBytes = frames * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  return buf
}

interface QueueItem {
  turnId: string
  text: string
  epoch: number
  pauseAfterMs: number
}

export interface TtsQueueOptions {
  maxRetries?: number
  retryDelayMs?: number
}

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

  get activeEpoch(): number { return this.epoch }

  get activeTurnId(): string { return this.currentTurnId }

  beginTurn(turnId: string): number {
    this.cancel()
    this.currentTurnId = turnId
    this.seq = 0
    return this.epoch
  }

  enqueue(text: string, pauseAfterMs = 0): void {
    const trimmed = text.trim()
    if ((!trimmed && pauseAfterMs <= 0) || this.closed || !this.currentTurnId) return
    this.items.push({ turnId: this.currentTurnId, text: trimmed, epoch: this.epoch, pauseAfterMs })
    void this.pump()
  }

  finishTurn(turnId?: string): void {
    const id = turnId ?? this.currentTurnId
    if (!id || id !== this.currentTurnId) return
    this.endedTurns.add(id)
    this.checkIdle(id)
  }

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

  whenIdle(turnId?: string): Promise<void> {
    const id = turnId ?? this.currentTurnId
    if (this.closed || (id && id === this.currentTurnId && this.items.length === 0 && !this.isBusyOnTurn(id))) return Promise.resolve()
    return new Promise(resolve => {
      const arr = this.idleWaiters.get(id) ?? []
      arr.push(resolve)
      this.idleWaiters.set(id, arr)
    })
  }

  private isBusyOnTurn(id: string): boolean {
    if (!this.pumping && this.items.length === 0) return false
    return this.currentTurnId === id || this.items.some(i => i.turnId === id)
  }

  private checkIdle(turnId: string): void {
    if (this.closed || turnId !== this.currentTurnId) return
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

  private async synthesizeItem(item: QueueItem, myEpoch: number): Promise<{ produced: Buffer | null; lastError: unknown }> {
    let produced: Buffer | null = null
    let lastError: unknown = null
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (this.epoch !== myEpoch || this.closed) break
      try {
        const buf = await this.engine.synthesize(item.text)
        if (buf && buf.length > 0) produced = buf
        lastError = null
        break
      } catch (err) {
        lastError = err
        if (this.epoch !== myEpoch || this.closed) break
        if (attempt < this.maxRetries) await new Promise(r => setTimeout(r, this.retryDelayMs))
      }
    }
    return { produced, lastError }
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
        const { produced, lastError } = item.text ? await this.synthesizeItem(item, myEpoch) : { produced: null, lastError: null }
        if (this.epoch !== myEpoch || item.epoch !== this.epoch || this.closed) continue
        if (produced && produced.length > 0) {
          this.events.onAudio({ turnId: item.turnId, seq, text: item.text, buf: produced, mime: this.engine.mime })
        } else if (lastError) {
          this.events.onError?.({ turnId: item.turnId, text: item.text, message: lastError instanceof Error ? lastError.message : String(lastError) })
        }
        if (item.pauseAfterMs > 0 && this.epoch === myEpoch && !this.closed) {
          this.events.onAudio({ turnId: item.turnId, seq: this.seq++, text: '', buf: silenceWav(item.pauseAfterMs), mime: 'audio/wav' })
        }
      }
    } finally {
      this.pumping = false
      if (this.items.length > 0 && this.currentTurnId) void this.pump()
      else if (this.currentTurnId) this.checkIdle(this.currentTurnId)
    }
  }
}
