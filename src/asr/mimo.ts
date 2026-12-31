import { AppError } from '../errors.js'
import { isRecord, linkedAbort, readBoundedText } from './transport.js'

/**
 * Xiaomi MiMo speech recognition adapter (OpenAI-style chat completions with input_audio).
 * Protocol adapted from dsh-ears (dsh-uit) mimo-asr.ts -> dsh-ears mimo-asr.ts (MIT).
 */
export interface MimoAsrOptions {
  audio: Uint8Array
  mimeType: string
  language: string
  endpoint: string
  model: string
  credential: string
  signal: AbortSignal
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export function mimoEndpoint(service: string, cluster: string): string {
  if (service === 'token-plan') {
    if (cluster === 'sgp') return 'https://token-plan-sgp.xiaomimimo.com/v1/chat/completions'
    if (cluster === 'ams') return 'https://token-plan-ams.xiaomimimo.com/v1/chat/completions'
    return 'https://token-plan-cn.xiaomimimo.com/v1/chat/completions'
  }
  return 'https://api.xiaomimimo.com/v1/chat/completions'
}

export function mimoAudioFormat(mimeType: string): 'mp3' | 'wav' {
  const n = mimeType.toLowerCase().split(';', 1)[0]
  return n === 'audio/mpeg' || n === 'audio/mp3' ? 'mp3' : 'wav'
}

export function mimoLanguage(language: string): string {
  const code = (language || '').trim().toLowerCase().split('-', 1)[0]
  if (code === 'zh' || code === 'en' || code === 'ja' || code === 'ko') return code
  return 'auto'
}

export function mimoRequestBody(model: string, dataUri: string, mimeType: string, language: string): Record<string, unknown> {
  return {
    model: model.trim(),
    messages: [{
      role: 'user',
      content: [{ type: 'input_audio', input_audio: { data: dataUri, format: mimoAudioFormat(mimeType) } }],
    }],
    asr_options: { language: mimoLanguage(language) },
  }
}

export function extractMimoTranscript(parsed: unknown): string {
  if (!isRecord(parsed)) throw new AppError('asr_invalid_response', 'MiMo ASR returned invalid JSON')
  if (Array.isArray(parsed.choices) && isRecord(parsed.choices[0]) && isRecord(parsed.choices[0].message)) {
    const content = parsed.choices[0].message.content
    if (typeof content === 'string') return content.trim()
    if (Array.isArray(content)) {
      const joined = content.flatMap(part => {
        if (!isRecord(part)) return []
        const text = typeof part.text === 'string' ? part.text : typeof part.content === 'string' ? part.content : ''
        return text.trim() ? [text.trim()] : []
      }).join('')
      if (joined) return joined
    }
  }
  if (isRecord(parsed.error) && typeof parsed.error.message === 'string') {
    throw new AppError('asr_http_failed', parsed.error.message)
  }
  throw new AppError('asr_no_transcript', 'MiMo ASR returned no transcript')
}

export async function transcribeMimoAsr(options: MimoAsrOptions): Promise<string> {
  if (options.audio.byteLength === 0) return ''
  options.signal.throwIfAborted()
  const model = options.model.trim()
  if (!model) throw new AppError('asr_model_missing', 'MiMo ASR model is not configured')
  const credential = options.credential.trim()
  if (!credential) throw new AppError('asr_key_missing', 'MiMo ASR API key is not configured')
  const url = new URL(options.endpoint.trim())
  if (url.protocol !== 'https:') throw new AppError('asr_endpoint_invalid', 'MiMo ASR endpoint must use HTTPS')
  const format = mimoAudioFormat(options.mimeType)
  const mime = format === 'mp3' ? 'audio/mp3' : 'audio/wav'
  const dataUri = `data:${mime};base64,${Buffer.from(options.audio).toString('base64')}`
  if (Buffer.byteLength(dataUri) > 24 * 1024 * 1024) throw new AppError('asr_audio_too_large', 'Audio too large for MiMo ASR')

  const { signal, cleanup } = linkedAbort(options.signal, options.timeoutMs ?? 120_000, 'MiMo ASR timed out')
  const doFetch = options.fetchImpl ?? fetch
  try {
    const response = await doFetch(url.toString(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(mimoRequestBody(model, dataUri, mime, options.language)),
      redirect: 'manual',
      signal,
    })
    const body = await readBoundedText(response, 1024 * 1024, signal)
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch {
      throw new AppError('asr_invalid_response', `MiMo HTTP ${response.status} (non-JSON)`)
    }
    if (!response.ok) {
      const detail = isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string'
        ? parsed.error.message
        : `HTTP ${response.status}`
      throw new AppError('asr_http_failed', `MiMo ASR: ${detail}`)
    }
    return extractMimoTranscript(parsed)
  } finally {
    cleanup()
  }
}
