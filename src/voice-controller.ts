import type { ConfigManager, AppConfig } from './config.js'
import { parseReplacementText } from './config.js'
import { AsrManager, type LocalStreamingSession } from './asr/router.js'
import { applyReplacements } from './asr/replacements.js'
import { concatFloat32 } from './asr/wav.js'
import { joinVoiceText, normalizeLanguageTag, splitAsrSentences, type AsrLanguage } from './asr/sentences.js'
import { modelPathsFor } from './asr/model-download.js'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { AgentSessionRunner } from './agent/loop.js'
import { TtsQueue } from './tts/queue.js'
import { sanitizeForSpeech } from './tts/segmenter.js'
import { SentenceSegmenter } from './tts/segmenter.js'
import { createDynamicTts, type DynamicTtsHandle } from './tts/factory.js'
import { EdgeTtsEngine } from './tts/edge.js'
import { OpenAiTtsEngine } from './tts/openai.js'
import type { TtsEngine } from './tts/types.js'
import { polishTranscript } from './polish/polish.js'
import { streamChatCompletion } from './agent/llm-client.js'
import { errorMessageOf, AppError } from './errors.js'
import { redactSecrets } from './redact.js'

export interface VoiceControllerHooks {
  broadcast: (message: Record<string, unknown>) => void
  sendToOwner: (ownerToken: symbol, message: Record<string, unknown>) => void
}

export type MicMode = 'toggle' | 'hold' | 'once'

interface ActiveTurnInfo {
  turnId: string
}

export class VoiceController {
  readonly asr: AsrManager
  readonly runner: AgentSessionRunner
  private readonly tts: DynamicTtsHandle
  private readonly ttsQueue: TtsQueue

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

  private turnChain: Promise<void> = Promise.resolve()
  private activeTurn: ActiveTurnInfo | null = null
  private ttsSynthBusy = false
  private pendingAutoSubmitText = ''
  private autoSubmitTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly projectDir: string,
    private readonly config: ConfigManager,
    private readonly hooks: VoiceControllerHooks,
  ) {
    this.asr = new AsrManager({
      modelCacheDir: join(projectDir, 'models'),
      replacements: () => parseReplacementText(this.config.get().asr.replacementsText),
    })
    this.runner = new AgentSessionRunner({
      getConfig: () => this.config.get(),
      projectDir: this.projectDir,
    })
    this.tts = createDynamicTts(() => this.config.get().tts)
    this.ttsQueue = new TtsQueue(this.tts.engine, {
      onAudio: (frame) => {
        this.hooks.broadcast({
          type: 'tts_audio',
          turnId: frame.turnId,
          seq: frame.seq,
          text: frame.text,
          mime: frame.mime,
          data: frame.buf.toString('base64'),
        })
      },
      onError: (info) => {
        this.hooks.broadcast({ type: 'tts_error', turnId: info.turnId, message: redactSecrets(info.message, this.knownSecrets()) })
      },
      onIdle: (turnId) => {
        this.ttsSynthBusy = false
        this.hooks.broadcast({ type: 'tts_idle', turnId })
        this.broadcastState()
      },
    }, { maxRetries: 1, retryDelayMs: 300 })

    // Swap TtsQueue's underlying engine reference dynamically via proxy-like delegation.
    ;(this.ttsQueue as unknown as { engine: TtsEngine }).engine = new Proxy({} as TtsEngine, {
      get: (_target, prop: string) => {
        const current = this.tts.engine as unknown as Record<string, unknown>
        const value = current[prop]
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(current) : value
      },
    })
  }

  private knownSecrets(): string[] {
    const cfg = this.config.get()
    return [cfg.llm.apiKey, cfg.asr.openaiApiKey, cfg.asr.dashscopeApiKey, cfg.asr.mimoApiKey, cfg.tts.openaiApiKey, cfg.polish.apiKey].filter(Boolean)
  }

  private broadcastState(): void {
    this.hooks.broadcast({
      type: 'state',
      listening: this.listening,
      mode: this.micMode,
      agentBusy: this.runner.isRunning,
      ttsBusy: this.ttsSynthBusy,
    })
  }

  private resetUtteranceBuffers(): void {
    this.utteranceEpoch += 1
    this.utteranceText = ''
    this.utterancePcm = []
    this.utteranceSamples = 0
    this.hasSpeech = false
    this.lastSpeechAt = Date.now()
  }

  /** Handle start_listening from browser. ownerId identifies the WebSocket connection. */
  async startListening(ownerId: symbol, mode?: MicMode): Promise<void> {
    if (mode) this.micMode = mode
    // Explicitly opening mic cancels any ongoing reply/TTS so user can speak right away.
    if (this.runner.isRunning || this.ttsSynthBusy) this.interruptAll()

    this.listening = true
    this.ownerSymbol = ownerId
    this.pendingChunks = []
    this.pendingSamples = 0
    this.resetUtteranceBuffers()
    this.startEndpointTimer()
    this.hooks.broadcast({ type: 'listening_changed', active: true, mode: this.micMode })
    this.broadcastState()

    const cfg = this.config.get()
    if (cfg.asr.backend === 'local') {
      this.ensureLocalSessionForListening()
    } else {
      this.hooks.broadcast({ type: 'asr_notice', message: `已开启 ${cfg.asr.backend} 云端识别，说完话自动上传识别` })
    }
  }

  private ensureLocalSessionForListening(): Promise<LocalStreamingSession | null> {
    if (this.localSession) return Promise.resolve(this.localSession)
    if (this.sessionInitPromise) return this.sessionInitPromise

    const myGen = ++this.sessionGen
    this.hooks.broadcast({ type: 'asr_loading', loading: true, message: '正在准备本地 ASR 模型（首次需下载模型，已缓存则秒开）…' })
    const task = this.asr.createLocalSession(this.config.get().asr, {
      onPartial: (p) => {
        if (!this.listening || myGen !== this.sessionGen) return
        this.utteranceText = p.text
        if (p.speaking) {
          this.hasSpeech = true
          this.lastSpeechAt = Date.now()
        }
        this.hooks.broadcast({ type: 'asr_partial', text: p.text, segments: p.text ? splitAsrSentences(p.text, this.currentAsrLanguage()) : [], speaking: p.speaking })
      },
      onCrash: (msg) => {
        if (myGen !== this.sessionGen) return
        this.localSession = null
        this.sessionInitPromise = null
        const restarting = this.listening && this.config.get().asr.backend === 'local'
        this.hooks.broadcast({
          type: 'asr_error',
          message: redactSecrets(
            `本地 ASR 子进程异常退出：${msg}${restarting ? '（正在自动重启，麦克风保持开启）' : '（可在设置中重新开启麦克风）'}`,
            this.knownSecrets(),
          ),
        })
        this.broadcastState()
        if (restarting) {
          // Long monologues keep streaming through a fatal WASM trap: rebuild the child + session
          // so the rest of the speech is still recognised instead of being dropped silently.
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
      this.hooks.broadcast({ type: 'asr_loading', loading: false })
      this.broadcastState()
      const buffered = this.pendingChunks
      this.pendingChunks = []
      this.pendingSamples = 0
      for (const chunk of buffered) this.enqueueLocalFeed(session, chunk)
      return session
    }).catch(err => {
      this.sessionInitPromise = null
      this.hooks.broadcast({ type: 'asr_loading', loading: false })
      this.hooks.broadcast({ type: 'asr_error', message: redactSecrets(`本地 ASR 初始化失败：${errorMessageOf(err)}`, this.knownSecrets()) })
      this.listening = false
      this.ownerSymbol = null
      this.stopEndpointTimer()
      this.hooks.broadcast({ type: 'listening_changed', active: false })
      this.broadcastState()
      return null
    })
    this.sessionInitPromise = task
    return task
  }

  private enqueueLocalFeed(session: LocalStreamingSession, pcm: Float32Array): void {
    this.feedChain = this.feedChain.then(() => session.feed(pcm)).catch(err => {
      const message = redactSecrets(`ASR 音频处理失败：${errorMessageOf(err)}`, this.knownSecrets())
      // One broken child rejects every following 100ms chunk; surface the error once per burst.
      const now = Date.now()
      if (message === this.lastFeedErrorText && now - this.lastFeedErrorAt < 4000) return
      this.lastFeedErrorAt = now
      this.lastFeedErrorText = message
      this.hooks.broadcast({ type: 'asr_error', message })
    })
  }

  handleAudio(ownerId: symbol, pcmBytes: Uint8Array): void {
    if (!this.listening || this.ownerSymbol !== ownerId) return
    if (pcmBytes.byteLength === 0 || pcmBytes.byteLength % 4 !== 0 || pcmBytes.byteLength > 8 * 1024 * 1024) return
    const copy = new Uint8Array(pcmBytes.byteLength)
    copy.set(pcmBytes)
    const pcm = new Float32Array(copy.buffer)
    const rms = computeRms(pcm)

    const cfg = this.config.get()
    if (cfg.asr.backend === 'local') {
      const session = this.localSession
      if (session) {
        this.enqueueLocalFeed(session, pcm)
      } else if (this.pendingSamples < 15 * 16000) {
        this.pendingChunks.push(pcm)
        this.pendingSamples += pcm.length
      }
      if (rms >= cfg.voice.silenceRms) {
        if (this.autoSubmitTimer) {
          clearTimeout(this.autoSubmitTimer)
          this.autoSubmitTimer = null
          this.hooks.broadcast({ type: 'auto_submit_paused', text: this.pendingAutoSubmitText })
        }
        this.hasSpeech = true
        this.lastSpeechAt = Date.now()
      }
      this.utteranceSamples += pcm.length
      if (this.utteranceSamples > 55 * 16000) void this.finalizeUtterance('max_length')
    } else {
      this.utterancePcm.push(pcm)
      this.utteranceSamples += pcm.length
      if (rms >= cfg.voice.silenceRms) {
        if (this.autoSubmitTimer) {
          clearTimeout(this.autoSubmitTimer)
          this.autoSubmitTimer = null
          this.hooks.broadcast({ type: 'auto_submit_paused', text: this.pendingAutoSubmitText })
        }
        this.hasSpeech = true
        this.lastSpeechAt = Date.now()
      }
      if (this.hasSpeech && this.utteranceSamples > 55 * 16000) void this.finalizeUtterance('max_length')
    }
  }

  private startEndpointTimer(): void {
    this.stopEndpointTimer()
    this.endpointTimer = setInterval(() => {
      if (!this.listening || this.finalizing || !this.hasSpeech) return
      const cfg = this.config.get()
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

  private clearAutoSubmitTimer(clearText: boolean): void {
    if (this.autoSubmitTimer) clearTimeout(this.autoSubmitTimer)
    this.autoSubmitTimer = null
    if (clearText) this.pendingAutoSubmitText = ''
  }

  private flushPendingAutoSubmit(): void {
    this.clearAutoSubmitTimer(false)
    const text = this.pendingAutoSubmitText.trim()
    this.pendingAutoSubmitText = ''
    if (text) void this.runAgentTurn(text)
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
    this.hooks.broadcast({ type: 'asr_partial', text: '', segments: [] })
    this.hooks.broadcast({ type: 'listening_changed', active: false })
    this.broadcastState()
  }

  async cancelUtterance(): Promise<void> {
    this.clearAutoSubmitTimer(true)
    this.resetUtteranceBuffers()
    this.pendingChunks = []
    this.pendingSamples = 0
    if (this.localSession) await this.localSession.reset().catch(() => undefined)
    this.hooks.broadcast({ type: 'utterance_cancelled' })
    this.hooks.broadcast({ type: 'asr_partial', text: '', segments: [] })
    if (this.micMode !== 'toggle' && this.listening) {
      this.listening = false
      this.ownerSymbol = null
      this.stopEndpointTimer()
      this.hooks.broadcast({ type: 'listening_changed', active: false })
      this.broadcastState()
    }
  }

  /** Called on VAD silence, mic release, or barge-in commit. */
  private async finalizeUtterance(reason: string): Promise<void> {
    if (this.finalizing) return
    this.finalizing = true
    const cfg = this.config.get()
    const pcmSnapshot = concatFloat32(this.utterancePcm)
    const fallbackPreview = this.utteranceText
    const hadSpeech = this.hasSpeech
    this.utterancePcm = []
    this.utteranceSamples = 0
    this.resetUtteranceBuffers()
    this.hooks.broadcast({ type: 'asr_partial', text: '', segments: [] })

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
        this.hooks.broadcast({ type: 'asr_transcribing', active: true })
        try {
          if (pcmSnapshot.length < 2400) {
            rawText = ''
          } else {
            rawText = await this.asr.transcribeCloud(cfg.asr, {
              pcm: pcmSnapshot,
              language: normalizeLanguageTag(cfg.asr.localLanguage),
              signal: new AbortController().signal,
            })
          }
        } catch (err) {
          this.hooks.broadcast({ type: 'asr_error', message: redactSecrets(`云端识别失败：${errorMessageOf(err)}`, this.knownSecrets()) })
          rawText = ''
        } finally {
          this.hooks.broadcast({ type: 'asr_transcribing', active: false })
        }
        rawText = rawText.trim()
      }

      if (!rawText.trim()) {
        if (this.micMode !== 'toggle' && this.listening && reason !== 'max_length') {
          this.listening = false
          this.ownerSymbol = null
          this.stopEndpointTimer()
          this.hooks.broadcast({ type: 'listening_changed', active: false })
          this.broadcastState()
        }
        this.hooks.broadcast({ type: 'utterance_empty' })
        return
      }

      let finalText = rawText
      let polished = false
      if (cfg.polish.enabled) {
        this.hooks.broadcast({ type: 'polishing', active: true })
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
          this.hooks.broadcast({ type: 'polishing', active: false })
        }
      }

      const lang = normalizeLanguageTag(cfg.asr.localLanguage)
      const segments = splitAsrSentences(finalText, lang)
      this.hooks.broadcast({ type: 'asr_final', text: finalText, segments, rawText, polished, reason })
      if (cfg.voice.autoSubmit) {
        if (this.micMode === 'once' && this.listening) {
          this.listening = false
          this.ownerSymbol = null
          this.stopEndpointTimer()
          this.hooks.broadcast({ type: 'listening_changed', active: false })
          this.broadcastState()
          void this.runAgentTurn(finalText)
        } else if (this.micMode === 'toggle' && cfg.voice.autoSubmitDelayMs > 0) {
          this.pendingAutoSubmitText = this.pendingAutoSubmitText
            ? joinVoiceText(this.pendingAutoSubmitText, finalText, lang)
            : finalText
          this.clearAutoSubmitTimer(false)
          const text = this.pendingAutoSubmitText
          const delayMs = cfg.voice.autoSubmitDelayMs
          this.hooks.broadcast({ type: 'auto_submit_pending', text, segments: splitAsrSentences(text, lang), delayMs })
          this.autoSubmitTimer = setTimeout(() => this.flushPendingAutoSubmit(), delayMs)
          this.autoSubmitTimer.unref?.()
        } else {
          const merged = this.pendingAutoSubmitText ? joinVoiceText(this.pendingAutoSubmitText, finalText, lang) : finalText
          this.clearAutoSubmitTimer(true)
          void this.runAgentTurn(merged)
        }
      } else {
        this.hooks.broadcast({ type: 'draft_text', text: finalText, segments })
      }
    } finally {
      this.finalizing = false
    }
  }

  handleBargeIn(preRollBase64?: string): void {
    this.interruptAll()
    // Fresh utterance right after interrupting old reply.
    this.resetUtteranceBuffers()
    this.pendingChunks = []
    this.pendingSamples = 0
    if (!this.listening) {
      this.listening = true
      this.startEndpointTimer()
      this.hooks.broadcast({ type: 'listening_changed', active: true, mode: this.micMode })
      this.broadcastState()
    }
    if (preRollBase64) {
      try {
        const bytes = Buffer.from(preRollBase64, 'base64')
        const aligned = new Uint8Array(bytes.byteLength)
        bytes.copy(aligned)
        const pcm = new Float32Array(aligned.buffer)
        this.hasSpeech = true
        this.lastSpeechAt = Date.now()
        if (this.config.get().asr.backend === 'local') {
          void this.ensureLocalSessionForListening().then(s => { if (s) this.enqueueLocalFeed(s, pcm) })
        } else {
          this.utterancePcm.push(pcm)
          this.utteranceSamples += pcm.length
        }
      } catch {
        // ignore malformed pre-roll
      }
    }
    this.hooks.broadcast({ type: 'barge_in_ack' })
  }

  private interruptAll(): void {
    this.clearAutoSubmitTimer(true)
    if (this.runner.isRunning) this.runner.interrupt()
    this.ttsQueue.cancel()
    this.ttsSynthBusy = false
    this.hooks.broadcast({ type: 'tts_cancelled' })
    this.broadcastState()
  }

  stopCurrentTurn(): void {
    this.interruptAll()
  }

  respondToolConfirm(callId: string, approved: boolean): void {
    this.runner.respondConfirm(callId, Boolean(approved))
  }

  clearChat(): void {
    this.interruptAll()
    this.runner.clearHistory()
    this.hooks.broadcast({ type: 'chat_cleared' })
  }

  private currentAsrLanguage(): AsrLanguage {
    return normalizeLanguageTag(this.config.get().asr.localLanguage)
  }

  runAgentTurn(text: string): Promise<void> {
    const cleanText = text.trim()
    if (!cleanText) return Promise.resolve()
    const inputSegments = splitAsrSentences(cleanText, this.currentAsrLanguage())

    // Serialize turns through a chain so interrupted turn's cleanup completes before the next starts.
    const runNext = this.turnChain.then(async () => {
      if (this.runner.isRunning) this.runner.interrupt()
      const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      this.ttsQueue.beginTurn(turnId)
      this.tts.refresh()
      this.activeTurn = { turnId }
      this.ttsSynthBusy = false

      const seg = new SentenceSegmenter()
      const enqueueSpoken = (sentence: string): void => {
        const clean = sanitizeForSpeech(sentence)
        if (clean) {
          this.ttsSynthBusy = true
          this.ttsQueue.enqueue(clean)
        }
      }

      this.hooks.broadcast({ type: 'turn_started', turnId, input: cleanText, inputSegments })
      this.broadcastState()

      const cfg = this.config.get()
      try {
        const result = await this.runner.runTurn(cleanText, {
          onDelta: (delta) => {
            this.hooks.broadcast({ type: 'llm_delta', turnId, delta })
            if (cfg.tts.enabled && this.activeTurn?.turnId === turnId) {
              for (const s of seg.push(delta)) enqueueSpoken(s)
            }
          },
          onStepBoundary: (info) => {
            this.hooks.broadcast({ type: 'llm_step', turnId, step: info.step })
          },
          onToolStart: (info) => {
            this.hooks.broadcast({ type: 'tool_start', turnId, ...info })
          },
          onToolEnd: (info) => {
            this.hooks.broadcast({ type: 'tool_end', turnId, ...info })
          },
          onConfirmRequired: (req) => {
            this.hooks.broadcast({ type: 'tool_confirm_required', turnId, ...req })
          },
          onConfirmResolved: (callId, approved) => {
            this.hooks.broadcast({ type: 'tool_confirm_resolved', turnId, callId, approved })
          },
        }, turnId)

        if (!result.aborted && cfg.tts.enabled && this.activeTurn?.turnId === turnId) {
          for (const s of seg.flush()) enqueueSpoken(s)
          this.ttsQueue.finishTurn(turnId)
          if (!this.ttsSynthBusy) {
            this.hooks.broadcast({ type: 'tts_idle', turnId })
          }
        } else {
          if (cfg.tts.enabled) {
            this.ttsQueue.cancel()
            this.hooks.broadcast({ type: 'tts_cancelled' })
          }
        }
        this.hooks.broadcast({ type: 'turn_done', turnId, text: result.text, aborted: result.aborted, steps: result.steps })
      } catch (err) {
        this.ttsQueue.cancel()
        const message = redactSecrets(errorMessageOf(err), this.knownSecrets())
        this.hooks.broadcast({ type: 'turn_error', turnId, message })
        this.hooks.broadcast({ type: 'turn_done', turnId, text: '', aborted: true, error: true })
      } finally {
        if (this.activeTurn?.turnId === turnId) this.activeTurn = null
        this.broadcastState()
      }
    })
    this.turnChain = runNext.then(() => undefined, () => undefined)
    return runNext
  }

  async prepareLocalModels(): Promise<{ started: boolean }> {
    const cfg = this.config.get()
    void this.asr.prepareLocal(cfg.asr, p => {
      this.hooks.broadcast({ type: 'model_progress', ...p })
    }).then(() => {
      this.asr.refreshRules()
      this.hooks.broadcast({ type: 'model_ready' })
    }).catch(err => {
      this.hooks.broadcast({ type: 'model_error', message: redactSecrets(errorMessageOf(err), this.knownSecrets()) })
    })
    return { started: true }
  }

  async modelStatus(): Promise<Record<string, { ready: boolean; bytes: number }>> {
    const out: Record<string, { ready: boolean; bytes: number }> = {}
    for (const key of ['zh', 'en', 'vad', 'sense'] as const) {
      const p = modelPathsFor(key, join(this.projectDir, 'models'))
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

  async testTts(text?: string): Promise<{ base64: string; mime: string }> {
    const t = (text ?? '').trim() || '你好，我是你的语音助手，声音测试成功。'
    const cfg = this.config.get()
    const engine = this.buildStandaloneTts(cfg.tts)
    try {
      const buf = await engine.synthesize(t, { voice: cfg.tts.engine === 'edge' ? cfg.tts.voice : undefined, rate: cfg.tts.rate })
      return { base64: buf.toString('base64'), mime: engine.mime }
    } finally {
      await engine.close().catch(() => undefined)
    }
  }

  private buildStandaloneTts(ttsCfg: AppConfig['tts']): TtsEngine {
    if (ttsCfg.engine === 'openai') {
      return new OpenAiTtsEngine({
        baseUrl: ttsCfg.openaiBaseUrl,
        model: ttsCfg.openaiModel,
        voice: ttsCfg.openaiVoice,
        apiKey: ttsCfg.openaiApiKey,
        rate: ttsCfg.rate,
      })
    }
    return new EdgeTtsEngine({ voice: ttsCfg.voice, rate: ttsCfg.rate })
  }

  async testLlm(): Promise<{ ok: boolean; reply?: string; error?: string }> {
    const cfg = this.config.get()
    if (!cfg.llm.apiKey) return { ok: false, error: '未配置 LLM API Key' }
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error('test timeout')), 25_000)
    try {
      let out = ''
      await streamChatCompletion({
        baseUrl: cfg.llm.baseUrl,
        model: cfg.llm.model,
        apiKey: cfg.llm.apiKey,
        messages: [{ role: 'user', content: '请只回复四个字：连接正常' }],
        maxTokens: 64,
        signal: ac.signal,
        onContentDelta: d => { out += d },
      })
      return { ok: Boolean(out.trim()), reply: out.trim() || '(模型返回为空)' }
    } catch (err) {
      return { ok: false, error: redactSecrets(errorMessageOf(err), this.knownSecrets()) }
    } finally {
      clearTimeout(timer)
    }
  }

  async close(): Promise<void> {
    this.stopEndpointTimer()
    this.runner.interrupt()
    await this.ttsQueue.close().catch(() => undefined)
    await this.tts.close().catch(() => undefined)
    await this.asr.closeLocal().catch(() => undefined)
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
