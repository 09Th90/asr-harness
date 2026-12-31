/**
 * Microsoft Edge online TTS engine.
 * Adapted from dsh-voice-mode's EdgeTtsEngine (MIT License, qishuilalala/dsh-voice-of-mode -> dsh-voice-mode):
 * per-call recovery/interrupt states, XML entity escaping and stream cleanup.
 */
import { MsEdgeTTS, OUTPUT_FORMAT, type ProsodyOptions } from 'msedge-tts'
import { cleanForSynthesis } from './segmenter.js'
import type { TtsEngine, TtsSynthesizeOptions } from './types.js'

const TTS_METADATA = { wordBoundaryEnabled: false, sentenceBoundaryEnabled: false } as const

export interface EdgeTtsLike {
  setMetadata(voice: string, format: string, metadata?: Record<string, boolean>): Promise<void>
  toStream(input: string, prosody?: ProsodyOptions): { audioStream: AsyncIterable<Buffer | Uint8Array> }
  close(): Promise<void>
}

export interface EdgeTtsEngineOptions {
  voice?: string
  rate?: number
  createTts?: () => EdgeTtsLike
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function isValidMp3(buf: Buffer): boolean {
  if (buf.length < 4) return false
  const hasFrameSync = buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0
  const hasId3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33
  return hasFrameSync || hasId3
}

function prosodyFromRate(rate?: number): ProsodyOptions | undefined {
  if (rate !== undefined && rate > 0 && rate !== 1) return { rate }
  return undefined
}

export class EdgeTtsEngine implements TtsEngine {
  readonly mime = 'audio/mpeg'
  private voice: string
  private rate?: number
  private readonly createTts: () => EdgeTtsLike
  private readonly active = new Map<EdgeTtsLike, { close: () => void | Promise<void>; aborted: boolean }>()

  constructor(options: EdgeTtsEngineOptions = {}) {
    this.voice = options.voice ?? 'zh-CN-XiaoxiaoNeural'
    this.rate = options.rate
    this.createTts = options.createTts ?? (() => new MsEdgeTTS() as unknown as EdgeTtsLike)
  }

  updateVoice(voice?: string, rate?: number): void {
    if (voice) this.voice = voice
    if (rate !== undefined) this.rate = rate
  }

  interrupt(): void {
    for (const [tts, state] of this.active) {
      state.aborted = true
      try {
        void state.close()
      } catch {
        // ignore close errors on interrupted connections
      }
    }
  }

  async synthesize(text: string, options: TtsSynthesizeOptions = {}): Promise<Buffer> {
    const spoken = escapeXmlText(cleanForSynthesis(text))
    if (spoken === '') return Buffer.alloc(0)
    const tts = this.createTts()
    const state = { aborted: false, close: () => tts.close() }
    this.active.set(tts, state)
    try {
      await tts.setMetadata(options.voice ?? this.voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, TTS_METADATA)
      if (state.aborted) throw new Error('tts interrupted')
      const { audioStream } = tts.toStream(spoken, prosodyFromRate(options.rate ?? this.rate))
      const chunks: Buffer[] = []
      for await (const chunk of audioStream) {
        if (state.aborted) throw new Error('tts interrupted')
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      if (state.aborted) throw new Error('tts interrupted')
      const buf = Buffer.concat(chunks)
      if (!isValidMp3(buf)) throw new Error('empty or invalid MP3 audio from Edge TTS')
      return buf
    } finally {
      this.active.delete(tts)
      try {
        await tts.close()
      } catch {
        // ignore close errors
      }
    }
  }

  async close(): Promise<void> {
    this.interrupt()
  }
}

export async function listEdgeVoices(): Promise<Array<{ ShortName: string; Locale: string; Gender?: string; LocalName?: string }>> {
  const tts = new MsEdgeTTS()
  try {
    const voices = await Promise.race([
      tts.getVoices(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('edge voices timeout')), 15_000)),
    ])
    return voices.map(v => ({ ShortName: v.ShortName, Locale: v.Locale, Gender: v.Gender, LocalName: (v as unknown as Record<string, string>).LocalName }))
  } finally {
    try {
      await tts.close()
    } catch {
      // ignore
    }
  }
}
