import { join } from 'node:path'
import type { AppConfig } from '../config.js'
import { ensureModel, type ModelKey } from '../models.js'
import { createDynamicTts, defaultTtsEngineFactory, type DynamicTtsHandle } from './engines.js'
import { SentenceSegmenter, TtsQueue, sanitizeForSpeech, splitEmotionBreaks, type TtsEngine } from './queue.js'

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
  createEngine?: (cfg: AppConfig['tts']) => TtsEngine
  modelCacheDir?: string
  modelHost?: () => string | undefined
}

export class TtsService {
  private readonly handle: DynamicTtsHandle
  private readonly queue: TtsQueue
  private readonly getConfig: () => AppConfig['tts']
  private readonly events: TtsServiceEvents
  private readonly createEngine: (cfg: AppConfig['tts']) => TtsEngine
  private readonly modelCacheDir: string
  private readonly modelHost?: () => string | undefined
  private activeTurnId: string | null = null
  private segmenter: SentenceSegmenter | null = null
  private busy = false
  private closed = false

  constructor(options: TtsServiceOptions) {
    this.getConfig = options.getConfig
    this.events = options.events ?? {}
    const modelCacheDir = options.modelCacheDir ?? join(process.cwd(), 'models')
    this.modelCacheDir = modelCacheDir
    this.modelHost = options.modelHost
    this.createEngine = options.createEngine ?? (cfg => defaultTtsEngineFactory(cfg, {
      modelCacheDir,
      modelHost: options.modelHost?.(),
    }))
    this.handle = createDynamicTts(this.getConfig, this.createEngine)
    const handle = this.handle
    const engine: TtsEngine = {
      get mime(): string { return handle.engine.mime },
      synthesize: (text, opts) => handle.engine.synthesize(text, opts),
      synthesizeWithMime: handle.engine.synthesizeWithMime
        ? (text, opts) => handle.engine.synthesizeWithMime!(text, opts)
        : undefined,
      interrupt: () => { handle.engine.interrupt?.() },
      close: () => handle.close(),
    }
    this.queue = new TtsQueue(engine, {
      onAudio: (frame) => { this.events.onAudio?.(frame) },
      onError: (info) => { this.events.onError?.(info) },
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

  isEnabled(): boolean { return Boolean(this.getConfig().enabled) }

  isBusy(): boolean { return this.busy }

  getActiveTurnId(): string | null { return this.activeTurnId }

  isTurnActive(turnId: string): boolean { return this.activeTurnId === turnId }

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

  appendDelta(turnId: string, delta: string): void {
    if (this.closed || !this.isEnabled() || this.activeTurnId !== turnId) return
    const segmenter = this.segmenter
    if (!segmenter) return
    for (const sentence of segmenter.push(delta)) this.enqueueSentence(sentence)
  }

  private enqueueSentence(sentence: string): void {
    const clean = sanitizeForSpeech(sentence)
    if (!clean) return
    const pieces = splitEmotionBreaks(clean)
    if (pieces.length === 0) return
    this.setBusy(true)
    for (const piece of pieces) this.queue.enqueue(piece.text, piece.pauseAfterMs)
  }

  finishTurn(turnId: string): void {
    if (this.closed || !this.isEnabled() || this.activeTurnId !== turnId) return
    const segmenter = this.segmenter
    if (segmenter) {
      for (const sentence of segmenter.flush()) this.enqueueSentence(sentence)
    }
    this.queue.finishTurn(turnId)
  }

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

  async prepareModels(): Promise<void> {
    const cfg = this.getConfig()
    if (cfg.engine !== 'vits' && cfg.engine !== 'kokoro') return
    if (cfg.localModelDir.trim()) return
    const key: ModelKey = cfg.engine === 'vits' ? 'vits' : (cfg.kokoroPrecision === 'fp32' ? 'kokoro-fp32' : 'kokoro-int8')
    await ensureModel(key, {
      cacheDir: this.modelCacheDir,
      preferredHost: this.modelHost?.(),
    }).catch(() => undefined)
  }

  async synthesizeOnce(text?: string): Promise<{ base64: string; mime: string }> {
    const content = (text ?? '').trim() || '你好，我是你的语音助手，声音测试成功。'
    const cfg = this.getConfig()
    const engine = this.createEngine(cfg)
    try {
      const out = engine.synthesizeWithMime
        ? await engine.synthesizeWithMime(content, { voice: cfg.engine === 'edge' ? cfg.voice : undefined, rate: cfg.rate })
        : { buf: await engine.synthesize(content, { voice: cfg.engine === 'edge' ? cfg.voice : undefined, rate: cfg.rate }), mime: engine.mime }
      return { base64: out.buf.toString('base64'), mime: out.mime }
    } finally {
      await engine.close().catch(() => undefined)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.queue.cancel()
    await this.queue.close().catch(() => undefined)
  }
}
