import { AppError } from '../errors.js'
import { readBoundedBuffer } from '../transport-http.js'
import type { TtsEngine, TtsSynthesizeOptions } from './types.js'

export interface OpenAiTtsOptions {
  baseUrl: string
  model: string
  voice: string
  apiKey?: string
  rate?: number
  timeoutMs?: number
}

/** OpenAI-compatible POST {baseUrl}/audio/speech adapter. */
export class OpenAiTtsEngine implements TtsEngine {
  readonly mime = 'audio/mpeg'
  private cfg: OpenAiTtsOptions
  private active = new Set<AbortController>()
  private closed = false

  constructor(options: OpenAiTtsOptions) {
    this.cfg = { ...options }
  }

  updateVoice(voice?: string, rate?: number): void {
    if (voice) this.cfg.voice = voice
    if (rate !== undefined) this.cfg.rate = rate
  }

  interrupt(): void {
    for (const ac of this.active) ac.abort(new Error('tts interrupted'))
  }

  async synthesize(text: string, options: TtsSynthesizeOptions = {}): Promise<Buffer> {
    if (this.closed) throw new AppError('tts_closed', 'TTS engine is closed')
    const input = text.trim()
    if (!input) return Buffer.alloc(0)
    if (!this.cfg.baseUrl || !this.cfg.model || !this.cfg.voice) {
      throw new AppError('tts_not_configured', 'OpenAI TTS baseUrl/model/voice is not configured')
    }
    const url = `${this.cfg.baseUrl.trim().replace(/\/+$/, '')}/audio/speech`
    if (!/^https?:\/\//i.test(url)) throw new AppError('tts_url_invalid', 'TTS baseUrl must be HTTP or HTTPS')
    const ac = new AbortController()
    this.active.add(ac)
    const timer = setTimeout(() => ac.abort(new Error('TTS request timed out')), this.cfg.timeoutMs ?? 30_000)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.cfg.apiKey) headers.Authorization = `Bearer ${this.cfg.apiKey}`
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.cfg.model,
          voice: options.voice ?? this.cfg.voice,
          input,
          response_format: 'mp3',
          speed: options.rate ?? this.cfg.rate ?? 1,
        }),
        signal: ac.signal,
      })
      const buf = await readBoundedBuffer(res, 30 * 1024 * 1024)
      if (!res.ok) {
        throw new AppError('tts_http_failed', `OpenAI TTS HTTP ${res.status}: ${buf.toString('utf8').slice(0, 200)}`)
      }
      if (buf.length < 32) throw new AppError('tts_empty_audio', 'OpenAI TTS returned empty audio')
      return buf
    } finally {
      clearTimeout(timer)
      this.active.delete(ac)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.interrupt()
  }
}
