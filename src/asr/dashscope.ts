import { AppError } from '../errors.js'
import { isRecord, linkedAbort, readBoundedText } from './transport.js'
import { languageCode } from './openai-compat.js'

/**
 * Alibaba Cloud Bailian DashScope synchronous ASR adapter.
 * Protocol rules adapted from dsh-ears src/asr/dashscope-asr.ts (MIT, WizisCool/dsh-ears):
 * only synchronous model IDs are accepted; -filetrans/-streaming/-message/-realtime are rejected.
 */
export interface DashScopeAsrOptions {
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

export function isQwen3AsrFlashModel(model: string): boolean {
  return /^qwen3-asr-flash/i.test(model.trim())
}

export type BailianConflict = 'async-file' | 'filetrans' | 'streaming' | 'message' | 'realtime'

const ASYNC_ONLY = new Set(['fun-asr', 'paraformer-v2', 'paraformer-8k-v2'])

export function bailianModelTransportConflict(model: string): BailianConflict | undefined {
  const name = model.trim()
  if (!name) return undefined
  if (ASYNC_ONLY.has(name)) return 'async-file'
  if (/-filetrans(?:-|$)/.test(name)) return 'filetrans'
  if (/-streaming(?:-|$)/.test(name)) return 'streaming'
  if (/-message(?:-|$)/.test(name)) return 'message'
  if (/-realtime(?:-|$)/.test(name)) return 'realtime'
  return undefined
}

export function audioFormatFromMime(mimeType: string): string {
  const normalized = mimeType.toLowerCase().split(';', 1)[0] ?? ''
  if (normalized === 'audio/wav' || normalized === 'audio/x-wav') return 'wav'
  if (normalized === 'audio/mpeg' || normalized === 'audio/mp3') return 'mp3'
  if (normalized === 'audio/mp4' || normalized === 'audio/m4a') return 'mp4'
  if (normalized === 'audio/ogg') return 'ogg'
  if (normalized.includes('opus')) return 'opus'
  return 'wav'
}

export function dashscopeRequestBody(model: string, dataUri: string, mimeType: string, language: string): Record<string, unknown> {
  const name = model.trim()
  const code = languageCode(language)
  if (isQwen3AsrFlashModel(name)) {
    return {
      model: name,
      input: { messages: [{ role: 'user', content: [{ audio: dataUri }] }] },
      ...(code === 'auto' ? {} : { parameters: { asr_options: { language: code } } }),
    }
  }
  return {
    model: name,
    input: {
      messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUri } }] }],
    },
    parameters: {
      format: audioFormatFromMime(mimeType),
      ...(code === 'auto' ? {} : { language_hints: [code] }),
    },
  }
}

function firstText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const t = value.trim()
  return t ? t : undefined
}

export function extractDashScopeTranscript(parsed: unknown): string {
  if (!isRecord(parsed)) throw new AppError('asr_invalid_response', 'Bailian ASR returned invalid JSON')
  const output = parsed.output
  if (isRecord(output)) {
    const direct = firstText(output.text)
    if (direct !== undefined) return direct
    if (isRecord(output.sentence) && firstText(output.sentence.text) !== undefined) return firstText(output.sentence.text)!
    if (isRecord(output.output)) {
      const nested = firstText(output.output.text)
      if (nested !== undefined) return nested
    }
    if (Array.isArray(output.choices) && isRecord(output.choices[0]) && isRecord(output.choices[0].message)) {
      const content = output.choices[0].message.content
      if (typeof content === 'string' && content.trim()) return content.trim()
      if (Array.isArray(content)) {
        const joined = content.flatMap(i => isRecord(i) && typeof i.text === 'string' ? [i.text.trim()] : []).filter(Boolean).join('')
        if (joined) return joined
      }
    }
  }
  const top = firstText(parsed.text)
  if (top !== undefined) return top
  if (isRecord(parsed.sentence) && firstText(parsed.sentence.text) !== undefined) return firstText(parsed.sentence.text)!
  const message = typeof parsed.message === 'string' ? parsed.message.trim() : ''
  if (message) throw new AppError('asr_invalid_response', message)
  return ''
}

function errorFields(parsed: unknown): { code: string; message: string } {
  const record = isRecord(parsed) ? parsed : {}
  const nested = isRecord(record.error) ? record.error : record
  const cv = nested.code ?? record.code
  const code = typeof cv === 'string' ? cv.trim() : typeof cv === 'number' ? String(cv) : ''
  const mv = nested.message ?? nested.msg ?? nested.error_msg ?? record.message ?? record.msg
  const message = typeof mv === 'string' ? mv.trim() : ''
  return { code, message }
}

const EMPTY_AUDIO_MARKERS = [
  'no speech', 'no valid speech', 'no voice', 'no words', 'asr_response_have_no_words',
  'empty audio', 'audio is empty', 'too short', 'audio too short', 'silent', 'silence',
  'invalid audio', 'cannot decode', 'decode audio', 'audio data is invalid',
  '未检测', '没有语音', '音频为空', '时长过短', '无效音频', '无法解析',
]
const CONFIG_ERROR_CODES = ['invalidapikey', 'invalidapi-key', 'arrearage', 'throttling', 'accessdenied', 'forbidden', 'unauthorized']

export function isDashScopeEmptyAudioError(parsed: unknown, status: number): boolean {
  if (status !== 400 && status !== 422) return false
  const { code, message } = errorFields(parsed)
  const detail = `${code} ${message}`.toLowerCase()
  if (CONFIG_ERROR_CODES.some(m => detail.includes(m))) return false
  return EMPTY_AUDIO_MARKERS.some(m => detail.includes(m))
}

export function defaultDashScopeEndpoint(host?: string): string {
  const raw = (host ?? '').trim()
  const base = raw || 'https://dashscope.aliyuncs.com'
  const url = new URL(base)
  url.pathname = '/api/v1/services/aigc/multimodal-generation/generation'
  url.search = ''
  url.hash = ''
  return url.toString()
}

export async function transcribeDashScopeAsr(options: DashScopeAsrOptions): Promise<string> {
  if (options.audio.byteLength === 0) return ''
  options.signal.throwIfAborted()
  const model = options.model.trim()
  if (!model) throw new AppError('asr_model_missing', 'Bailian ASR model is not configured')
  const conflict = bailianModelTransportConflict(model)
  if (conflict) {
    throw new AppError('asr_model_unsupported', `Model "${model}" uses async/streaming transport (${conflict}); use a synchronous model like qwen3-asr-flash`)
  }
  const credential = options.credential.trim()
  if (!credential) throw new AppError('asr_key_missing', 'Bailian ASR API key is not configured')
  const url = new URL(options.endpoint.trim())
  if (url.protocol !== 'https:') throw new AppError('asr_endpoint_invalid', 'Bailian endpoint must use HTTPS')
  const mime = options.mimeType.split(';', 1)[0] || 'audio/wav'
  const dataUri = `data:${mime};base64,${Buffer.from(options.audio).toString('base64')}`
  if (Buffer.byteLength(dataUri) > 10 * 1024 * 1024) throw new AppError('asr_audio_too_large', 'Audio too large for Bailian sync ASR')

  const { signal, cleanup } = linkedAbort(options.signal, options.timeoutMs ?? 120_000, 'Bailian ASR timed out')
  const doFetch = options.fetchImpl ?? fetch
  try {
    const response = await doFetch(url.toString(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json', 'X-DashScope-SSE': 'disable' },
      body: JSON.stringify(dashscopeRequestBody(model, dataUri, mime, options.language)),
      redirect: 'manual',
      signal,
    })
    const body = await readBoundedText(response, 1024 * 1024, signal)
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch {
      throw new AppError('asr_http_failed', `Bailian HTTP ${response.status} (non-JSON)`)
    }
    if (!response.ok) {
      if (isDashScopeEmptyAudioError(parsed, response.status)) return ''
      const { code, message } = errorFields(parsed)
      throw new AppError('asr_http_failed', `Bailian ${code || response.status}: ${message || `HTTP ${response.status}`}`)
    }
    return extractDashScopeTranscript(parsed)
  } finally {
    cleanup()
  }
}
