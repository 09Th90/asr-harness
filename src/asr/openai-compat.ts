import { AppError } from '../errors.js'
import { isRecord, linkedAbort, readBoundedText } from './transport.js'

/**
 * OpenAI-compatible /audio/transcriptions adapter (Groq, SiliconFlow, custom endpoint).
 * Protocol logic adapted from dsh-ears src/asr/openai-compatible.ts (MIT, WizisCool/dsh-ears).
 */
export interface OpenAICompatibleAsrOptions {
  audio: Uint8Array
  mimeType: string
  language: string
  endpoint: string
  model: string
  credential?: string
  signal: AbortSignal
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

const MAX_AUDIO_BYTES = 24 * 1024 * 1024

export function languageCode(language: string): string {
  const code = (language || '').trim().split('-', 1)[0]
  return code === '' ? 'auto' : code
}

function validateEndpoint(value: string, hasCredential: boolean): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new AppError('asr_endpoint_invalid', 'ASR endpoint must be a valid URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AppError('asr_endpoint_invalid', 'ASR endpoint must use HTTP or HTTPS')
  }
  if (hasCredential && url.protocol !== 'https:') {
    throw new AppError('asr_endpoint_invalid', 'ASR endpoint with API key must use HTTPS')
  }
  if (url.username || url.password) throw new AppError('asr_endpoint_invalid', 'ASR endpoint must not contain credentials')
  return url.toString()
}

export function buildOpenAiMultipartOptions(
  audio: Uint8Array,
  mimeType: string,
  language: string,
  model: string,
): { file: Blob; filename: string; fields: Record<string, string> } {
  const normalized = (mimeType || 'application/octet-stream').toLowerCase().split(';', 1)[0]
  const filename =
    normalized === 'audio/wav' || normalized === 'audio/x-wav' ? 'recording.wav' :
    normalized === 'audio/webm' ? 'recording.webm' :
    normalized === 'audio/mp4' || normalized === 'audio/m4a' ? 'recording.m4a' :
    normalized === 'audio/mpeg' || normalized === 'audio/mp3' ? 'recording.mp3' :
    normalized === 'audio/ogg' ? 'recording.ogg' : 'recording.wav'
  const code = languageCode(language)
  const fields: Record<string, string> = { model: model.trim() }
  if (code !== 'auto') fields.language = code
  return { file: new Blob([new Uint8Array(audio)], { type: mimeType }), filename, fields }
}

export async function transcribeOpenAICompatible(options: OpenAICompatibleAsrOptions): Promise<string> {
  if (options.audio.byteLength === 0) return ''
  if (options.audio.byteLength > MAX_AUDIO_BYTES) throw new AppError('asr_audio_too_large', 'Audio exceeds 24 MB limit')
  options.signal.throwIfAborted()
  const credential = options.credential?.trim() || ''
  const endpoint = validateEndpoint(options.endpoint, Boolean(credential))
  const model = options.model.trim()
  if (!model) throw new AppError('asr_model_missing', 'ASR model is not configured')

  const part = buildOpenAiMultipartOptions(options.audio, options.mimeType, options.language, model)
  const form = new FormData()
  form.set('file', part.file, part.filename)
  for (const [k, v] of Object.entries(part.fields)) form.set(k, v)

  const { signal, cleanup } = linkedAbort(options.signal, options.timeoutMs ?? 60_000, 'ASR request timed out')
  const headers: Record<string, string> = {}
  if (credential) headers.Authorization = `Bearer ${credential}`
  const doFetch = options.fetchImpl ?? fetch
  try {
    const response = await doFetch(endpoint, { method: 'POST', headers, body: form, redirect: 'manual', signal })
    const body = await readBoundedText(response, 1024 * 1024, signal)
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      throw new AppError('asr_invalid_response', `ASR HTTP ${response.status} returned non-JSON response`)
    }
    if (!response.ok) {
      const detail = isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string'
        ? parsed.error.message
        : isRecord(parsed) && typeof parsed.message === 'string' ? parsed.message : `HTTP ${response.status}`
      throw new AppError('asr_http_failed', `ASR failed: ${detail}`)
    }
    if (!isRecord(parsed) || typeof parsed.text !== 'string') throw new AppError('asr_no_transcript', 'ASR returned no transcript')
    return parsed.text.trim()
  } finally {
    cleanup()
  }
}
