import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AppError,
  applyReplacements,
  errorMessageOf,
  parseReplacementText,
  type AppConfig,
  type AsrReplacementRule,
} from '../config.js'
import { ensureModel, modelPathsFor, whisperModelPath, type ModelKey } from '../models.js'
import { polishTranscript } from '../polish.js'
import { concatFloat32, encodeWavPcm16 } from './audio.js'
import { LocalAsrClient, type LocalChildInitConfig } from './local.js'
import {
  defaultDashScopeEndpoint,
  mimoEndpoint,
  transcribeDashScopeAsr,
  transcribeDeepgramAsr,
  transcribeMimoAsr,
  transcribeOpenAICompatible,
  transcribeTencentCloudRecording,
  transcribeVolcengineRecording,
} from './providers.js'
import { isSenseVoiceRequiredLanguage, normalizeLanguageTag, splitAsrSentences, type AsrLanguage } from './sentences.js'
import { WhisperAsr } from './whisper.js'

export type MicMode = 'toggle' | 'hold' | 'once'

export interface AsrFinalResult {
  text: string
  rawText: string
  segments: string[]
  polished: boolean
  reason: string
  mode: MicMode
  lang: AsrLanguage
}

export interface AsrServiceEvents {
  onListeningChanged?: (active: boolean, mode: MicMode) => void
  onPartial?: (info: { text: string; segments: string[]; speaking?: boolean }) => void
  onLoading?: (loading: boolean, message?: string) => void
  onNotice?: (message: string) => void
  onTranscribing?: (active: boolean) => void
  onPolishing?: (active: boolean) => void
  onError?: (message: string) => void
  onSpeechActivity?: () => void
  onUtteranceCancelled?: () => void
  onUtteranceEmpty?: () => void
  onFinal?: (result: AsrFinalResult) => void
  onStateChanged?: () => void
  onModelProgress?: (progress: { key: string; file: string; percent: number }) => void
  onModelReady?: () => void
  onModelError?: (message: string) => void
}

export interface AsrServiceOptions {
  projectDir: string
  getConfig: () => AppConfig
  events?: AsrServiceEvents
  redact?: (message: string) => string
  manager?: Pick<AsrManager, 'prepareLocal' | 'createLocalSession' | 'transcribeCloud' | 'closeLocal' | 'refreshRules'>
  modelCacheDir?: string
}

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

export type AsrManagerLike = Pick<AsrManager, 'prepareLocal' | 'createLocalSession' | 'transcribeCloud' | 'closeLocal' | 'refreshRules'>

export class AsrService {
  readonly manager: AsrManagerLike
  private readonly projectDir: string
  private readonly modelCacheDir: string
  private readonly getConfig: () => AppConfig
  private readonly events: AsrServiceEvents
  private readonly redact: (message: string) => string
  private micMode: MicMode = 'toggle'
  private listening = false
  private ownerSymbol: symbol | null = null
  private localSession: LocalStreamingSession | null = null
  private sessionInitPromise: Promise<LocalStreamingSession | null> | null = null
  private sessionGen = 0
  private pendingChunks: Float32Array[] = []
  private pendingSamples = 0
  private utteranceEpoch = 0
  private utteranceText = ''
  private utterancePcm: Float32Array[] = []
  private utteranceSamples = 0
  private hasSpeech = false
  private lastSpeechAt = 0
  private endpointTimer: NodeJS.Timeout | null = null
  private finalizing = false
  private feedChain: Promise<unknown> = Promise.resolve()
  private lastFeedErrorAt = 0
  private lastFeedErrorText = ''
  private crashRecoveryTimer: NodeJS.Timeout | null = null

  constructor(options: AsrServiceOptions) {
    this.projectDir = options.projectDir
    this.modelCacheDir = options.modelCacheDir ?? join(options.projectDir, 'models')
    this.getConfig = options.getConfig
    this.events = options.events ?? {}
    this.redact = options.redact ?? (message => message)
    this.manager = options.manager ?? new AsrManager({
      modelCacheDir: this.modelCacheDir,
      replacements: () => parseReplacementText(this.getConfig().asr.replacementsText),
    })
  }

  isListening(): boolean { return this.listening }

  getMode(): MicMode { return this.micMode }

  private currentAsrLanguage(): AsrLanguage {
    return normalizeLanguageTag(this.getConfig().asr.localLanguage)
  }

  private resetUtteranceBuffers(): void {
    this.utteranceEpoch += 1
    this.utteranceText = ''
    this.utterancePcm = []
    this.utteranceSamples = 0
    this.hasSpeech = false
    this.lastSpeechAt = Date.now()
  }

  async startListening(ownerId: symbol, mode?: MicMode): Promise<void> {
    if (mode) this.micMode = mode
    this.listening = true
    this.ownerSymbol = ownerId
    this.pendingChunks = []
    this.pendingSamples = 0
    this.resetUtteranceBuffers()
    this.startEndpointTimer()
    this.events.onListeningChanged?.(true, this.micMode)
    this.events.onStateChanged?.()
    const cfg = this.getConfig()
    if (cfg.asr.backend === 'local') {
      this.ensureLocalSessionForListening()
    } else if (cfg.asr.backend === 'webspeech') {
      this.events.onNotice?.('已开启浏览器语音识别')
    } else {
      this.events.onNotice?.(`已开启 ${cfg.asr.backend} 语音识别，说完话自动上传识别`)
    }
  }

  private ensureLocalSessionForListening(): Promise<LocalStreamingSession | null> {
    if (this.localSession) return Promise.resolve(this.localSession)
    if (this.sessionInitPromise) return this.sessionInitPromise
    const myGen = ++this.sessionGen
    this.events.onLoading?.(true, '正在准备本地 ASR 模型…')
    const task = this.manager.createLocalSession(this.getConfig().asr, {
      onPartial: (p) => {
        if (!this.listening || myGen !== this.sessionGen) return
        this.utteranceText = p.text
        if (p.speaking) {
          this.hasSpeech = true
          this.lastSpeechAt = Date.now()
        }
        this.events.onPartial?.({
          text: p.text,
          segments: p.text ? splitAsrSentences(p.text, this.currentAsrLanguage()) : [],
          speaking: p.speaking,
        })
      },
      onCrash: (msg) => {
        if (myGen !== this.sessionGen) return
        this.localSession = null
        this.sessionInitPromise = null
        const restarting = this.listening && this.getConfig().asr.backend === 'local'
        this.events.onError?.(this.redact(`本地 ASR 子进程异常退出：${msg}${restarting ? '（正在自动重启）' : ''}`))
        this.events.onStateChanged?.()
        if (restarting) {
          if (this.crashRecoveryTimer) clearTimeout(this.crashRecoveryTimer)
          this.crashRecoveryTimer = setTimeout(() => {
            this.crashRecoveryTimer = null
            if (this.listening && !this.localSession && !this.sessionInitPromise) void this.ensureLocalSessionForListening()
          }, 600)
          this.crashRecoveryTimer.unref?.()
        }
      },
    }).then(session => {
      if (myGen !== this.sessionGen || !this.listening) {
        void session.close()
        return null
      }
      this.localSession = session
      this.sessionInitPromise = null
      this.events.onLoading?.(false)
      this.events.onStateChanged?.()
      const buffered = this.pendingChunks
      this.pendingChunks = []
      this.pendingSamples = 0
      for (const chunk of buffered) this.enqueueLocalFeed(session, chunk)
      return session
    }).catch(err => {
      this.sessionInitPromise = null
      this.events.onLoading?.(false)
      this.events.onError?.(this.redact(`本地 ASR 初始化失败：${errorMessageOf(err)}`))
      this.listening = false
      this.ownerSymbol = null
      this.stopEndpointTimer()
      this.events.onListeningChanged?.(false, this.micMode)
      this.events.onStateChanged?.()
      return null
    })
    this.sessionInitPromise = task
    return task
  }

  private enqueueLocalFeed(session: LocalStreamingSession, pcm: Float32Array): void {
    this.feedChain = this.feedChain.then(() => session.feed(pcm)).catch(err => {
      const message = this.redact(`ASR 音频处理失败：${errorMessageOf(err)}`)
      const now = Date.now()
      if (message === this.lastFeedErrorText && now - this.lastFeedErrorAt < 4000) return
      this.lastFeedErrorAt = now
      this.lastFeedErrorText = message
      this.events.onError?.(message)
    })
  }

  handleAudio(ownerId: symbol, pcmBytes: Uint8Array): void {
    if (!this.listening || this.ownerSymbol !== ownerId) return
    if (pcmBytes.byteLength === 0 || pcmBytes.byteLength % 4 !== 0 || pcmBytes.byteLength > 8 * 1024 * 1024) return
    const cfg = this.getConfig()
    if (cfg.asr.backend === 'webspeech') return
    const copy = new Uint8Array(pcmBytes.byteLength)
    copy.set(pcmBytes)
    const pcm = new Float32Array(copy.buffer)
    const rms = computeRms(pcm)
    if (rms >= cfg.voice.silenceRms) {
      this.events.onSpeechActivity?.()
      this.hasSpeech = true
      this.lastSpeechAt = Date.now()
    }
    if (cfg.asr.backend === 'local') {
      const session = this.localSession
      if (session) this.enqueueLocalFeed(session, pcm)
      else if (this.pendingSamples < 15 * 16000) {
        this.pendingChunks.push(pcm)
        this.pendingSamples += pcm.length
      }
      this.utteranceSamples += pcm.length
      if (this.utteranceSamples > 55 * 16000) void this.finalizeUtterance('max_length')
    } else {
      this.utterancePcm.push(pcm)
      this.utteranceSamples += pcm.length
      if (this.hasSpeech && this.utteranceSamples > 55 * 16000) void this.finalizeUtterance('max_length')
    }
  }

  handleExternalText(text: string, isFinal: boolean): void {
    const clean = text.trim()
    const lang = this.currentAsrLanguage()
    if (!isFinal) {
      this.utteranceText = clean
      this.events.onPartial?.({ text: clean, segments: clean ? splitAsrSentences(clean, lang) : [] })
      return
    }
    const cfg = this.getConfig()
    const rawText = applyReplacements(clean, parseReplacementText(cfg.asr.replacementsText)).trim()
    if (!rawText) {
      this.events.onUtteranceEmpty?.()
      return
    }
    const segments = splitAsrSentences(rawText, lang)
    this.events.onFinal?.({ text: rawText, rawText, segments, polished: false, reason: 'webspeech', mode: this.micMode, lang })
  }

  private startEndpointTimer(): void {
    this.stopEndpointTimer()
    this.endpointTimer = setInterval(() => {
      if (!this.listening || this.finalizing || !this.hasSpeech) return
      const cfg = this.getConfig()
      if (cfg.asr.backend === 'webspeech' || this.micMode === 'hold') return
      if (Date.now() - this.lastSpeechAt >= cfg.asr.silenceMs) void this.finalizeUtterance('silence')
    }, 120)
    this.endpointTimer.unref?.()
  }

  private stopEndpointTimer(): void {
    if (this.endpointTimer) clearInterval(this.endpointTimer)
    this.endpointTimer = null
  }

  suspendListening(): void {
    if (!this.listening) return
    this.listening = false
    this.ownerSymbol = null
    this.stopEndpointTimer()
    if (this.crashRecoveryTimer) {
      clearTimeout(this.crashRecoveryTimer)
      this.crashRecoveryTimer = null
    }
    this.sessionGen += 1
    const session = this.localSession
    const hadPending = this.localSession !== null || this.sessionInitPromise !== null
    this.localSession = null
    this.sessionInitPromise = null
    this.pendingChunks = []
    this.pendingSamples = 0
    if (session) void session.close().catch(() => undefined)
    if (hadPending) this.events.onLoading?.(false)
    this.events.onListeningChanged?.(false, this.micMode)
    this.events.onStateChanged?.()
  }

  async stopListening(): Promise<void> {
    this.listening = false
    this.ownerSymbol = null
    this.stopEndpointTimer()
    if (this.crashRecoveryTimer) {
      clearTimeout(this.crashRecoveryTimer)
      this.crashRecoveryTimer = null
    }
    const cfg = this.getConfig()
    const hasContent = cfg.asr.backend !== 'webspeech' && (Boolean(this.utteranceText.trim()) || (this.hasSpeech && this.utteranceSamples > 4000))
    if (hasContent) await this.finalizeUtterance('mic_stop')
    else this.resetUtteranceBuffers()
    if (this.localSession) {
      const s = this.localSession
      this.localSession = null
      await s.close().catch(() => undefined)
    }
    this.sessionInitPromise = null
    this.sessionGen += 1
    this.pendingChunks = []
    this.pendingSamples = 0
    this.events.onPartial?.({ text: '', segments: [] })
    this.events.onListeningChanged?.(false, this.micMode)
    this.events.onStateChanged?.()
  }

  async cancelUtterance(): Promise<void> {
    this.resetUtteranceBuffers()
    this.pendingChunks = []
    this.pendingSamples = 0
    if (this.localSession) await this.localSession.reset().catch(() => undefined)
    this.events.onUtteranceCancelled?.()
    this.events.onPartial?.({ text: '', segments: [] })
    if (this.micMode !== 'toggle' && this.listening) this.suspendListening()
  }

  startBargeIn(ownerId: symbol, preRollPcm?: Float32Array): void {
    this.ownerSymbol = ownerId
    this.resetUtteranceBuffers()
    this.pendingChunks = []
    this.pendingSamples = 0
    if (!this.listening) {
      this.listening = true
      this.startEndpointTimer()
      this.events.onListeningChanged?.(true, this.micMode)
      this.events.onStateChanged?.()
    }
    if (preRollPcm && preRollPcm.length > 0) {
      this.hasSpeech = true
      this.lastSpeechAt = Date.now()
      if (this.getConfig().asr.backend === 'local') {
        void this.ensureLocalSessionForListening().then(session => {
          if (session) this.enqueueLocalFeed(session, preRollPcm)
        })
      } else {
        this.utterancePcm.push(preRollPcm)
        this.utteranceSamples += preRollPcm.length
      }
    }
  }

  private async finalizeUtterance(reason: string): Promise<void> {
    if (this.finalizing) return
    this.finalizing = true
    const cfg = this.getConfig()
    const pcmSnapshot = concatFloat32(this.utterancePcm)
    const fallbackPreview = this.utteranceText
    this.utterancePcm = []
    this.utteranceSamples = 0
    this.resetUtteranceBuffers()
    this.events.onPartial?.({ text: '', segments: [] })
    const oldSession = this.localSession
    const oldInit = this.sessionInitPromise
    this.localSession = null
    this.sessionInitPromise = null
    this.sessionGen += 1
    try {
      const rawText = await this.resolveUtteranceText(cfg, oldSession, oldInit, fallbackPreview, pcmSnapshot)
      if (!rawText.trim()) {
        if (this.micMode !== 'toggle' && this.listening && reason !== 'max_length') this.suspendListening()
        this.events.onUtteranceEmpty?.()
        return
      }
      const { text: finalText, polished } = await this.maybePolish(cfg, rawText)
      const lang = normalizeLanguageTag(cfg.asr.localLanguage)
      this.events.onFinal?.({
        text: finalText,
        rawText,
        segments: splitAsrSentences(finalText, lang),
        polished,
        reason,
        mode: this.micMode,
        lang,
      })
    } finally {
      this.finalizing = false
    }
  }

  private async resolveUtteranceText(
    cfg: AppConfig,
    oldSession: LocalStreamingSession | null,
    oldInit: Promise<LocalStreamingSession | null> | null,
    fallbackPreview: string,
    pcmSnapshot: Float32Array,
  ): Promise<string> {
    if (cfg.asr.backend === 'local') {
      let rawText = ''
      if (oldSession) {
        await this.feedChain.catch(() => undefined)
        const res = await oldSession.finalize().catch(() => null)
        rawText = res ? res.text : ''
        await oldSession.close().catch(() => undefined)
      } else if (oldInit) {
        const ready = await oldInit.catch(() => null)
        if (ready) {
          await ready.finalize().catch(() => null)
          await ready.close().catch(() => undefined)
        }
      }
      if (this.listening) this.ensureLocalSessionForListening()
      return applyReplacements(rawText || fallbackPreview, parseReplacementText(cfg.asr.replacementsText)).trim()
    }
    this.events.onTranscribing?.(true)
    try {
      if (pcmSnapshot.length < 2400 || cfg.asr.backend === 'webspeech') return ''
      const raw = await this.manager.transcribeCloud(cfg.asr, {
        pcm: pcmSnapshot,
        language: cfg.asr.localLanguage,
        signal: new AbortController().signal,
      })
      return raw.trim()
    } catch (err) {
      this.events.onError?.(this.redact(`语音识别失败：${errorMessageOf(err)}`))
      return ''
    } finally {
      this.events.onTranscribing?.(false)
    }
  }

  private async maybePolish(cfg: AppConfig, rawText: string): Promise<{ text: string; polished: boolean }> {
    if (!cfg.polish.enabled) return { text: rawText, polished: false }
    this.events.onPolishing?.(true)
    try {
      const res = await polishTranscript(rawText, {
        baseUrl: cfg.polish.baseUrl.trim() || cfg.llm.baseUrl,
        model: cfg.polish.model.trim() || cfg.llm.model,
        apiKey: cfg.polish.apiKey,
        timeoutMs: cfg.polish.timeoutMs,
        systemPrompt: cfg.polish.systemPrompt || undefined,
      })
      return { text: res.text, polished: res.polished }
    } finally {
      this.events.onPolishing?.(false)
    }
  }

  async prepareLocalModels(): Promise<{ started: boolean }> {
    const cfg = this.getConfig()
    void this.manager.prepareLocal(cfg.asr, p => this.events.onModelProgress?.(p)).then(() => {
      this.manager.refreshRules()
      this.events.onModelReady?.()
    }).catch(err => {
      this.events.onModelError?.(this.redact(errorMessageOf(err)))
    })
    return { started: true }
  }

  async modelStatus(): Promise<Record<string, { ready: boolean; bytes: number }>> {
    const out: Record<string, { ready: boolean; bytes: number }> = {}
    for (const key of ['zh', 'en', 'vad', 'sense'] as const) {
      const p = modelPathsFor(key, this.modelCacheDir)
      const candidates = [p.encoder, p.decoder, p.joiner, p.tokens, p.vadModel, p.model, p.modelTokens].filter((s): s is string => Boolean(s))
      out[key] = await fileSetStatus(candidates)
    }
    const cfg = this.getConfig()
    const modelKey = `whisper-${cfg.asr.whisperModel}` as ModelKey
    out[modelKey] = await fileSetStatus([whisperModelPath(this.modelCacheDir, cfg.asr.whisperModel, cfg.asr.whisperModelPath)])
    return out
  }

  async close(): Promise<void> {
    this.stopEndpointTimer()
    if (this.crashRecoveryTimer) {
      clearTimeout(this.crashRecoveryTimer)
      this.crashRecoveryTimer = null
    }
    this.listening = false
    this.ownerSymbol = null
    await this.manager.closeLocal().catch(() => undefined)
  }
}

async function fileSetStatus(candidates: readonly string[]): Promise<{ ready: boolean; bytes: number }> {
  let bytes = 0
  let ready = candidates.length > 0
  for (const f of candidates) {
    const st = await stat(f).catch(() => null)
    if (!st || !st.isFile()) { ready = false; break }
    bytes += st.size
  }
  return { ready, bytes }
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  const step = Math.max(1, Math.floor(samples.length / 2048))
  let count = 0
  for (let i = 0; i < samples.length; i += step) {
    const v = samples[i]
    sum += v * v
    count += 1
  }
  return Math.sqrt(sum / Math.max(1, count))
}

export class AsrManager {
  readonly cacheDir: string
  private readonly childPath: string
  private readonly senseWorkerPath: string
  private client: LocalAsrClient | null = null
  private activeSession: LocalStreamingSession | null = null
  private preparePromise: Promise<void> | null = null
  private activeOnPartial: ((p: { text: string; speaking: boolean; silenceMs: number }) => void) | undefined
  private rules: AsrReplacementRule[] = []
  private whisper = new WhisperAsr()
  private onCrashCallback: ((msg: string) => void) | undefined

  constructor(private readonly opts: {
    modelCacheDir: string
    replacements: () => AsrReplacementRule[]
  }) {
    this.cacheDir = opts.modelCacheDir
    this.rules = opts.replacements()
    const here = dirname(fileURLToPath(import.meta.url))
    this.childPath = join(here, 'asr', 'local-child.mjs')
    this.senseWorkerPath = join(here, 'asr', 'sense-worker.mjs')
  }

  refreshRules(): void { this.rules = this.opts.replacements() }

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

  async prepareLocal(
    cfg: AppConfig['asr'],
    onProgress?: (p: { key: ModelKey; file: string; percent: number }) => void,
  ): Promise<void> {
    if (cfg.backend === 'whisper') {
      await this.ensureWhisperModel(cfg, onProgress)
      return
    }
    if (cfg.backend !== 'local') return
    if (this.preparePromise) return this.preparePromise
    const task = (async () => {
      const language = normalizeLanguageTag(cfg.localLanguage)
      const streamingEnabled = !isSenseVoiceRequiredLanguage(language)
      const useSenseVoice = cfg.useSenseVoice || !streamingEnabled
      const progress = onProgress ?? (() => undefined)
      if (streamingEnabled && !hasCustomStreamingModel(cfg)) {
        await ensureModel(language === 'en' ? 'en' : 'zh', {
          cacheDir: this.cacheDir,
          preferredHost: cfg.modelHost,
          onProgress: p => progress({ key: p.key, file: p.file, percent: p.percent }),
        })
      }
      if (!cfg.vadModelPath.trim()) {
        await ensureModel('vad', {
          cacheDir: this.cacheDir,
          preferredHost: cfg.modelHost,
          onProgress: p => progress({ key: p.key, file: p.file, percent: p.percent }),
        })
      }
      if (useSenseVoice && !hasCustomSenseModel(cfg)) {
        await ensureModel('sense', {
          cacheDir: this.cacheDir,
          preferredHost: cfg.modelHost,
          onProgress: p => progress({ key: p.key, file: p.file, percent: p.percent }),
        })
      }
      await this.getClient().ensureReady(this.buildInitConfig(cfg))
    })()
    this.preparePromise = task
    try {
      await task
    } finally {
      if (this.preparePromise === task) this.preparePromise = null
    }
  }

  private async ensureWhisperModel(cfg: AppConfig['asr'], onProgress?: (p: { key: ModelKey; file: string; percent: number }) => void): Promise<void> {
    if (cfg.whisperModelPath.trim()) return
    const key = `whisper-${cfg.whisperModel}` as ModelKey
    await ensureModel(key, {
      cacheDir: this.cacheDir,
      preferredHost: cfg.modelHost,
      onProgress: p => onProgress?.({ key: p.key, file: p.file, percent: p.percent }),
    })
  }

  private buildInitConfig(cfg: AppConfig['asr']): LocalChildInitConfig {
    const language: AsrLanguage = normalizeLanguageTag(cfg.localLanguage)
    const streamingEnabled = !isSenseVoiceRequiredLanguage(language)
    const useSenseVoice = cfg.useSenseVoice || !streamingEnabled
    const streamPaths = streamingEnabled ? resolveStreamingPaths(cfg, this.cacheDir, language) : undefined
    const vadModel = cfg.vadModelPath.trim() || modelPathsFor('vad', this.cacheDir).vadModel!
    const sensePaths = useSenseVoice ? resolveSensePaths(cfg, this.cacheDir) : undefined
    return {
      encoder: streamPaths?.encoder ?? '',
      decoder: streamPaths?.decoder ?? '',
      joiner: streamPaths?.joiner ?? '',
      tokens: streamPaths?.tokens ?? '',
      vadModel,
      language,
      streamingEnabled,
      senseLanguage: language,
      finalizePadSec: streamPaths?.finalizePadSec ?? 0.5,
      silenceMs: cfg.silenceMs,
      useSenseVoice,
      senseITN: cfg.senseITN,
      senseModel: sensePaths?.model,
      senseTokens: sensePaths?.tokens,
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
    await this.whisper.release().catch(() => undefined)
  }

  async transcribeCloud(cfg: AppConfig['asr'], input: BatchTranscribeInput): Promise<string> {
    if (input.pcm.length === 0) return ''
    const wav = encodeWavPcm16(input.pcm, 16000)
    const raw = await this.dispatchCloud(cfg, input, wav)
    return applyReplacements(raw, this.rules).trim()
  }

  private async dispatchCloud(cfg: AppConfig['asr'], input: BatchTranscribeInput, wav: Uint8Array): Promise<string> {
    const language = input.language || 'auto'
    if (cfg.backend === 'openai') {
      return transcribeOpenAICompatible({
        audio: wav, mimeType: 'audio/wav', language,
        endpoint: cfg.openaiEndpoint.trim(), model: cfg.openaiModel.trim(),
        credential: cfg.openaiApiKey || undefined, signal: input.signal,
      })
    }
    if (cfg.backend === 'dashscope') {
      return transcribeDashScopeAsr({
        audio: wav, mimeType: 'audio/wav', language,
        endpoint: defaultDashScopeEndpoint(cfg.dashscopeHost || undefined),
        model: cfg.dashscopeModel.trim(), credential: cfg.dashscopeApiKey, signal: input.signal,
      })
    }
    if (cfg.backend === 'mimo') {
      const endpoint = cfg.mimoService === 'custom'
        ? cfg.mimoCustomEndpoint.trim()
        : mimoEndpoint(cfg.mimoService === 'token-plan' ? 'token-plan' : 'api', cfg.mimoCluster || 'cn')
      return transcribeMimoAsr({
        audio: wav, mimeType: 'audio/wav', language, endpoint,
        model: cfg.mimoModel.trim(), credential: cfg.mimoApiKey, signal: input.signal,
      })
    }
    if (cfg.backend === 'deepgram') {
      return transcribeDeepgramAsr({
        audio: wav, mimeType: 'audio/wav', language,
        endpoint: cfg.deepgramEndpoint.trim(), model: cfg.deepgramModel.trim(),
        credential: cfg.deepgramApiKey, signal: input.signal,
      })
    }
    if (cfg.backend === 'tencent') {
      return transcribeTencentCloudRecording({
        audio: wav, engineType: cfg.tencentEngineType.trim(),
        appId: cfg.tencentAppId.trim(), secretId: cfg.tencentSecretId, secretKey: cfg.tencentSecretKey,
        signal: input.signal,
      })
    }
    if (cfg.backend === 'volcengine') {
      return transcribeVolcengineRecording({
        audio: wav, language, resourceId: cfg.volcengineResourceId.trim(),
        credential: cfg.volcengineApiKey, signal: input.signal,
      })
    }
    if (cfg.backend === 'whisper') {
      await this.ensureWhisperModel(cfg)
      const modelPath = whisperModelPath(this.cacheDir, cfg.whisperModel, cfg.whisperModelPath)
      return this.whisper.transcribe(input.pcm, {
        modelPath,
        acceleration: cfg.whisperAcceleration,
        language,
        prompt: cfg.whisperPrompt,
        signal: input.signal,
      })
    }
    if (cfg.backend === 'webspeech') return ''
    throw new AppError('asr_backend_invalid', `Unknown ASR backend: ${cfg.backend}`)
  }
}

function hasCustomStreamingModel(cfg: AppConfig['asr']): boolean {
  return Boolean(cfg.localModelDir.trim() || cfg.localEncoderPath.trim() || cfg.localDecoderPath.trim() || cfg.localJoinerPath.trim() || cfg.localTokensPath.trim())
}

function hasCustomSenseModel(cfg: AppConfig['asr']): boolean {
  return Boolean(cfg.senseModelPath.trim() || cfg.senseTokensPath.trim())
}

function pickExisting(dir: string, names: readonly string[]): string {
  for (const name of names) {
    const p = join(dir, name)
    if (existsSync(p)) return p
  }
  return join(dir, names[0] ?? '')
}

function resolveStreamingPaths(cfg: AppConfig['asr'], cacheDir: string, language: AsrLanguage): { encoder: string; decoder: string; joiner: string; tokens: string; finalizePadSec: number } {
  if (!hasCustomStreamingModel(cfg)) {
    const p = modelPathsFor(language === 'en' ? 'en' : 'zh', cacheDir)
    return { encoder: p.encoder!, decoder: p.decoder!, joiner: p.joiner!, tokens: p.tokens!, finalizePadSec: p.finalizePadSec }
  }
  const dir = cfg.localModelDir.trim()
  const encoder = cfg.localEncoderPath.trim() || (dir ? pickExisting(dir, ['encoder.int8.onnx', 'encoder.onnx']) : '')
  const decoder = cfg.localDecoderPath.trim() || (dir ? pickExisting(dir, ['decoder.onnx']) : '')
  const joiner = cfg.localJoinerPath.trim() || (dir ? pickExisting(dir, ['joiner.int8.onnx', 'joiner.onnx']) : '')
  const tokens = cfg.localTokensPath.trim() || (dir ? pickExisting(dir, ['tokens.txt']) : '')
  const missing = [encoder, decoder, joiner, tokens].some(p => !p || !existsSync(p))
  if (missing) throw new AppError('asr_model_missing', '自定义本地流式 ASR 模型文件不完整，请检查目录或 encoder/decoder/joiner/tokens 路径')
  return { encoder, decoder, joiner, tokens, finalizePadSec: 0.5 }
}

function resolveSensePaths(cfg: AppConfig['asr'], cacheDir: string): { model: string; tokens: string } {
  if (hasCustomSenseModel(cfg)) {
    const model = cfg.senseModelPath.trim()
    const tokens = cfg.senseTokensPath.trim()
    if (!model || !tokens || !existsSync(model) || !existsSync(tokens)) {
      throw new AppError('asr_model_missing', '自定义 SenseVoice 模型或 tokens 路径不存在')
    }
    return { model, tokens }
  }
  const p = modelPathsFor('sense', cacheDir)
  return { model: p.model!, tokens: p.modelTokens! }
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
    if (!this.closed && !this.finalized) this.onPartial({ text: r.text, speaking: r.speaking, silenceMs: r.silenceMs })
  }

  async finalize(): Promise<{ text: string; rawText: string; refinedBySenseVoice: boolean; durationMs: number }> {
    if (this.finalized) throw new AppError('asr_already_finalized', 'Segment already finalized')
    this.finalized = true
    const r = await this.client.finalize(this.streamId)
    return { text: r.text.trim(), rawText: r.text.trim(), refinedBySenseVoice: r.refinedBySenseVoice, durationMs: r.durationMs }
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
