import type { ConfigManager } from './config.js'
import { AgentSessionRunner } from './agent/loop.js'
import { streamChatCompletion } from './agent/llm-client.js'
import { AsrService, type AsrFinalResult, type MicMode } from './asr/service.js'
import { joinVoiceText, normalizeLanguageTag, splitAsrSentences } from './asr/sentences.js'
import { TtsService } from './tts/service.js'
import { errorMessageOf } from './errors.js'
import { redactSecrets } from './redact.js'

export interface VoiceControllerHooks {
  broadcast: (message: Record<string, unknown>) => void
  sendToOwner: (ownerToken: symbol, message: Record<string, unknown>) => void
}

export type { MicMode }

interface ActiveTurnInfo {
  turnId: string
}

/**
 * Conversation orchestrator. It wires three independent subsystems together:
 *   - AsrService: mic → transcript (never touches TTS/agent)
 *   - TtsService: text → speech audio (never touches ASR/agent)
 *   - AgentSessionRunner: LLM/tool loop
 * Auto-submit, auto-read-aloud and explicit user stop commands are policy implemented here.
 */
export class VoiceController {
  readonly asr: AsrService
  readonly tts: TtsService
  readonly runner: AgentSessionRunner

  private turnChain: Promise<void> = Promise.resolve()
  private activeTurn: ActiveTurnInfo | null = null
  private pendingAutoSubmitText = ''
  private autoSubmitTimer: NodeJS.Timeout | null = null

  constructor(
    projectDir: string,
    private readonly config: ConfigManager,
    private readonly hooks: VoiceControllerHooks,
  ) {
    this.asr = new AsrService({
      projectDir,
      getConfig: () => this.config.get(),
      redact: message => redactSecrets(message, this.knownSecrets()),
      events: {
        onListeningChanged: (active, mode) => {
          this.hooks.broadcast({ type: 'listening_changed', active, mode })
          this.broadcastState()
        },
        onPartial: (info) => {
          this.hooks.broadcast({
            type: 'asr_partial',
            text: info.text,
            segments: info.segments,
            ...(info.speaking !== undefined ? { speaking: info.speaking } : {}),
          })
        },
        onLoading: (loading, message) => {
          if (message) this.hooks.broadcast({ type: 'asr_loading', loading, message })
          else this.hooks.broadcast({ type: 'asr_loading', loading })
        },
        onNotice: message => this.hooks.broadcast({ type: 'asr_notice', message }),
        onTranscribing: active => this.hooks.broadcast({ type: 'asr_transcribing', active }),
        onPolishing: active => this.hooks.broadcast({ type: 'polishing', active }),
        onError: message => this.hooks.broadcast({ type: 'asr_error', message }),
        onSpeechActivity: () => this.handleSpeechActivity(),
        onUtteranceCancelled: () => {
          this.hooks.broadcast({ type: 'utterance_cancelled' })
          this.hooks.broadcast({ type: 'asr_partial', text: '', segments: [] })
        },
        onUtteranceEmpty: () => this.hooks.broadcast({ type: 'utterance_empty' }),
        onFinal: result => this.handleAsrFinal(result),
        onStateChanged: () => this.broadcastState(),
        onModelProgress: progress => this.hooks.broadcast({ type: 'model_progress', ...progress }),
        onModelReady: () => this.hooks.broadcast({ type: 'model_ready' }),
        onModelError: message => this.hooks.broadcast({ type: 'model_error', message }),
      },
    })

    this.tts = new TtsService({
      getConfig: () => this.config.get().tts,
      events: {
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
          this.hooks.broadcast({ type: 'tts_idle', turnId })
          this.broadcastState()
        },
        onCancelled: (info) => {
          this.hooks.broadcast({ type: 'tts_cancelled', ...(info.turnId ? { turnId: info.turnId } : {}) })
          this.broadcastState()
        },
        onStateChanged: () => this.broadcastState(),
      },
    })

    this.runner = new AgentSessionRunner({
      getConfig: () => this.config.get(),
      projectDir,
    })
  }

  private knownSecrets(): string[] {
    const cfg = this.config.get()
    return [cfg.llm.apiKey, cfg.asr.openaiApiKey, cfg.asr.dashscopeApiKey, cfg.asr.mimoApiKey, cfg.tts.openaiApiKey, cfg.polish.apiKey].filter(Boolean)
  }

  private broadcastState(): void {
    this.hooks.broadcast({
      type: 'state',
      listening: this.asr.isListening(),
      mode: this.asr.getMode(),
      agentBusy: this.runner.isRunning,
      ttsBusy: this.tts.isBusy(),
    })
  }

  // ── ASR (mic) controls: independent from TTS/agent ──────────────────────────

  /** Handle start_listening from browser. ownerId identifies the WebSocket connection. */
  async startListening(ownerId: symbol, mode?: MicMode): Promise<void> {
    await this.asr.startListening(ownerId, mode)
  }

  async stopListening(): Promise<void> {
    await this.asr.stopListening()
  }

  handleAudio(ownerId: symbol, pcmBytes: Uint8Array): void {
    this.asr.handleAudio(ownerId, pcmBytes)
  }

  async cancelUtterance(): Promise<void> {
    this.clearAutoSubmitTimer(true)
    await this.asr.cancelUtterance()
  }

  /** Legacy barge-in entry: starts a fresh ASR utterance with pre-roll; never stops TTS/agent. */
  handleBargeIn(ownerId: symbol, preRollBase64?: string): void {
    this.clearAutoSubmitTimer(true)
    let preRoll: Float32Array | undefined
    if (preRollBase64) {
      try {
        const bytes = Buffer.from(preRollBase64, 'base64')
        if (bytes.byteLength > 0 && bytes.byteLength % 4 === 0) {
          const aligned = new Uint8Array(bytes.byteLength)
          bytes.copy(aligned)
          preRoll = new Float32Array(aligned.buffer)
        }
      } catch {
        preRoll = undefined
      }
    }
    this.asr.startBargeIn(ownerId, preRoll)
    this.hooks.broadcast({ type: 'barge_in_ack' })
  }

  // ── TTS controls: independent from ASR/agent ───────────────────────────────

  /** Stop speech synthesis/playback only; ASR listening and the agent turn are untouched. */
  stopTts(): void {
    this.tts.cancel('manual')
  }

  // ── Conversation policy: ASR final → auto submit → agent → read aloud ──────

  private handleSpeechActivity(): void {
    if (this.autoSubmitTimer) {
      clearTimeout(this.autoSubmitTimer)
      this.autoSubmitTimer = null
      this.hooks.broadcast({ type: 'auto_submit_paused', text: this.pendingAutoSubmitText })
    }
  }

  private handleAsrFinal(result: AsrFinalResult): void {
    const cfg = this.config.get()
    this.hooks.broadcast({
      type: 'asr_final',
      text: result.text,
      segments: result.segments,
      rawText: result.rawText,
      polished: result.polished,
      reason: result.reason,
    })
    if (!cfg.voice.autoSubmit) {
      this.hooks.broadcast({ type: 'draft_text', text: result.text, segments: result.segments })
      return
    }
    const lang = result.lang
    if (result.mode === 'once') {
      if (this.asr.isListening()) this.asr.suspendListening()
      void this.runAgentTurn(result.text)
    } else if (result.mode === 'toggle' && cfg.voice.autoSubmitDelayMs > 0) {
      this.pendingAutoSubmitText = this.pendingAutoSubmitText
        ? joinVoiceText(this.pendingAutoSubmitText, result.text, lang)
        : result.text
      this.clearAutoSubmitTimer(false)
      const text = this.pendingAutoSubmitText
      const delayMs = cfg.voice.autoSubmitDelayMs
      this.hooks.broadcast({ type: 'auto_submit_pending', text, segments: splitAsrSentences(text, lang), delayMs })
      this.autoSubmitTimer = setTimeout(() => this.flushPendingAutoSubmit(), delayMs)
      this.autoSubmitTimer.unref?.()
    } else {
      const merged = this.pendingAutoSubmitText ? joinVoiceText(this.pendingAutoSubmitText, result.text, lang) : result.text
      this.clearAutoSubmitTimer(true)
      void this.runAgentTurn(merged)
    }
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

  // ── Agent turn controls ─────────────────────────────────────────────────────

  /** Stop the active agent turn and its speech; ASR listening is untouched. */
  stopCurrentTurn(): void {
    this.clearAutoSubmitTimer(true)
    if (this.runner.isRunning) this.runner.interrupt()
    this.tts.cancel('turn_stopped')
  }

  respondToolConfirm(callId: string, approved: boolean): void {
    this.runner.respondConfirm(callId, Boolean(approved))
  }

  clearChat(): void {
    this.clearAutoSubmitTimer(true)
    if (this.runner.isRunning) this.runner.interrupt()
    this.tts.cancel('chat_cleared')
    this.runner.clearHistory()
    this.hooks.broadcast({ type: 'chat_cleared' })
  }

  runAgentTurn(text: string): Promise<void> {
    const cleanText = text.trim()
    if (!cleanText) return Promise.resolve()
    const inputSegments = splitAsrSentences(cleanText, normalizeLanguageTag(this.config.get().asr.localLanguage))

    // Serialize turns through a chain so interrupted turn's cleanup completes before the next starts.
    const runNext = this.turnChain.then(async () => {
      if (this.runner.isRunning) this.runner.interrupt()
      const turnId = `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      this.activeTurn = { turnId }
      this.tts.beginTurn(turnId)

      this.hooks.broadcast({ type: 'turn_started', turnId, input: cleanText, inputSegments })
      this.broadcastState()

      try {
        const result = await this.runner.runTurn(cleanText, {
          onDelta: (delta) => {
            this.hooks.broadcast({ type: 'llm_delta', turnId, delta })
            if (this.activeTurn?.turnId === turnId) this.tts.appendDelta(turnId, delta)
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

        if (!result.aborted && this.activeTurn?.turnId === turnId) {
          this.tts.finishTurn(turnId)
        } else if (this.activeTurn?.turnId === turnId) {
          this.tts.cancel('turn_aborted')
        }
        this.hooks.broadcast({ type: 'turn_done', turnId, text: result.text, aborted: result.aborted, steps: result.steps })
      } catch (err) {
        this.tts.cancel('turn_error')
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

  // ── Settings helpers ────────────────────────────────────────────────────────

  async prepareLocalModels(): Promise<{ started: boolean }> {
    return this.asr.prepareLocalModels()
  }

  async modelStatus(): Promise<Record<string, { ready: boolean; bytes: number }>> {
    return this.asr.modelStatus()
  }

  async testTts(text?: string): Promise<{ base64: string; mime: string }> {
    return this.tts.synthesizeOnce(text)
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
    this.runner.interrupt()
    await this.tts.close().catch(() => undefined)
    await this.asr.close().catch(() => undefined)
  }
}
