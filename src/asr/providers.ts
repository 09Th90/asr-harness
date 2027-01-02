import { createHash, createHmac } from 'node:crypto'
import { AppError, isRecord, linkedAbort, readBoundedText, type AsrReplacementRule } from '../config.js'

export type { AsrReplacementRule }

const MAX_AUDIO_BYTES = 24 * 1024 * 1024
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

export function languageCode(language: string): string {
  const code = (language || '').trim().split('-', 1)[0]
  return code === '' ? 'auto' : code
}

function validateHttpEndpoint(value: string, hasCredential: boolean): string {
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

function errorDetail(parsed: unknown, fallback: string): string {
  if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') return parsed.error.message
  if (isRecord(parsed) && typeof parsed.message === 'string') return parsed.message
  return fallback
}

export async function transcribeOpenAICompatible(options: OpenAICompatibleAsrOptions): Promise<string> {
  if (options.audio.byteLength === 0) return ''
  if (options.audio.byteLength > MAX_AUDIO_BYTES) throw new AppError('asr_audio_too_large', 'Audio exceeds 24 MB limit')
  options.signal.throwIfAborted()
  const credential = options.credential?.trim() || ''
  const endpoint = validateHttpEndpoint(options.endpoint, Boolean(credential))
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
    const body = await readBoundedText(response, MAX_RESPONSE_BYTES, signal)
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch {
      throw new AppError('asr_invalid_response', `ASR HTTP ${response.status} returned non-JSON response`)
    }
    if (!response.ok) throw new AppError('asr_http_failed', `ASR failed: ${errorDetail(parsed, `HTTP ${response.status}`)}`)
    if (!isRecord(parsed) || typeof parsed.text !== 'string') throw new AppError('asr_no_transcript', 'ASR returned no transcript')
    return parsed.text.trim()
  } finally {
    cleanup()
  }
}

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

const ASYNC_ONLY = new Set(['fun-asr', 'paraformer-v2', 'paraformer-8k-v2'])
const EMPTY_AUDIO_MARKERS = [
  'no speech', 'no valid speech', 'no voice', 'no words', 'asr_response_have_no_words',
  'empty audio', 'audio is empty', 'too short', 'audio too short', 'silent', 'silence',
  'invalid audio', 'cannot decode', 'decode audio', 'audio data is invalid',
  '未检测', '没有语音', '音频为空', '时长过短', '无效音频', '无法解析',
]
const CONFIG_ERROR_CODES = ['invalidapikey', 'invalidapi-key', 'arrearage', 'throttling', 'accessdenied', 'forbidden', 'unauthorized']

export function isQwen3AsrFlashModel(model: string): boolean {
  return /^qwen3-asr-flash/i.test(model.trim())
}

export type BailianConflict = 'async-file' | 'filetrans' | 'streaming' | 'message' | 'realtime'

export function bailianModelTransportConflict(model: string): BailianConflict | undefined {
  const name = model.trim()
  if (!name) return undefined
  if (ASYNC_ONLY.has(name)) return 'async-file'
  for (const conflict of ['filetrans', 'streaming', 'message', 'realtime'] as const) {
    if (new RegExp(`-${conflict}(?:-|$)`).test(name)) return conflict
  }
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
    const sentence = isRecord(output.sentence) ? firstText(output.sentence.text) : undefined
    if (sentence !== undefined) return sentence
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
  if (isRecord(parsed.sentence)) {
    const sentence = firstText(parsed.sentence.text)
    if (sentence !== undefined) return sentence
  }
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
    const body = await readBoundedText(response, MAX_RESPONSE_BYTES, signal)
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
  if (Buffer.byteLength(dataUri) > MAX_AUDIO_BYTES) throw new AppError('asr_audio_too_large', 'Audio too large for MiMo ASR')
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
    const body = await readBoundedText(response, MAX_RESPONSE_BYTES, signal)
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

export interface DeepgramAsrOptions {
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

export function deepgramListenUrl(options: { endpoint?: string; model?: string; language?: string }): string {
  const base = options.endpoint?.trim() || 'https://api.deepgram.com/v1/listen'
  let url: URL
  try { url = new URL(base) } catch {
    throw new AppError('asr_endpoint_invalid', `Invalid Deepgram endpoint: ${base}`)
  }
  if (url.protocol !== 'https:') throw new AppError('asr_endpoint_invalid', 'Deepgram endpoint must use HTTPS')
  url.searchParams.set('model', options.model?.trim() || 'nova-3')
  url.searchParams.set('smart_format', 'true')
  url.searchParams.set('punctuate', 'true')
  const lang = options.language?.trim() || ''
  if (!lang || lang === 'auto') {
    url.searchParams.delete('language')
    url.searchParams.set('detect_language', 'true')
  } else {
    url.searchParams.delete('detect_language')
    url.searchParams.set('language', lang)
  }
  return url.toString()
}

export function extractDeepgramTranscript(parsed: unknown): string {
  if (!isRecord(parsed) || !isRecord(parsed.results)) return ''
  const channels = parsed.results.channels
  if (!Array.isArray(channels) || !isRecord(channels[0])) return ''
  const alternatives = channels[0].alternatives
  if (!Array.isArray(alternatives) || !isRecord(alternatives[0])) return ''
  return typeof alternatives[0].transcript === 'string' ? alternatives[0].transcript.trim() : ''
}

export async function transcribeDeepgramAsr(options: DeepgramAsrOptions): Promise<string> {
  if (options.audio.byteLength === 0) return ''
  options.signal.throwIfAborted()
  const credential = options.credential.trim()
  if (!credential) throw new AppError('asr_key_missing', 'Deepgram API key is not configured')
  const url = deepgramListenUrl({ endpoint: options.endpoint, model: options.model, language: options.language })
  const { signal, cleanup } = linkedAbort(options.signal, options.timeoutMs ?? 120_000, 'Deepgram ASR timed out')
  const doFetch = options.fetchImpl ?? fetch
  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers: { Authorization: `Token ${credential}`, 'Content-Type': options.mimeType || 'audio/wav' },
      body: new Uint8Array(options.audio),
      redirect: 'manual',
      signal,
    })
    const body = await readBoundedText(response, MAX_RESPONSE_BYTES, signal)
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch {
      throw new AppError('asr_invalid_response', `Deepgram HTTP ${response.status} (non-JSON)`)
    }
    if (!response.ok) {
      const detail = isRecord(parsed) && typeof parsed.err_msg === 'string' ? parsed.err_msg : `HTTP ${response.status}`
      throw new AppError('asr_http_failed', `Deepgram ASR: ${detail}`)
    }
    return extractDeepgramTranscript(parsed)
  } finally {
    cleanup()
  }
}

const TENCENT_HOST = 'asr.tencentcloudapi.com'
const TENCENT_SERVICE = 'asr'
const TENCENT_VERSION = '2019-06-14'
const TENCENT_MAX_AUDIO_BYTES = 5 * 1024 * 1024
const TENCENT_POLL_MS = 500
const TENCENT_TIMEOUT_MS = 120_000

export interface TencentAsrOptions {
  audio: Uint8Array
  engineType: string
  appId: string
  secretId: string
  secretKey: string
  signal: AbortSignal
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export function tencentRecordingRequestBody(audio: Uint8Array, engineType: string): Record<string, unknown> {
  return {
    EngineModelType: engineType.trim(),
    ChannelNum: 1,
    ResTextFormat: 3,
    SourceType: 1,
    Data: Buffer.from(audio).toString('base64'),
    DataLen: audio.byteLength,
    ConvertNumMode: 1,
    FilterDirty: 0,
    FilterPunc: 0,
    FilterModal: 0,
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function hmacSha256(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest()
}

export function tencentApi3Signature(options: {
  body: string
  secretId: string
  secretKey: string
  timestamp: number
}): string {
  const date = new Date(options.timestamp * 1000).toISOString().slice(0, 10)
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${TENCENT_HOST}\n`
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\ncontent-type;host\n${sha256Hex(options.body)}`
  const scope = `${date}/${TENCENT_SERVICE}/tc3_request`
  const stringToSign = `TC3-HMAC-SHA256\n${options.timestamp}\n${scope}\n${sha256Hex(canonicalRequest)}`
  const secretDate = hmacSha256(`TC3${options.secretKey}`, date)
  const secretService = hmacSha256(secretDate, TENCENT_SERVICE)
  const secretSigning = hmacSha256(secretService, 'tc3_request')
  const signature = createHmac('sha256', secretSigning).update(stringToSign).digest('hex')
  return `TC3-HMAC-SHA256 Credential=${options.secretId}/${scope}, SignedHeaders=content-type;host, Signature=${signature}`
}

function tencentTranscript(data: Record<string, unknown> | undefined): string {
  if (!data) throw new AppError('asr_invalid_response', 'Tencent Cloud returned no recording result')
  const details = data.ResultDetail
  if (Array.isArray(details)) {
    const sentences = details
      .filter(isRecord)
      .map(item => typeof item.FinalSentence === 'string' ? item.FinalSentence.trim() : '')
      .filter(Boolean)
    if (sentences.length > 0) return sentences.join('')
  }
  const result = typeof data.Result === 'string' ? data.Result.replace(/\[[^\]]*\]\s*/g, '').trim() : ''
  if (result) return result
  throw new AppError('asr_no_transcript', 'Tencent Cloud returned no transcript')
}

async function tencentApiRequest(options: {
  action: string
  body: Record<string, unknown>
  secretId: string
  secretKey: string
  signal: AbortSignal
  fetchImpl: typeof fetch
  timeoutMs: number
}): Promise<Record<string, unknown>> {
  const body = JSON.stringify(options.body)
  const timestamp = Math.floor(Date.now() / 1000)
  const { signal, cleanup } = linkedAbort(options.signal, options.timeoutMs, 'Tencent Cloud request timed out')
  try {
    const response = await options.fetchImpl(`https://${TENCENT_HOST}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-TC-Action': options.action,
        'X-TC-Version': TENCENT_VERSION,
        'X-TC-Timestamp': String(timestamp),
        Authorization: tencentApi3Signature({ body, secretId: options.secretId, secretKey: options.secretKey, timestamp }),
      },
      body,
      redirect: 'manual',
      signal,
    })
    const text = await readBoundedText(response, MAX_RESPONSE_BYTES, signal)
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch {
      throw new AppError('asr_http_failed', `Tencent Cloud ASR returned HTTP ${response.status}`)
    }
    if (!isRecord(parsed)) throw new AppError('asr_invalid_response', 'Tencent Cloud ASR returned an invalid response')
    const result = isRecord(parsed.Response) ? parsed.Response : {}
    const apiError = isRecord(result.Error) ? result.Error : undefined
    if (!response.ok || apiError) {
      const code = typeof apiError?.Code === 'string' ? apiError.Code : ''
      const message = typeof apiError?.Message === 'string' ? apiError.Message : ''
      throw new AppError('asr_http_failed', code && message ? `Tencent Cloud ASR ${code}: ${message}` : message || `Tencent Cloud ASR returned HTTP ${response.status}`)
    }
    return result
  } finally {
    cleanup()
  }
}

export async function transcribeTencentCloudRecording(options: TencentAsrOptions): Promise<string> {
  if (options.audio.byteLength === 0) return ''
  if (options.audio.byteLength > TENCENT_MAX_AUDIO_BYTES) throw new AppError('asr_audio_too_large', 'Audio exceeds Tencent Cloud limit')
  options.signal.throwIfAborted()
  const secretId = options.secretId.trim()
  const secretKey = options.secretKey.trim()
  if (!options.appId.trim() || !secretId || !secretKey) throw new AppError('asr_key_missing', 'Tencent Cloud AppId/SecretId/SecretKey is not configured')
  const fetchImpl = options.fetchImpl ?? fetch
  const deadline = Date.now() + (options.timeoutMs ?? TENCENT_TIMEOUT_MS)
  const created = await tencentApiRequest({
    action: 'CreateRecTask',
    body: tencentRecordingRequestBody(options.audio, options.engineType),
    secretId,
    secretKey,
    signal: options.signal,
    fetchImpl,
    timeoutMs: Math.max(1, deadline - Date.now()),
  })
  const taskId = isRecord(created.Data) && typeof created.Data.TaskId === 'number' ? created.Data.TaskId : null
  if (taskId === null) throw new AppError('asr_invalid_response', 'Tencent Cloud did not return a recording task id')
  for (;;) {
    options.signal.throwIfAborted()
    if (Date.now() >= deadline) throw new AppError('asr_timeout', 'Tencent Cloud recording recognition timed out')
    const response = await tencentApiRequest({
      action: 'DescribeTaskStatus',
      body: { TaskId: taskId },
      secretId,
      secretKey,
      signal: options.signal,
      fetchImpl,
      timeoutMs: Math.max(1, deadline - Date.now()),
    })
    const data = isRecord(response.Data) ? response.Data : undefined
    const status = data && typeof data.Status === 'number' ? data.Status : null
    if (status === 2) return tencentTranscript(data)
    if (status === 3) {
      const message = data && typeof data.ErrorMsg === 'string' && data.ErrorMsg ? data.ErrorMsg : 'Tencent Cloud recording recognition failed'
      throw new AppError('asr_http_failed', message)
    }
    await new Promise(resolve => setTimeout(resolve, TENCENT_POLL_MS))
  }
}

const VOLCENGINE_HOST = 'openspeech.bytedance.com'
const VOLCENGINE_SUBMIT = '/api/v3/auc/bigmodel/submit'
const VOLCENGINE_QUERY = '/api/v3/auc/bigmodel/query'
const VOLCENGINE_POLL_MS = 500
const VOLCENGINE_TIMEOUT_MS = 120_000

export interface VolcengineAsrOptions {
  audio: Uint8Array
  language: string
  resourceId: string
  credential: string
  signal: AbortSignal
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export function volcengineRecordingRequestBody(audio: Uint8Array, language: string): Record<string, unknown> {
  const lang = (language || '').trim()
  return {
    user: { uid: 'asr-harness' },
    audio: {
      data: Buffer.from(audio).toString('base64'),
      format: 'wav',
      codec: 'raw',
      rate: 16_000,
      bits: 16,
      channel: 1,
      ...(lang && lang !== 'auto' ? { language: lang } : {}),
    },
    request: { model_name: 'bigmodel', enable_itn: true, enable_punc: true, enable_ddc: false, result_type: 'full', show_utterances: true },
  }
}

export function volcengineAuthHeaders(apiKey: string, resourceId: string, requestId: string): Record<string, string> {
  return {
    'X-Api-Key': apiKey.trim(),
    'X-Api-Resource-Id': resourceId.trim() || 'volc.seedasr.auc',
    'X-Api-Request-Id': requestId,
    'X-Api-Sequence': '-1',
  }
}

async function volcengineRequest(options: {
  path: string
  body: Record<string, unknown>
  credential: string
  resourceId: string
  requestId: string
  signal: AbortSignal
  fetchImpl: typeof fetch
  timeoutMs: number
}): Promise<{ statusCode: string; message: string; body: unknown }> {
  const { signal, cleanup } = linkedAbort(options.signal, options.timeoutMs, 'Volcano Engine request timed out')
  try {
    const response = await options.fetchImpl(`https://${VOLCENGINE_HOST}${options.path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        ...volcengineAuthHeaders(options.credential, options.resourceId, options.requestId),
      },
      body: JSON.stringify(options.body),
      redirect: 'manual',
      signal,
    })
    const text = await readBoundedText(response, MAX_RESPONSE_BYTES, signal)
    const statusCode = response.headers.get('X-Api-Status-Code') ?? ''
    const message = response.headers.get('X-Api-Message') ?? ''
    if (!response.ok) throw new AppError('asr_http_failed', `Volcano Engine ASR returned HTTP ${response.status}${message ? `: ${message}` : ''}`)
    let parsed: unknown
    try { parsed = text.trim() === '' ? undefined : JSON.parse(text) } catch {
      throw new AppError('asr_invalid_response', 'Volcano Engine ASR returned an invalid response')
    }
    return { statusCode, message, body: parsed }
  } finally {
    cleanup()
  }
}

export async function transcribeVolcengineRecording(options: VolcengineAsrOptions): Promise<string> {
  if (options.audio.byteLength === 0) return ''
  options.signal.throwIfAborted()
  if (!options.credential.trim()) throw new AppError('asr_key_missing', 'Volcano Engine API key is not configured')
  const fetchImpl = options.fetchImpl ?? fetch
  const requestId = createHash('sha1').update(`${Date.now()}:${Math.random()}`).digest('hex')
  const deadline = Date.now() + (options.timeoutMs ?? VOLCENGINE_TIMEOUT_MS)
  const submitted = await volcengineRequest({
    path: VOLCENGINE_SUBMIT,
    body: volcengineRecordingRequestBody(options.audio, options.language),
    credential: options.credential,
    resourceId: options.resourceId,
    requestId,
    signal: options.signal,
    fetchImpl,
    timeoutMs: Math.max(1, deadline - Date.now()),
  })
  if (submitted.statusCode !== '20000000') {
    throw new AppError('asr_http_failed', `Volcano Engine ASR submit failed: ${submitted.message || submitted.statusCode}`)
  }
  for (;;) {
    options.signal.throwIfAborted()
    if (Date.now() >= deadline) throw new AppError('asr_timeout', 'Volcano Engine recording recognition timed out')
    const polled = await volcengineRequest({
      path: VOLCENGINE_QUERY,
      body: {},
      credential: options.credential,
      resourceId: options.resourceId,
      requestId,
      signal: options.signal,
      fetchImpl,
      timeoutMs: Math.max(1, deadline - Date.now()),
    })
    if (polled.statusCode === '20000001') {
      await new Promise(resolve => setTimeout(resolve, VOLCENGINE_POLL_MS))
      continue
    }
    if (polled.statusCode === '20000003') return ''
    if (polled.statusCode !== '20000000') {
      throw new AppError('asr_http_failed', `Volcano Engine ASR query failed: ${polled.message || polled.statusCode}`)
    }
    if (isRecord(polled.body) && isRecord(polled.body.result) && typeof polled.body.result.text === 'string') {
      return polled.body.result.text.trim()
    }
    if (polled.body === undefined) {
      await new Promise(resolve => setTimeout(resolve, VOLCENGINE_POLL_MS))
      continue
    }
    throw new AppError('asr_invalid_response', 'Volcano Engine ASR returned an unexpected response shape')
  }
}
