/**
 * Isolated ASR child process entry (forked by LocalAsrClient).
 * Adapted architecture from dsh-voice-mode asr-child.ts / sense-worker.ts (MIT).
 *
 * Modes:
 *  - zh / en: sherpa-onnx WASM streaming zipformer2 (live partials) + Silero VAD + SenseVoice final.
 *  - ja / ko: no local streaming model exists; SenseVoice worker produces incremental partials
 *             (throttled re-decodes of the recent audio window) and the final transcript.
 * Long utterances are decoded in pause-aligned chunks (<= 8s each) for better accuracy and punctuation.
 */
import { Worker } from 'node:worker_threads'
import sherpa_onnx from 'sherpa-onnx'
import { concatFloat32 } from './wav.js'
import { splitPcmAtPauses } from './chunks.js'
import { normalizeAsrText, type AsrLanguage } from './sentences.js'
import { isFatalWasmError, type LocalChildInitConfig, type LocalChildOutbound, type LocalChildRequest } from './local-protocol.js'

interface OnlineStream {
  acceptWaveform(sampleRate: number, samples: Float32Array): void
  inputFinished(): void
  free(): void
}
interface OnlineRecognizer {
  createStream(): OnlineStream
  isReady(stream: OnlineStream): boolean
  decode(stream: OnlineStream): void
  getResult(stream: OnlineStream): { text: string }
  free(): void
}
interface Vad {
  acceptWaveform(samples: Float32Array): void
  isDetected(): boolean
  isEmpty(): boolean
  pop(): void
  clear(): void
  reset(): void
  free(): void
}

const sherpa = sherpa_onnx as unknown as {
  createOnlineRecognizer(config: Record<string, unknown>): OnlineRecognizer
  createVad(config: Record<string, unknown>): Vad
}

const SAMPLE_RATE = 16_000
const VAD_WINDOW = 512
const MAX_STREAM_SAMPLES = 60 * SAMPLE_RATE
const SENSE_PARTIAL_WINDOW_SAMPLES = 14 * SAMPLE_RATE
const SENSE_PARTIAL_FIRST_SAMPLES = Math.round(0.8 * SAMPLE_RATE)
const SENSE_PARTIAL_STEP_SAMPLES = Math.round(1.0 * SAMPLE_RATE)
const SENSE_FINAL_MAX_CHUNK_SEC = 8
const SENSE_FINAL_MIN_CHUNK_SEC = 3

interface SegmentSession {
  /** Null in SenseVoice-only mode (ja / ko). */
  stream: OnlineStream | null
  chunks: Float32Array[]
  samples: number
  vadRem: Float32Array
  lastText: string
  lastSpeaking: boolean
  lastSilenceMs: number
  lastVoiceSample: number
  firstVoiceSample: number
  lastPartialAt: number
  hadSpeech: boolean
  finalized: boolean
  sensePartialBusy: boolean
  sensePartialTriggeredSamples: number
}

let recognizer: OnlineRecognizer | null = null
let vad: Vad | null = null
let config: LocalChildInitConfig | null = null
const sessions = new Map<string, SegmentSession>()

let senseWorker: Worker | null = null
let senseReadyPromise: Promise<void> | null = null
let senseSeq = 0
const sensePending = new Map<number, { resolve: (text: string) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>()

function ensureSenseWorker(cfg: LocalChildInitConfig): Promise<void> {
  if (senseReadyPromise) return senseReadyPromise
  senseReadyPromise = new Promise<void>((resolve, reject) => {
    const w = new Worker(cfg.senseWorkerPath, {
      workerData: {
        model: cfg.senseModel,
        tokens: cfg.senseTokens,
        itn: cfg.senseITN,
        language: cfg.senseLanguage,
      },
    })
    senseWorker = w
    let initDone = false
    const pingId = ++senseSeq
    const initTimer = setTimeout(() => {
      if (initDone) return
      initDone = true
      senseReadyPromise = null
      reject(new Error('SenseVoice worker init timed out'))
    }, 45_000)
    w.on('message', (msg: { id: number; ok: boolean; text?: string; error?: string }) => {
      const pending = sensePending.get(msg.id)
      if (pending) {
        sensePending.delete(msg.id)
        clearTimeout(pending.timer)
        if (msg.ok) pending.resolve(msg.text ?? '')
        else pending.reject(new Error(msg.error || 'SenseVoice decode failed'))
      }
      if (msg.id === pingId && !initDone) {
        initDone = true
        clearTimeout(initTimer)
        if (msg.ok) resolve()
        else reject(new Error(msg.error || 'SenseVoice init failed'))
      }
    })
    w.on('exit', (code) => {
      if (senseWorker === w) senseWorker = null
      senseReadyPromise = null
      for (const [, p] of sensePending) {
        clearTimeout(p.timer)
        p.reject(new Error(`SenseVoice worker exited (code=${code})`))
      }
      sensePending.clear()
      if (!initDone) {
        initDone = true
        clearTimeout(initTimer)
        reject(new Error(`SenseVoice worker exited during init (code=${code})`))
      }
    })
    sensePending.set(pingId, { resolve: () => undefined, reject: () => undefined, timer: initTimer })
    w.postMessage({ id: pingId, op: 'ping' })
  })
  return senseReadyPromise
}

function runSenseDecode(samples: Float32Array): Promise<string> {
  if (!senseWorker) return Promise.resolve('')
  const id = ++senseSeq
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      sensePending.delete(id)
      reject(new Error('SenseVoice decode timeout'))
    }, 25_000)
    sensePending.set(id, {
      resolve: (text) => { clearTimeout(timer); resolve(text) },
      reject: (err) => { clearTimeout(timer); reject(err) },
      timer,
    })
    senseWorker!.postMessage({ id, samples })
  })
}

/** Decode a long utterance with SenseVoice in pause-aligned chunks; keeps punctuation per chunk. */
async function decodeFinalWithSense(pcm: Float32Array, language: AsrLanguage): Promise<string> {
  const chunks = splitPcmAtPauses(pcm, {
    sampleRate: SAMPLE_RATE,
    maxChunkSec: SENSE_FINAL_MAX_CHUNK_SEC,
    minChunkSec: SENSE_FINAL_MIN_CHUNK_SEC,
  })
  if (chunks.length <= 1) {
    return normalizeAsrText(await runSenseDecode(pcm), language)
  }
  const parts: string[] = []
  for (const chunk of chunks) {
    const norm = normalizeAsrText(await runSenseDecode(chunk), language)
    if (norm) parts.push(norm)
  }
  const joiner = language === 'en' || language === 'ko' ? ' ' : ''
  return normalizeAsrText(parts.join(joiner), language)
}

function releaseSession(id: string, s: SegmentSession): void {
  if (s.stream) {
    try { s.stream.free() } catch { /* ignore */ }
  }
  sessions.delete(id)
}

function toFloat32LE(pcmBase64: string): Float32Array {
  const bytes = Buffer.from(pcmBase64, 'base64')
  if (bytes.byteLength % 4 !== 0) throw new Error('PCM byte length is not a multiple of 4')
  const aligned = new Uint8Array(bytes.byteLength)
  bytes.copy(aligned)
  return new Float32Array(aligned.buffer, 0, aligned.byteLength / 4)
}

function decodeOnline(stream: OnlineStream): string {
  if (!recognizer) throw new Error('ASR recognizer is not initialized')
  while (recognizer.isReady(stream)) recognizer.decode(stream)
  return recognizer.getResult(stream).text.trim()
}

function feedVad(samples: Float32Array, s: SegmentSession): boolean {
  if (!vad) return false
  let speakingNow = false
  let combined: Float32Array
  if (s.vadRem.length > 0) {
    combined = new Float32Array(s.vadRem.length + samples.length)
    combined.set(s.vadRem, 0)
    combined.set(samples, s.vadRem.length)
  } else {
    combined = samples
  }
  const wholeWindows = Math.floor(combined.length / VAD_WINDOW)
  for (let w = 0; w < wholeWindows; w++) {
    const slice = combined.subarray(w * VAD_WINDOW, (w + 1) * VAD_WINDOW)
    vad.acceptWaveform(slice)
    if (vad.isDetected()) {
      speakingNow = true
      const windowStart = s.samples - combined.length + w * VAD_WINDOW
      if (s.firstVoiceSample < 0) s.firstVoiceSample = Math.max(0, windowStart)
      s.lastVoiceSample = s.samples - combined.length + (w + 1) * VAD_WINDOW
      s.hadSpeech = true
    }
  }
  while (!vad.isEmpty()) vad.pop()
  s.vadRem = combined.slice(wholeWindows * VAD_WINDOW)
  return speakingNow
}

function send(msg: LocalChildOutbound): void {
  if (process.connected) process.send?.(msg)
}

/**
 * SenseVoice-only mode (ja/ko) live partials: periodically re-decode the most recent audio window
 * in the worker thread. Stale results are dropped because the session is checked when the reply arrives.
 */
function maybeStartSensePartial(streamId: string, s: SegmentSession): void {
  const cfg = config
  if (!cfg || !senseWorker || s.stream || s.finalized || s.sensePartialBusy) return
  const since = s.samples - s.sensePartialTriggeredSamples
  const first = s.sensePartialTriggeredSamples === 0
  if (first ? s.samples < SENSE_PARTIAL_FIRST_SAMPLES : since < SENSE_PARTIAL_STEP_SAMPLES) return
  s.sensePartialBusy = true
  s.sensePartialTriggeredSamples = s.samples
  const all = concatFloat32(s.chunks)
  const total = Math.min(all.length, s.samples)
  const windowStart = Math.max(0, total - SENSE_PARTIAL_WINDOW_SAMPLES)
  const pcm = all.slice(windowStart, total)
  void runSenseDecode(pcm).then(raw => {
    if (sessions.get(streamId) !== s || s.finalized) return
    s.sensePartialBusy = false
    const text = normalizeAsrText(raw, cfg.language)
    if (!text) return
    s.lastText = text
    send({ kind: 'partial', streamId, text, speaking: s.lastSpeaking, silenceMs: s.lastSilenceMs })
  }).catch(() => {
    if (sessions.get(streamId) === s) s.sensePartialBusy = false
  })
}

async function handleRequest(msg: LocalChildRequest): Promise<void> {
  try {
    switch (msg.kind) {
      case 'init': {
        const cfg = msg.config
        // Build new recognizer before freeing the old one. SenseVoice-only languages skip the streaming model.
        let created: OnlineRecognizer | null = null
        if (cfg.streamingEnabled) {
          created = sherpa.createOnlineRecognizer({
            featConfig: { sampleRate: 16000, featureDim: 80 },
            modelConfig: {
              transducer: { encoder: cfg.encoder, decoder: cfg.decoder, joiner: cfg.joiner },
              tokens: cfg.tokens,
              numThreads: 1,
              provider: 'cpu',
              debug: 0,
              modelType: 'zipformer2',
            },
            decodingMethod: 'greedy_search',
            enableEndpoint: 0,
          }) as OnlineRecognizer
        }
        const oldRec = recognizer
        recognizer = created
        for (const [id, s] of sessions) releaseSession(id, s)
        sessions.clear()
        if (oldRec) { try { oldRec.free() } catch { /* ignore */ } }
        if (vad) { try { vad.free() } catch { /* ignore */ } }
        vad = sherpa.createVad({
          sileroVad: {
            model: cfg.vadModel,
            threshold: 0.5,
            minSilenceDuration: Math.max(0.3, cfg.silenceMs / 1000),
            minSpeechDuration: 0.2,
            maxSpeechDuration: 30,
            windowSize: 512,
          },
          sampleRate: 16000,
          numThreads: 1,
          provider: 'cpu',
          debug: 0,
          bufferSizeInSeconds: 60,
        })
        config = cfg
        if (cfg.useSenseVoice && cfg.senseModel && cfg.senseTokens) {
          try {
            await ensureSenseWorker(cfg)
          } catch (err) {
            const warning = err instanceof Error ? err.message : String(err)
            if (!cfg.streamingEnabled) {
              send({ kind: 'reply', id: msg.id, ok: false, errorCode: 'asr_sense_unavailable', errorMessage: `日语/韩语本地识别依赖 SenseVoice，但初始化失败：${warning}` })
              return
            }
            send({ kind: 'reply', id: msg.id, ok: true, data: { senseAvailable: false, warning } })
            return
          }
        } else if (!cfg.streamingEnabled) {
          send({ kind: 'reply', id: msg.id, ok: false, errorCode: 'asr_sense_required', errorMessage: '日语/韩语本地识别需要启用并使用 SenseVoice' })
          return
        }
        send({ kind: 'reply', id: msg.id, ok: true, data: { senseAvailable: Boolean(senseWorker) } })
        return
      }
      case 'feed': {
        if (!config) throw new Error('ASR not initialized')
        if (config.streamingEnabled && !recognizer) throw new Error('ASR not initialized')
        const samples = toFloat32LE(msg.pcmBase64)
        let s = sessions.get(msg.streamId)
        if (!s) {
          vad?.reset()
          s = {
            stream: recognizer ? recognizer.createStream() : null,
            chunks: [],
            samples: 0,
            vadRem: new Float32Array(0),
            lastText: '',
            lastSpeaking: false,
            lastSilenceMs: 0,
            lastVoiceSample: -1,
            firstVoiceSample: -1,
            lastPartialAt: 0,
            hadSpeech: false,
            finalized: false,
            sensePartialBusy: false,
            sensePartialTriggeredSamples: 0,
          }
          sessions.set(msg.streamId, s)
        }
        if (s.samples < MAX_STREAM_SAMPLES && samples.length > 0) {
          s.chunks.push(samples)
          s.samples += samples.length
          if (s.stream) s.stream.acceptWaveform(SAMPLE_RATE, samples)
        }
        if (s.stream) {
          s.lastText = decodeOnline(s.stream)
        }
        const speaking = feedVad(samples, s)
        const silenceMs = s.lastVoiceSample >= 0 ? Math.max(0, Math.round(((s.samples - s.lastVoiceSample) / SAMPLE_RATE) * 1000)) : 0
        s.lastSpeaking = speaking
        s.lastSilenceMs = silenceMs
        send({ kind: 'partial', streamId: msg.streamId, text: s.lastText, speaking, silenceMs })
        s.lastPartialAt = Date.now()
        maybeStartSensePartial(msg.streamId, s)
        send({ kind: 'reply', id: msg.id, ok: true, data: { text: s.lastText, silenceMs, speaking } })
        return
      }
      case 'final': {
        if (!config) throw new Error('ASR not initialized')
        const s = sessions.get(msg.streamId)
        if (!s) {
          send({ kind: 'reply', id: msg.id, ok: true, data: { text: '', refinedBySenseVoice: false, durationMs: 0 } })
          return
        }
        s.finalized = true
        const durationMs = Math.round((s.samples / SAMPLE_RATE) * 1000)
        const fullPcm = concatFloat32(s.chunks).slice(0, MAX_STREAM_SAMPLES)
        // Trim leading/trailing silence using the VAD speech bounds before offline decoding:
        // silence padding makes SenseVoice hallucinate tiny trailing fragments (e.g. "I.") and
        // adds extra chunk decode time for nothing.
        let pcm = fullPcm
        if (s.firstVoiceSample >= 0 && s.lastVoiceSample > s.firstVoiceSample) {
          const leadPad = Math.round(0.2 * SAMPLE_RATE)
          const tailPad = Math.round(0.3 * SAMPLE_RATE)
          const from = Math.max(0, s.firstVoiceSample - leadPad)
          const to = Math.min(fullPcm.length, s.lastVoiceSample + tailPad)
          if (to - from >= Math.round(0.4 * SAMPLE_RATE) && from < to && to <= fullPcm.length) {
            pcm = fullPcm.slice(from, to)
          }
        }
        const stream = s.stream
        const hadSpeech = s.hadSpeech
        let text = s.lastText
        try {
          if (stream && recognizer) {
            try {
              const padSamples = Math.round(config.finalizePadSec * SAMPLE_RATE)
              if (padSamples > 0) stream.acceptWaveform(SAMPLE_RATE, new Float32Array(padSamples))
              stream.inputFinished()
              while (recognizer.isReady(stream)) recognizer.decode(stream)
              text = recognizer.getResult(stream).text.trim() || text
            } catch {
              // Fall back to the latest streaming partial.
            }
          }
        } finally {
          releaseSession(msg.streamId, s)
        }
        let refined = false
        if (config.useSenseVoice && senseWorker && pcm.length > 0 && (hadSpeech || !stream)) {
          try {
            const refinedText = await decodeFinalWithSense(pcm, config.language)
            if (refinedText.trim()) {
              text = refinedText.trim()
              refined = true
            }
          } catch {
            // Fall back to streaming / last SenseVoice partial text.
          }
        }
        send({
          kind: 'reply',
          id: msg.id,
          ok: true,
          data: { text: normalizeAsrText(text, config.language), refinedBySenseVoice: refined, durationMs },
        })
        return
      }
      case 'reset': {
        const s = sessions.get(msg.streamId)
        if (s) releaseSession(msg.streamId, s)
        vad?.reset()
        send({ kind: 'reply', id: msg.id, ok: true, data: { reset: true } })
        return
      }
      case 'shutdown': {
        send({ kind: 'reply', id: msg.id, ok: true, data: { ok: true } })
        process.exit(0)
      }
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    send({
      kind: 'reply',
      id: msg.id,
      ok: false,
      errorCode: isFatalWasmError(errorMessage) ? 'asr_child_fatal' : 'asr_child_error',
      errorMessage,
    })
  }
}

process.on('message', (msg: LocalChildRequest) => {
  if (msg && typeof msg === 'object' && typeof (msg as { id?: unknown }).id === 'number') {
    void handleRequest(msg as LocalChildRequest)
  }
})

process.on('disconnect', () => {
  process.exit(0)
})
