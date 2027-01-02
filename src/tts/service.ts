import type { AppConfig } from '../config.js'
import { createDynamicTts, defaultTtsEngineFactory, type DynamicTtsHandle } from './factory.js'
import { TtsQueue } from './queue.js'
import { SentenceSegmenter, sanitizeForSpeech } from './segmenter.js'
import type { TtsEngine } from './types.js'

export interface TtsAudioFrame {
  turnId: string
  seq: number
  text: string
  buf: Buffer
  mime: string
}

export interface TtsErrorInfo {
  turnId: string
  text: string
  message: string
}

export interface TtsCancelledInfo {
  turnId?: string
  reason: string
}

export interface TtsServiceEvents {
  onAudio?: (frame: TtsAudioFrame) => void
  onError?: (info: TtsErrorInfo) => void
  onIdle?: (turnId: string) => void
  onCancelled?: (info: TtsCancelledInfo) => void
  onStateChanged?: (busy: boolean) => void
}

export interface TtsServiceOptions {
  getConfig: () => AppConfig['tts']
  events?: TtsServiceEvents
  /** Injectable engine factory for standalone tests; defaults to Edge / OpenAI engines. */
  createEngine?: (cfg: AppConfig['tts']) => TtsEngine
}

/**
 * Independent TTS service: streaming sentence segmentation → sanitize → serial synthesis queue.
 * It never knows about ASR, the agent loop, or chat history.
 */
export class TtsService {
  private readonly handle: DynamicTtsHandle
  private readonly queue: TtsQueue
  private readonly getConfig: () => AppConfig['tts']
  private readonly events: TtsServiceEvents
  private readonly createEngine: (cfg: AppConfig['tts']) => TtsEngine

  private activeTurnId: string | null = null
  private segmenter: SentenceSegmenter | null = null
  private busy = false
  private closed = false

  constructor(options: TtsServiceOptions) {
    this.getConfig = options.getConfig
    this.events = options.events ?? {}
    this.createEngine = options.createEngine ?? defaultTtsEngineFactory
    this.handle = createDynamicTts(this.getConfig, this.createEngine)
    const handle = this.handle
    const engine: TtsEngine = {
      get mime(): string {
        return handle.engine.mime
      },
      synthesize: (text, opts) => handle.engine.synthesize(text, opts),
      interrupt: () => {
        handle.engine.interrupt?.()
      },
      close: () => handle.close(),
    }
    this.queue = new TtsQueue(engine, {
      onAudio: (frame) => {
        this.events.onAudio?.(frame)
      },
      onError: (info) => {
        this.events.onError?.(info)
      },
      onIdle: (turnId) => {
        if (this.activeTurnId !== turnId) return
        this.setBusy(false)
        this.events.onIdle?.(turnId)
      },
    }, { maxRetries: 1, retryDelayMs: 300 })
  }

  private setBusy(next: boolean): void {
    if (this.busy === next) return
    this.busy = next
    this.events.onStateChanged?.(next)
  }

  isEnabled(): boolean {
    return Boolean(this.getConfig().enabled)
  }

  isBusy(): boolean {
    return this.busy
  }

  getActiveTurnId(): string | null {
    return this.activeTurnId
  }

  isTurnActive(turnId: string): boolean {
    return this.activeTurnId === turnId
  }

  /** Start a new speech turn. Returns false (and cancels silently) when TTS is disabled. */
  beginTurn(turnId: string): boolean {
    if (this.closed) return false
    this.handle.refresh()
    if (!this.isEnabled()) {
      this.queue.cancel()
      this.activeTurnId = null
      this.segmenter = null
      this.setBusy(false)
      return false
    }
    this.activeTurnId = turnId
    this.segmenter = new SentenceSegmenter()
    this.setBusy(false)
    this.queue.beginTurn(turnId)
    return true
  }

  /** Feed an LLM content delta for the active turn; complete sentences are queued for synthesis. */
  appendDelta(turnId: string, delta: string): void {
    if (this.closed || !this.isEnabled() || this.activeTurnId !== turnId) return
    const segmenter = this.segmenter
    if (!segmenter) return
    for (const sentence of segmenter.push(delta)) this.enqueueSentence(sentence)
  }

  private enqueueSentence(sentence: string): void {
    const clean = sanitizeForSpeech(sentence)
    if (!clean) return
    this.setBusy(true)
    this.queue.enqueue(clean)
  }

  /** Flush leftover text and mark the turn complete; onIdle fires after synthesis drains. */
  finishTurn(turnId: string): void {
    if (this.closed || !this.isEnabled() || this.activeTurnId !== turnId) return
    const segmenter = this.segmenter
    if (segmenter) {
      for (const sentence of segmenter.flush()) this.enqueueSentence(sentence)
    }
    this.queue.finishTurn(turnId)
  }

  /** Cancel all pending/in-flight synthesis (explicit stop or turn abort). */
  cancel(reason = 'cancel'): void {
    if (this.closed) return
    const turnId = this.activeTurnId ?? undefined
    const hadActivity = this.isEnabled() && (this.activeTurnId !== null || this.busy)
    this.queue.cancel()
    this.segmenter = null
    this.activeTurnId = null
    this.setBusy(false)
    if (hadActivity) this.events.onCancelled?.({ turnId, reason })
  }

  /** One-off synthesis used by the settings "试听" button; independent from the queue. */
  async synthesizeOnce(text?: string): Promise<{ base64: string; mime: string }> {
    const content = (text ?? '').trim() || '你好，我是你的语音助手，声音测试成功。'
    const cfg = this.getConfig()
    const engine = this.createEngine(cfg)
    try {
      const buf = await engine.synthesize(content, { voice: cfg.engine === 'edge' ? cfg.voice : undefined, rate: cfg.rate })
      return { base64: buf.toString('base64'), mime: engine.mime }
    } finally {
      await engine.close().catch(() => undefined)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.queue.cancel()
    // queue.close() calls engine.close(), which is wired to the dynamic TTS handle.
    await this.queue.close().catch(() => undefined)
  }
}
