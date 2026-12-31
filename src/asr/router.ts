import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AppError } from '../errors.js'
import type { AppConfig } from '../config.js'
import { ensureModel, modelPathsFor, type ModelKey } from './model-download.js'
import { LocalAsrClient } from './local-client.js'
import type { LocalChildInitConfig, LocalPartialEvent } from './local-protocol.js'
import { transcribeOpenAICompatible } from './openai-compat.js'
import { transcribeDashScopeAsr, defaultDashScopeEndpoint } from './dashscope.js'
import { transcribeMimoAsr, mimoEndpoint } from './mimo.js'
import { applyReplacements, type AsrReplacementRule } from './replacements.js'
import { encodeWavPcm16 } from './wav.js'
import { isSenseVoiceRequiredLanguage, normalizeLanguageTag, type AsrLanguage } from './sentences.js'

export interface LocalSessionCallbacks {
  onPartial?: (partial: { text: string; speaking: boolean; silenceMs: number }) => void
  onReady?: () => void
  onCrash?: (message: string) => void
}

export interface LocalStreamingSession {
  readonly id: string
  feed(samples: Float32Array): Promise<void>
  finalize(): Promise<{ text: string; rawText: string; refinedBySenseVoice: boolean; durationMs: number }>
  reset(): Promise<void>
  close(): Promise<void>
}

export interface BatchTranscribeInput {
  pcm: Float32Array
  language: string
  signal: AbortSignal
}

/** Manages local ASR subprocesses and cloud ASR adapters for one app instance. */
export class AsrManager {
  readonly cacheDir: string
  private readonly childPath: string
  private readonly senseWorkerPath: string
  private client: LocalAsrClient | null = null
  private activeSession: LocalStreamingSession | null = null
  private preparePromise: Promise<void> | null = null
  private activeOnPartial: ((p: { text: string; speaking: boolean; silenceMs: number }) => void) | undefined
  private rules: AsrReplacementRule[] = []

  constructor(private readonly opts: {
    modelCacheDir: string
    replacements: () => AsrReplacementRule[]
  }) {
    this.cacheDir = opts.modelCacheDir
    this.rules = opts.replacements()
    // Bundled main runs at dist/index.js; child bundles are at dist/asr/*.mjs.
    const here = dirname(fileURLToPath(import.meta.url))
    this.childPath = join(here, 'asr', 'local-child.mjs')
    this.senseWorkerPath = join(here, 'asr', 'sense-worker.mjs')
  }

  refreshRules(): void {
    this.rules = this.opts.replacements()
  }

  private getClient(): LocalAsrClient {
    if (!this.client) {
      this.client = new LocalAsrClient({
        childPath: this.childPath,
        onPartial: (streamId, p) => {
          if (this.activeSession && (this.activeSession as LocalSessionImpl).streamId === streamId) {
            this.activeOnPartial?.({ text: p.text, speaking: p.speaking, silenceMs: p.silenceMs })
          }
        },
        onCrash: (msg) => {
          if (this.activeSession) {
            this.activeSession = null
            this.activeOnPartial = undefined
          }
          this.onCrashCallback?.(msg)
        },
      })
    }
    return this.client
  }

  private onCrashCallback: ((msg: string) => void) | undefined

  /** Pre-download and warm up local models (idempotent; emits progress events). */
  async prepareLocal(
    cfg: AppConfig['asr'],
    onProgress?: (p: { key: ModelKey; file: string; percent: number }) => void,
  ): Promise<void> {
    if (this.preparePromise) return this.preparePromise
    const task = (async () => {
      const language = normalizeLanguageTag(cfg.localLanguage)
      const streamingEnabled = !isSenseVoiceRequiredLanguage(language)
      const useSenseVoice = cfg.useSenseVoice || !streamingEnabled
      const progress = onProgress ?? (() => undefined)
      if (streamingEnabled) {
        await ensureModel(language === 'en' ? 'en' : 'zh', {
          cacheDir: this.cacheDir,
          preferredHost: cfg.modelHost,
          onProgress: p => progress({ key: p.key, file: p.file, percent: p.percent }),
        })
      }
      await ensureModel('vad', {
        cacheDir: this.cacheDir,
        preferredHost: cfg.modelHost,
        onProgress: p => progress({ key: p.key, file: p.file, percent: p.percent }),
      })
      if (useSenseVoice) {
        await ensureModel('sense', {
          cacheDir: this.cacheDir,
          preferredHost: cfg.modelHost,
          onProgress: p => progress({ key: p.key, file: p.file, percent: p.percent }),
        })
      }
      const initCfg = this.buildInitConfig(cfg)
      await this.getClient().ensureReady(initCfg)
    })()
    this.preparePromise = task
    try {
      await task
    } finally {
      if (this.preparePromise === task) this.preparePromise = null
    }
  }

  private buildInitConfig(cfg: AppConfig['asr']): LocalChildInitConfig {
    const language: AsrLanguage = normalizeLanguageTag(cfg.localLanguage)
    const streamingEnabled = !isSenseVoiceRequiredLanguage(language)
    const useSenseVoice = cfg.useSenseVoice || !streamingEnabled
    const streamPaths = streamingEnabled ? modelPathsFor(language === 'en' ? 'en' : 'zh', this.cacheDir) : undefined
    const vadPaths = modelPathsFor('vad', this.cacheDir)
    const sensePaths = useSenseVoice ? modelPathsFor('sense', this.cacheDir) : undefined
    return {
      encoder: streamPaths?.encoder ?? '',
      decoder: streamPaths?.decoder ?? '',
      joiner: streamPaths?.joiner ?? '',
      tokens: streamPaths?.tokens ?? '',
      vadModel: vadPaths.vadModel!,
      language,
      streamingEnabled,
      senseLanguage: language,
      finalizePadSec: streamPaths?.finalizePadSec ?? 0.5,
      silenceMs: cfg.silenceMs,
      useSenseVoice,
      senseITN: cfg.senseITN,
      senseModel: sensePaths?.model,
      senseTokens: sensePaths?.modelTokens,
      senseWorkerPath: this.senseWorkerPath,
    }
  }

  async createLocalSession(cfg: AppConfig['asr'], callbacks: LocalSessionCallbacks): Promise<LocalStreamingSession> {
    await this.prepareLocal(cfg)
    if (this.activeSession) await this.activeSession.close()
    this.onCrashCallback = callbacks.onCrash
    const client = this.getClient()
    const session = new LocalSessionImpl(client, (p) => this.activeOnPartial?.(p))
    this.activeSession = session
    this.activeOnPartial = callbacks.onPartial
    session.setReadyCallback(callbacks.onReady)
    return session
  }

  async closeLocal(): Promise<void> {
    if (this.activeSession) {
      await this.activeSession.close().catch(() => undefined)
      this.activeSession = null
    }
    if (this.client) {
      await this.client.close().catch(() => undefined)
      this.client = null
    }
  }

  /** Batch cloud transcription from 16kHz mono Float32 PCM. */
  async transcribeCloud(cfg: AppConfig['asr'], input: BatchTranscribeInput): Promise<string> {
    const wav = encodeWavPcm16(input.pcm, 16000)
    if (input.pcm.length === 0) return ''
    let raw: string
    if (cfg.backend === 'openai') {
      raw = await transcribeOpenAICompatible({
        audio: wav,
        mimeType: 'audio/wav',
        language: input.language || 'auto',
        endpoint: cfg.openaiEndpoint.trim(),
        model: cfg.openaiModel.trim(),
        credential: cfg.openaiApiKey || undefined,
        signal: input.signal,
      })
    } else if (cfg.backend === 'dashscope') {
      raw = await transcribeDashScopeAsr({
        audio: wav,
        mimeType: 'audio/wav',
        language: input.language || 'auto',
        endpoint: defaultDashScopeEndpoint(cfg.dashscopeHost || undefined),
        model: cfg.dashscopeModel.trim(),
        credential: cfg.dashscopeApiKey,
        signal: input.signal,
      })
    } else if (cfg.backend === 'mimo') {
      raw = await transcribeMimoAsr({
        audio: wav,
        mimeType: 'audio/wav',
        language: input.language || 'auto',
        endpoint: cfg.mimoService === 'custom' ? cfg.mimoCustomEndpoint : mimoEndpoint('token-plan', cfg.mimoCluster || 'cn'),
        model: cfg.mimoModel.trim(),
        credential: cfg.mimoApiKey,
        signal: input.signal,
      })
    } else {
      throw new AppError('asr_backend_invalid', `Unknown ASR backend: ${cfg.backend}`)
    }
    return applyReplacements(raw, this.rules).trim()
  }
}

class LocalSessionImpl implements LocalStreamingSession {
  readonly id: string
  readonly streamId: string
  private closed = false
  private readyCb?: () => void
  private finalized = false

  constructor(private readonly client: LocalAsrClient, private readonly onPartial: (p: { text: string; speaking: boolean; silenceMs: number }) => void) {
    this.id = `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    this.streamId = this.id
  }

  setReadyCallback(cb?: () => void): void {
    this.readyCb = cb
    queueMicrotask(() => cb?.())
  }

  async feed(samples: Float32Array): Promise<void> {
    if (this.closed || this.finalized) return
    const r = await this.client.feed(this.streamId, samples)
    if (!this.closed && !this.finalized) {
      this.onPartial({ text: r.text, speaking: r.speaking, silenceMs: r.silenceMs })
    }
  }

  async finalize(): Promise<{ text: string; rawText: string; refinedBySenseVoice: boolean; durationMs: number }> {
    if (this.finalized) throw new AppError('asr_already_finalized', 'Segment already finalized')
    this.finalized = true
    const r = await this.client.finalize(this.streamId)
    return {
      text: r.text.trim(),
      rawText: r.text.trim(),
      refinedBySenseVoice: r.refinedBySenseVoice,
      durationMs: r.durationMs,
    }
  }

  async reset(): Promise<void> {
    if (this.closed) return
    await this.client.reset(this.streamId)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.client.reset(this.streamId)
  }
}
