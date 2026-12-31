/**
 * SenseVoice offline final-decode worker thread (pattern from dsh-voice-mode sense-worker.ts, MIT).
 * Keeps synchronous WASM decode off the ASR child process's IPC loop.
 */
import { parentPort, workerData } from 'node:worker_threads'
import sherpa_onnx from 'sherpa-onnx'

interface OfflineStream {
  acceptWaveform(sampleRate: number, samples: Float32Array): void
  free(): void
}
interface OfflineRecognizer {
  createStream(): OfflineStream
  decode(stream: OfflineStream): void
  getResult(stream: OfflineStream): { text: string }
  free(): void
}

const data = workerData as { model: string; tokens: string; itn: boolean; language?: string }
const sherpa = sherpa_onnx as unknown as {
  createOfflineRecognizer(config: Record<string, unknown>): OfflineRecognizer
}

let recognizer: OfflineRecognizer | null = null
function getRecognizer(): OfflineRecognizer {
  if (!recognizer) {
    recognizer = sherpa.createOfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        senseVoice: {
          model: data.model,
          language: data.language || 'auto',
          useInverseTextNormalization: data.itn ? 1 : 0,
        },
        tokens: data.tokens,
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
      },
    })
  }
  return recognizer
}

parentPort?.on('message', (msg: { id: number; op?: string; samples?: Float32Array }) => {
  try {
    if (msg.op === 'ping') {
      getRecognizer()
      parentPort?.postMessage({ id: msg.id, ok: true, text: '' })
      return
    }
    const samples = msg.samples
    if (!(samples instanceof Float32Array) || samples.length === 0) {
      parentPort?.postMessage({ id: msg.id, ok: true, text: '' })
      return
    }
    const rec = getRecognizer()
    const stream = rec.createStream()
    try {
      stream.acceptWaveform(16000, samples)
      rec.decode(stream)
      const text = rec.getResult(stream).text.trim()
      parentPort?.postMessage({ id: msg.id, ok: true, text })
    } finally {
      try { stream.free() } catch { /* ignore */ }
    }
  } catch (err) {
    parentPort?.postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
})
