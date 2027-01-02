import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { AppConfig } from '../config.js'
import { parseReplacementText } from '../config.js'
import { errorMessageOf } from '../errors.js'
import { polishTranscript } from '../polish/polish.js'
import { modelPathsFor } from './model-download.js'
import { applyReplacements } from './replacements.js'
import { AsrManager, type LocalStreamingSession } from './router.js'
import { normalizeLanguageTag, splitAsrSentences, type AsrLanguage } from './sentences.js'
import { concatFloat32 } from './wav.js'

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
  /** Voice energy above the configured threshold while listening (used for auto-submit pause policy). */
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
  /** Injectable manager for standalone tests; defaults to a real AsrManager. */
  manager?: Pick<AsrManager, 'prepareLocal' | 'createLocalSession' | 'transcribeCloud' | 'closeLocal' | 'refreshRules'>
  modelCacheDir?: string
}

/**
 * Independent ASR service: microphone stream → utterance buffers → text segments.
 * It never knows about TTS, the agent loop, or chat history; consumers subscribe to events.
 */
export class AsrService {
  readonly manager: Pick<AsrManager, 'prepareLocal' | 'createLocalSession' | 'transcribeCloud' | 'closeLocal' | 'refreshRules'>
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

  isListening(): boolean {
    return this.listening
  }

  getMode(): MicMode {
    return this.micMode
  }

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

  /** Begin listening. This only touches ASR state; it never cancels TTS or the agent. */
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
    } else {
      this.events.onNotice?.(`已开启 ${cfg.asr.backend} 云端识别，说完话自动上传识别`)
    }
  }

  private ensureLocalSessionForListening(): Promise<LocalStreamingSession | null> {
    if (this.localSession) return Promise.resolve(this.localSession)
    if (this.sessionInitPromise) return this.sessionInitPromise

    const myGen = ++this.sessionGen
    this.events.onLoading?.(true, '正在准备本地 ASR 模型（首次需下载模型，已缓存则秒开）…')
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
        this.events.onError?.(this.redact(
          `本地 ASR 子进程异常退出：${msg}${restarting ? '（正在自动重启，麦克风保持开启）' : '（可在设置中重新开启麦克风）'}`,
        ))
        this.events.onStateChanged?.()
        if (restarting) {
          if (this.crashRecoveryTimer) clearTimeout(this.crashRecoveryTimer)
          this.crashRecoveryTimer = setTimeout(() => {
            this.crashRecoveryTimer = null
            if (this.listening && !this.localSession && !this.sessionInitPromise) {
              void this.ensureLocalSessionForListening()
            }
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
      // One broken child rejects every following 100ms chunk; surface the error once per burst.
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
    const copy = new Uint8Array(pcmBytes.byteLength)
    copy.set(pcmBytes)
    const pcm = new Float32Array(copy.buffer)
    const rms = computeRms(pcm)
    const cfg = this.getConfig()

    if (rms >= cfg.voice.silenceRms) {
      this.events.onSpeechActivity?.()
      this.hasSpeech = true
      this.lastSpeechAt = Date.now()
    }

    if (cfg.asr.backend === 'local') {
      const session = this.localSession
      if (session) {
        this.enqueueLocalFeed(session, pcm)
      } else if (this.pendingSamples < 15 * 16000) {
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

  private startEndpointTimer(): void {
    this.stopEndpointTimer()
    this.endpointTimer = setInterval(() => {
      if (!this.listening || this.finalizing || !this.hasSpeech) return
      const cfg = this.getConfig()
      // Hold mode only finalizes on explicit release.
      if (this.micMode === 'hold') return
      if (Date.now() - this.lastSpeechAt >= cfg.asr.silenceMs) {
        void this.finalizeUtterance('silence')
      }
    }, 120)
    this.endpointTimer.unref?.()
  }

  private stopEndpointTimer(): void {
    if (this.endpointTimer) clearInterval(this.endpointTimer)
    this.endpointTimer = null
  }

  /**
   * Stop accepting audio but keep the final transcript already produced.
   * Used by upper layers (e.g. after a "once" final) without touching other subsystems.
   */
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
    const hasContent = Boolean(this.utteranceText.trim()) || (this.hasSpeech && this.utteranceSamples > 4000)
    if (hasContent) {
      await this.finalizeUtterance('mic_stop')
    } else {
      this.resetUtteranceBuffers()
    }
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
    if (this.micMode !== 'toggle' && this.listening) {
      this.suspendListening()
    }
  }

  /** Start a fresh utterance (optionally primed with pre-roll PCM). Only touches ASR state. */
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

  /** Called on VAD silence, mic release, or max length. Emits onFinal / onUtteranceEmpty. */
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
      let rawText = ''
      if (cfg.asr.backend === 'local') {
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
        if (this.listening) {
          // Prepare next utterance session right away (child stays warm, new streamId).
          this.ensureLocalSessionForListening()
        }
        rawText = applyReplacements(rawText || fallbackPreview, parseReplacementText(cfg.asr.replacementsText)).trim()
      } else {
        this.events.onTranscribing?.(true)
        try {
          if (pcmSnapshot.length < 2400) {
            rawText = ''
          } else {
            rawText = await this.manager.transcribeCloud(cfg.asr, {
              pcm: pcmSnapshot,
              language: normalizeLanguageTag(cfg.asr.localLanguage),
              signal: new AbortController().signal,
            })
          }
        } catch (err) {
          this.events.onError?.(this.redact(`云端识别失败：${errorMessageOf(err)}`))
          rawText = ''
        } finally {
          this.events.onTranscribing?.(false)
        }
        rawText = rawText.trim()
      }

      if (!rawText.trim()) {
        if (this.micMode !== 'toggle' && this.listening && reason !== 'max_length') {
          this.suspendListening()
        }
        this.events.onUtteranceEmpty?.()
        return
      }

      let finalText = rawText
      let polished = false
      if (cfg.polish.enabled) {
        this.events.onPolishing?.(true)
        try {
          const res = await polishTranscript(rawText, {
            baseUrl: cfg.polish.baseUrl.trim() || cfg.llm.baseUrl,
            model: cfg.polish.model.trim() || cfg.llm.model,
            apiKey: cfg.polish.apiKey,
            timeoutMs: cfg.polish.timeoutMs,
            systemPrompt: cfg.polish.systemPrompt || undefined,
          })
          finalText = res.text
          polished = res.polished
        } finally {
          this.events.onPolishing?.(false)
        }
      }

      const lang = normalizeLanguageTag(cfg.asr.localLanguage)
      const segments = splitAsrSentences(finalText, lang)
      this.events.onFinal?.({
        text: finalText,
        rawText,
        segments,
        polished,
        reason,
        mode: this.micMode,
        lang,
      })
    } finally {
      this.finalizing = false
    }
  }

  async prepareLocalModels(): Promise<{ started: boolean }> {
    const cfg = this.getConfig()
    void this.manager.prepareLocal(cfg.asr, p => {
      this.events.onModelProgress?.(p)
    }).then(() => {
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
      let bytes = 0
      let ready = candidates.length > 0
      for (const f of candidates) {
        const st = await stat(f).catch(() => null)
        if (!st || !st.isFile()) { ready = false; break }
        bytes += st.size
      }
      out[key] = { ready, bytes }
    }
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
