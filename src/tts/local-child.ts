import sherpa_onnx from 'sherpa-onnx'

interface OfflineTts {
  generate(input: { text: string; sid: number; speed: number }): { samples: Float32Array; sampleRate: number }
  free(): void
}

interface LocalTtsInit {
  id: number
  type: 'init'
  kind: 'vits' | 'kokoro'
  paths: Record<string, string>
}

interface LocalTtsSynth {
  id: number
  type: 'synth'
  text: string
  sid: number
  speed: number
}

interface LocalTtsClose {
  id: number
  type: 'close' | 'shutdown'
}

type LocalTtsRequest = LocalTtsInit | LocalTtsSynth | LocalTtsClose

const sherpa = sherpa_onnx as unknown as {
  createOfflineTts(config: Record<string, unknown>): OfflineTts
}

let tts: OfflineTts | null = null

function send(msg: Record<string, unknown>): void {
  if (process.connected) process.send?.(msg)
}

function createEngine(msg: LocalTtsInit): void {
  if (tts) {
    try { tts.free() } catch { /* ignore */ }
    tts = null
  }
  const p = msg.paths
  const model = msg.kind === 'kokoro'
    ? {
        kokoro: { model: p.model, voices: p.voices, tokens: p.tokens, lexicon: p.lexicon },
        numThreads: 2,
        debug: 0,
        provider: 'cpu',
      }
    : {
        vits: { model: p.model, lexicon: p.lexicon, tokens: p.tokens },
        numThreads: 1,
        debug: 0,
        provider: 'cpu',
      }
  tts = sherpa.createOfflineTts({
    model,
    ruleFsts: [p.date, p.phone, p.number].filter(Boolean).join(','),
    ruleFars: '',
    maxNumSentences: 1,
  })
}

function handle(msg: LocalTtsRequest): void {
  try {
    if (msg.type === 'init') {
      createEngine(msg)
      send({ id: msg.id, ok: true })
      return
    }
    if (msg.type === 'synth') {
      if (!tts) throw new Error('local TTS engine is not initialized')
      const text = msg.text.trim()
      if (!text) {
        const sampleRate = 24_000
        send({ id: msg.id, ok: true, sampleRate, samples: Buffer.alloc(0).toString('base64') })
        return
      }
      const audio = tts.generate({ text, sid: msg.sid, speed: msg.speed })
      const bytes = Buffer.from(audio.samples.buffer, audio.samples.byteOffset, audio.samples.byteLength)
      send({ id: msg.id, ok: true, sampleRate: audio.sampleRate, samples: bytes.toString('base64') })
      return
    }
    if (msg.type === 'close' || msg.type === 'shutdown') {
      if (tts) {
        try { tts.free() } catch { /* ignore */ }
        tts = null
      }
      send({ id: msg.id, ok: true })
      if (msg.type === 'shutdown') process.exit(0)
      return
    }
    send({ id: (msg as { id: number }).id, ok: false, error: 'unknown local TTS request' })
  } catch (err) {
    send({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

let chain: Promise<void> = Promise.resolve()
process.on('message', (msg: LocalTtsRequest) => {
  chain = chain.then(() => handle(msg)).catch(() => undefined)
})

process.on('disconnect', () => process.exit(0))
