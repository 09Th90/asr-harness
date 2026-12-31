/**
 * Isolated ASR child process entry (forked by LocalAsrClient).
 * Adapted architecture from dsh-voice-mode asr-child.ts / sense-worker.ts (MIT).
 * Runs local sherpa-onnx WASM zipformer2 streaming + Silero VAD + SenseVoice refinement.
 */
import { Worker } from 'node:worker_threads'
import sherpa_onnx from 'sherpa-onnx'
import { concatFloat32 } from './wav.js'
import type { LocalChildInitConfig, LocalChildOutbound, LocalChildRequest } from './local-protocol.js'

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

interface SegmentSession {
  stream: OnlineStream
  chunks: Float32Array[]
  samples: number
  vadRem: Float32Array
  vadBufSamples: number
  lastText: string
  lastVoiceSample: number
  lastPartialAt: number
  hadSpeech: boolean
  finalized: boolean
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
      workerData: { model: cfg.senseModel, tokens: cfg.senseTokens, itn: cfg.senseITN },
    })
    senseWorker = w
    const pingId = ++senseSeq
    const timer = setTimeout(() => reject(new Error('SenseVoice worker init timed out')), 45_000)
    const onMessage = (msg: { id: number; ok: boolean; text?: string; error?: string }): void => {
      const pending = sensePending.get(msg.id)
      if (pending) {
        sensePending.delete(msg.id)
        clearTimeout(pending.timer)
        if (msg.ok) pending.resolve(msg.text ?? '')
        else pending.reject(new Error(msg.error || 'SenseVoice decode failed'))
      }
      if (msg.id === pingId) {
        clearTimeout(timer)
        w.off('exit', onExit)
        resolve()
      }
    }
    const onExit = (): void => {
      clearTimeout(timer)
      senseWorker = null
      senseReadyPromise = null
      reject(new Error('SenseVoice worker exited during init'))
    }
    w.on('message', onMessage)
    w.once('exit', onExit)
    sensePending.set(pingId, {
      resolve: () => undefined,
      reject: () => undefined,
      timer,
    })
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
    senseWorker!.postMessage({ id, samples: samples })
  })
}

function releaseSession(id: string, s: SegmentSession): void {
  try { s.stream.free() } catch { /* ignore */ }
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
  const r = recognizerRef()
  while (r.isReady(stream)) r.decode(stream)
  return r.getResult(stream).text.trim()
}

function recognizerRef(): OnlineRecognizer {
  if (!recognizer) throw new Error('ASR recognizer is not initialized')
  return recognizer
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

async function handleRequest(msg: LocalChildRequest): Promise<void> {
  try {
    switch (msg.kind) {
      case 'init': {
        const cfg = msg.config
        // Build new recognizer before freeing old one.
        const created = sherpa.createOnlineRecognizer({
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
        const oldRec = recognizer
        recognizer = created
        for (const [id, s] of sessions) {
          releaseSession(id, s)
        }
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
          try { await ensureSenseWorker(cfg) } catch (err) {
            send({ kind: 'reply', id: msg.id, ok: true, data: { senseAvailable: false, warning: err instanceof Error ? err.message : String(err) } })
            return
          }
        }
        send({ kind: 'reply', id: msg.id, ok: true, data: { senseAvailable: Boolean(senseWorker) } })
        return
      }
      case 'feed': {
        if (!recognizer || !config) throw new Error('ASR not initialized')
        const samples = toFloat32LE(msg.pcmBase64)
        let s = sessions.get(msg.streamId)
        if (!s) {
          vad?.reset()
          s = {
            stream: recognizer.createStream(),
            chunks: [],
            samples: 0,
            vadRem: new Float32Array(0),
            vadBufSamples: 0,
            lastText: '',
            lastVoiceSample: -1,
            lastPartialAt: 0,
            hadSpeech: false,
            finalized: false,
          }
          sessions.set(msg.streamId, s)
        }
        if (s.samples < MAX_STREAM_SAMPLES) {
          s.chunks.push(samples)
          s.samples += samples.length
          s.stream.acceptWaveform(SAMPLE_RATE, samples)
        }
        const text = decodeOnline(s.stream)
        s.lastText = text
        const speaking = feedVad(samples, s)
        const silenceMs = s.lastVoiceSample >= 0 ? Math.max(0, Math.round(((s.samples - s.lastVoiceSample) / SAMPLE_RATE) * 1000)) : 0
        const now = Date.now()
        send({ kind: 'partial', streamId: msg.streamId, text, speaking, silenceMs })
        s.lastPartialAt = now
        send({ kind: 'reply', id: msg.id, ok: true, data: { text, silenceMs, speaking } })
        return
      }
      case 'final': {
        if (!recognizer || !config) throw new Error('ASR not initialized')
        const s = sessions.get(msg.streamId)
        if (!s) {
          send({ kind: 'reply', id: msg.id, ok: true, data: { text: '', refinedBySenseVoice: false, durationMs: 0 } })
          return
        }
        const durationMs = Math.round((s.samples / SAMPLE_RATE) * 1000)
        const capSamples = Math.min(s.samples, MAX_STREAM_SAMPLES)
        const pcm = concatFloat32(s.chunks).slice(0, capSamples)
        let text = ''
        try {
          const padSamples = Math.round(config.finalizePadSec * SAMPLE_RATE)
          if (padSamples > 0) s.stream.acceptWaveform(SAMPLE_RATE, new Float32Array(padSamples))
          s.stream.inputFinished()
          while (recognizer.isReady(s.stream)) recognizer.decode(s.stream)
          text = recognizer.getResult(s.stream).text.trim()
        } finally {
          releaseSession(msg.streamId, s)
        }
        let refined = false
        if (config.useSenseVoice && senseWorker && s.hadSpeech) {
          try {
            const refinedText = await runSenseDecode(pcm)
            if (refinedText.trim()) {
              text = refinedText.trim()
              refined = true
            }
          } catch {
            // Fall back to streaming text on SenseVoice failure.
          }
        }
        send({ kind: 'reply', id: msg.id, ok: true, data: { text, refinedBySenseVoice: refined, durationMs } })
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
    send({
      kind: 'reply',
      id: msg.id,
      ok: false,
      errorCode: 'asr_child_error',
      errorMessage: err instanceof Error ? err.message : String(err),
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
