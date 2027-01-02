import { fork, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MsEdgeTTS, OUTPUT_FORMAT, type ProsodyOptions } from 'msedge-tts'
import {
  AppError,
  isRecord,
  linkedAbort,
  readBoundedBuffer,
  readBoundedText,
  type AppConfig,
} from '../config.js'
import { ensureModel, kokoroPaths, vitsPaths } from '../models.js'
import { cleanForSynthesis, type TtsEngine, type TtsSynthesizeOptions, type TtsSynthesizedAudio } from './queue.js'

export interface OpenAiPreset {
  id: string
  label: string
  baseUrl: string
  model: string
  voices: readonly string[]
  requiresKey: boolean
}

export const TTS_OPENAI_PRESETS: readonly OpenAiPreset[] = [
  { id: 'custom', label: '自定义', baseUrl: 'https://api.openai.com/v1', model: 'tts-1', voices: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse', 'marin', 'cedar'], requiresKey: false },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'tts-1', voices: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse', 'marin', 'cedar'], requiresKey: true },
  { id: 'siliconflow', label: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/CosyVoice2-0.5B', voices: ['alex', 'anna', 'bella', 'benjamin', 'charles', 'claire', 'david', 'diana'], requiresKey: true },
  { id: 'selfhosted-vllm', label: '自建 vLLM-Omni', baseUrl: 'http://127.0.0.1:8000/v1', model: 'tts-1', voices: ['default'], requiresKey: false },
]

export function resolveTtsOpenAiPreset(presetId: string | undefined): OpenAiPreset | undefined {
  return TTS_OPENAI_PRESETS.find(p => p.id === (presetId || 'custom'))
}

export const VITS_SPEAKERS = [
  { name: 'suyingxue', sid: 0, zh: '素映雪' },
  { name: 'gunian', sid: 1, zh: '顾念' },
  { name: 'fushiyu', sid: 2, zh: '傅斯遇' },
  { name: 'bingjiao', sid: 3, zh: '冰娇' },
  { name: 'bazong', sid: 4, zh: '霸总' },
] as const

export const KOKORO_NAMED_VOICES = [
  { name: 'zf_xiaobei', sid: 48, zh: '小北' },
  { name: 'zf_xiaoni', sid: 49, zh: '小妮' },
  { name: 'zf_xiaoxiao', sid: 50, zh: '小小' },
  { name: 'zf_xiaoyi', sid: 51, zh: '小艺' },
  { name: '62', sid: 62, zh: '男声 62' },
  { name: '68', sid: 68, zh: '男声 68' },
  { name: '75', sid: 75, zh: '男声 75' },
  { name: '76', sid: 76, zh: '男声 76' },
] as const

export const EDGE_COMMON_VOICES = [
  'zh-CN-XiaoxiaoNeural', 'zh-CN-XiaoyiNeural', 'zh-CN-YunxiNeural', 'zh-CN-YunjianNeural',
  'zh-CN-YunyangNeural', 'zh-CN-YunxiaNeural', 'zh-CN-liaoning-XiaobeiNeural', 'zh-CN-shaanxi-XiaoniNeural',
  'zh-HK-HiuMaanNeural', 'zh-TW-HsiaoYuNeural', 'en-US-AriaNeural', 'en-US-GuyNeural', 'ja-JP-NanamiNeural', 'ko-KR-SunHiNeural',
] as const

export function vitsSid(voice: string | undefined): number {
  const key = (voice || '').trim().toLowerCase()
  const hit = VITS_SPEAKERS.find(s => s.name === key || String(s.sid) === key)
  return hit ? hit.sid : 0
}

export function kokoroSid(voice: string | undefined): number {
  const key = (voice || '').trim().toLowerCase()
  const hit = KOKORO_NAMED_VOICES.find(v => v.name === key || String(v.sid) === key)
  if (hit) return hit.sid
  const n = Number(key)
  if (Number.isInteger(n) && n >= 0 && n <= 102) return n
  return 0
}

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

const EDGE_METADATA = { wordBoundaryEnabled: false, sentenceBoundaryEnabled: false } as const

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
  return (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) || (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33)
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
      try { void state.close() } catch { /* ignore */ }
    }
  }

  async synthesize(text: string, options: TtsSynthesizeOptions = {}): Promise<Buffer> {
    const spoken = escapeXmlText(cleanForSynthesis(text))
    if (spoken === '') return Buffer.alloc(0)
    const tts = this.createTts()
    const state = { aborted: false, close: () => tts.close() }
    this.active.set(tts, state)
    try {
      await tts.setMetadata(options.voice ?? this.voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, EDGE_METADATA)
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
      try { await tts.close() } catch { /* ignore */ }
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
    try { await tts.close() } catch { /* ignore */ }
  }
}

export interface OpenAiTtsOptions {
  baseUrl: string
  model: string
  voice: string
  apiKey?: string
  rate?: number
  timeoutMs?: number
}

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
      if (!res.ok) throw new AppError('tts_http_failed', `OpenAI TTS HTTP ${res.status}: ${buf.toString('utf8').slice(0, 200)}`)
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

export interface MimoTtsOptions {
  baseUrl: string
  model: string
  voice: string
  apiKey?: string
  rate?: number
  timeoutMs?: number
}

function sniffAudioMime(buf: Buffer): string {
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav'
  if (buf.length >= 4 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'audio/mpeg'
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg'
  if (buf.length >= 6 && buf.toString('ascii', 0, 4) === 'fLaC') return 'audio/flac'
  return ''
}

function extractMimoAudio(parsed: unknown): string | null {
  if (!isRecord(parsed) || !Array.isArray(parsed.choices) || !isRecord(parsed.choices[0])) return null
  const message = parsed.choices[0].message
  if (!isRecord(message) || !isRecord(message.audio)) return null
  return typeof message.audio.data === 'string' && message.audio.data ? message.audio.data : null
}

export class MimoTtsEngine implements TtsEngine {
  readonly mime = 'audio/wav'
  private cfg: MimoTtsOptions
  private active = new Set<AbortController>()
  private closed = false

  constructor(options: MimoTtsOptions) {
    this.cfg = { ...options }
  }

  updateVoice(voice?: string, rate?: number): void {
    if (voice) this.cfg.voice = voice
    if (rate !== undefined) this.cfg.rate = rate
  }

  interrupt(): void {
    for (const ac of this.active) ac.abort(new Error('tts interrupted'))
  }

  private styleInstruction(rate: number | undefined): string {
    return rate !== undefined && Number.isFinite(rate) && rate > 0 && rate !== 1
      ? (rate > 1 ? `语速加快到约 ${rate} 倍` : `语速放慢到约 ${rate} 倍`)
      : ''
  }

  async synthesizeWithMime(text: string, options: TtsSynthesizeOptions = {}): Promise<TtsSynthesizedAudio> {
    if (this.closed) throw new AppError('tts_closed', 'MiMo TTS engine is closed')
    const input = text.trim()
    if (!input) return { buf: Buffer.alloc(0), mime: this.mime }
    if (!this.cfg.baseUrl) throw new AppError('tts_not_configured', 'MiMo TTS baseUrl is not configured')
    if (!this.cfg.apiKey?.trim()) throw new AppError('tts_key_missing', 'MiMo TTS API key is not configured')
    const url = `${this.cfg.baseUrl.trim().replace(/\/+$/, '')}/chat/completions`
    if (!/^https?:\/\//i.test(url)) throw new AppError('tts_url_invalid', 'MiMo TTS baseUrl must be HTTP or HTTPS')
    const instruction = this.styleInstruction(options.rate ?? this.cfg.rate)
    const messages = instruction
      ? [{ role: 'user', content: instruction }, { role: 'assistant', content: input }]
      : [{ role: 'assistant', content: input }]
    const ac = new AbortController()
    this.active.add(ac)
    const timer = setTimeout(() => ac.abort(new Error('MiMo TTS timed out')), this.cfg.timeoutMs ?? 60_000)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'api-key': this.cfg.apiKey.trim() },
        body: JSON.stringify({
          model: this.cfg.model.trim() || 'mimo-v2.5-tts',
          messages,
          audio: { voice: (options.voice ?? this.cfg.voice).trim(), format: 'wav' },
          stream: false,
        }),
        signal: ac.signal,
        redirect: 'error',
      })
      if (!res.ok) {
        const detail = await readBoundedText(res, 4096).catch(() => '')
        throw new AppError('tts_http_failed', `MiMo TTS HTTP ${res.status}: ${detail.slice(0, 200)}`)
      }
      const raw = await readBoundedText(res, 30 * 1024 * 1024)
      let parsed: unknown
      try { parsed = JSON.parse(raw) } catch {
        throw new AppError('tts_invalid_response', 'MiMo TTS returned non-JSON response')
      }
      const data = extractMimoAudio(parsed)
      if (!data) throw new AppError('tts_empty_audio', 'MiMo TTS returned no audio')
      const buf = Buffer.from(data, 'base64')
      if (buf.length === 0) throw new AppError('tts_empty_audio', 'MiMo TTS returned empty audio')
      const mime = sniffAudioMime(buf) || (res.headers.get('content-type') ?? '').toLowerCase().split(';', 1)[0].trim()
      if (!mime.startsWith('audio/')) throw new AppError('tts_invalid_response', 'MiMo TTS response is not audio')
      return { buf, mime }
    } finally {
      clearTimeout(timer)
      this.active.delete(ac)
    }
  }

  async synthesize(text: string, options: TtsSynthesizeOptions = {}): Promise<Buffer> {
    return (await this.synthesizeWithMime(text, options)).buf
  }

  async close(): Promise<void> {
    this.closed = true
    this.interrupt()
  }
}

export interface LocalTtsContext {
  modelCacheDir: string
  modelHost?: string
  onProgress?: (info: { key: string; file: string; percent: number }) => void
}

export interface LocalTtsOptions {
  kind: 'vits' | 'kokoro'
  precision?: 'int8' | 'fp32'
  voice?: string
  rate?: number
  modelDir?: string
  ctx: LocalTtsContext
  childPath?: string
}

interface LocalTtsPending {
  resolve: (data: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export class LocalTtsEngine implements TtsEngine {
  readonly mime = 'audio/wav'
  private readonly opts: LocalTtsOptions
  private child: ChildProcess | null = null
  private childKey = ''
  private nextId = 0
  private pending = new Map<number, LocalTtsPending>()
  private loading: Promise<void> | null = null
  private closed = false
  private readonly childPath: string

  constructor(options: LocalTtsOptions) {
    this.opts = options
    const here = dirname(fileURLToPath(import.meta.url))
    this.childPath = options.childPath ?? join(here, 'tts', 'local-child.mjs')
  }

  private async resolvePaths(): Promise<Record<string, string>> {
    const kindKey = this.opts.kind === 'kokoro' ? (this.opts.precision === 'fp32' ? 'kokoro-fp32' : 'kokoro-int8') : 'vits'
    const customDir = this.opts.modelDir?.trim()
    if (customDir) {
      const paths = this.opts.kind === 'kokoro' ? kokoroPaths(this.opts.ctx.modelCacheDir, this.opts.precision ?? 'int8', customDir) : vitsPaths(this.opts.ctx.modelCacheDir, customDir)
      const required = this.opts.kind === 'kokoro'
        ? [paths.model, paths.voices, paths.tokens, paths.lexicon.split(',')[0]]
        : [paths.model, paths.lexicon, paths.tokens]
      if (required.some(p => !existsSync(p))) throw new AppError('tts_model_missing', `自定义本地 TTS 模型文件不完整：${customDir}`)
      return paths
    }
    await ensureModel(kindKey as 'vits' | 'kokoro-int8' | 'kokoro-fp32', {
      cacheDir: this.opts.ctx.modelCacheDir,
      preferredHost: this.opts.ctx.modelHost,
      onProgress: p => this.opts.ctx.onProgress?.({ key: p.key, file: p.file, percent: p.percent }),
    })
    return this.opts.kind === 'kokoro'
      ? kokoroPaths(this.opts.ctx.modelCacheDir, this.opts.precision ?? 'int8')
      : vitsPaths(this.opts.ctx.modelCacheDir)
  }

  private async ensureChild(): Promise<void> {
    if (this.closed) throw new AppError('tts_closed', 'Local TTS engine is closed')
    const paths = await this.resolvePaths()
    const key = JSON.stringify([this.opts.kind, paths])
    if (this.child && this.child.exitCode === null && this.childKey === key) return
    if (this.loading) await this.loading
    if (this.child && this.child.exitCode === null && this.childKey === key) return
    const task = this.boot(paths, key)
    this.loading = task
    try {
      await task
    } finally {
      if (this.loading === task) this.loading = null
    }
  }

  private async boot(paths: Record<string, string>, key: string): Promise<void> {
    this.killChild()
    const child = fork(this.childPath, [], {
      execPath: process.execPath,
      env: cleanLocalTtsEnv(),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    this.child = child
    child.stderr?.on('data', (chunk) => {
      if (process.env.ASR_DEBUG_CHILD_STDERR) process.stderr.write(`[tts-child] ${String(chunk)}`)
    })
    child.on('message', (msg: { id?: number; ok?: boolean; error?: string; sampleRate?: number; samples?: string }) => {
      if (typeof msg?.id !== 'number') return
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.ok) pending.resolve(msg as Record<string, unknown>)
      else pending.reject(new AppError('tts_local_failed', msg.error || 'Local TTS failed'))
    })
    child.on('exit', (code) => {
      if (this.child !== child) return
      this.child = null
      this.childKey = ''
      this.rejectAll(new AppError('tts_child_exited', `Local TTS child exited (code=${code})`))
    })
    child.on('error', (err) => {
      if (this.child !== child) return
      this.child = null
      this.rejectAll(new AppError('tts_child_error', `Local TTS child error: ${err.message}`))
    })
    await this.rpc({ type: 'init', kind: this.opts.kind, paths }, 120_000)
    this.childKey = key
  }

  private rpc(payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const child = this.child
    if (!child || !child.connected) return Promise.reject(new AppError('tts_child_down', 'Local TTS child is not connected'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new AppError('tts_child_timeout', `Local TTS ${String(payload.type)} timed out after ${timeoutMs}ms`))
        this.killChild()
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      child.send({ id, ...payload }, (err) => {
        if (!err) return
        const p = this.pending.get(id)
        if (!p) return
        clearTimeout(p.timer)
        this.pending.delete(id)
        p.reject(err)
      })
    })
  }

  private rejectAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  private killChild(): void {
    const child = this.child
    this.child = null
    this.childKey = ''
    if (!child) return
    this.rejectAll(new AppError('tts_child_closed', 'Local TTS child closed'))
    try { child.kill() } catch { /* ignore */ }
  }

  async synthesize(text: string, options: TtsSynthesizeOptions = {}): Promise<Buffer> {
    const input = cleanForSynthesis(text)
    if (!input) return Buffer.alloc(0)
    await this.ensureChild()
    const sid = this.opts.kind === 'kokoro' ? kokoroSid(options.voice ?? this.opts.voice) : vitsSid(options.voice ?? this.opts.voice)
    const speed = options.rate ?? this.opts.rate ?? 1
    const data = await this.rpc({ type: 'synth', text: input, sid, speed }, 120_000)
    const sampleRate = Number(data.sampleRate ?? 24_000)
    const bytes = Buffer.from(typeof data.samples === 'string' ? data.samples : '', 'base64')
    if (bytes.length === 0) return Buffer.alloc(0)
    const aligned = new Uint8Array(bytes.length)
    aligned.set(bytes)
    const samples = new Float32Array(aligned.buffer, 0, Math.floor(aligned.byteLength / 4))
    return encodeFloat32Wav(samples, sampleRate)
  }

  interrupt(): void {
    this.killChild()
  }

  async close(): Promise<void> {
    this.closed = true
    const child = this.child
    if (child && child.exitCode === null && child.connected) {
      await this.rpc({ type: 'close' }, 1500).catch(() => undefined)
      try { child.kill() } catch { /* ignore */ }
    }
    this.killChild()
  }
}

function cleanLocalTtsEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'COMSPEC']
  const out: NodeJS.ProcessEnv = {}
  for (const key of keep) if (process.env[key] !== undefined) out[key] = process.env[key]
  return out
}

function encodeFloat32Wav(samples: Float32Array, sampleRate: number): Buffer {
  const dataBytes = samples.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i++) {
    let v = Number.isFinite(samples[i]) ? samples[i] : 0
    if (v > 1) v = 1
    if (v < -1) v = -1
    buf.writeInt16LE(v < 0 ? Math.round(v * 32768) : Math.round(v * 32767), 44 + i * 2)
  }
  return buf
}

export interface DynamicTtsHandle {
  engine: TtsEngine
  refresh: () => void
  close: () => Promise<void>
}

export function ttsConfigSignature(cfg: AppConfig['tts']): string {
  return JSON.stringify([
    cfg.engine, cfg.voice, cfg.rate, cfg.openaiPreset, cfg.openaiBaseUrl, cfg.openaiModel, cfg.openaiVoice,
    cfg.openaiApiKey ? 'key' : 'nokey', cfg.mimoBaseUrl, cfg.mimoModel, cfg.mimoVoice, cfg.mimoApiKey ? 'key' : 'nokey',
    cfg.kokoroPrecision, cfg.localModelDir,
  ])
}

export function defaultTtsEngineFactory(cfg: AppConfig['tts'], ctx: LocalTtsContext = { modelCacheDir: join(process.cwd(), 'models') }): TtsEngine {
  if (cfg.engine === 'openai') {
    const preset = resolveTtsOpenAiPreset(cfg.openaiPreset)
    return new OpenAiTtsEngine({
      baseUrl: cfg.openaiBaseUrl.trim() || preset?.baseUrl || 'https://api.openai.com/v1',
      model: cfg.openaiModel.trim() || preset?.model || 'tts-1',
      voice: cfg.openaiVoice.trim() || preset?.voices[0] || 'alloy',
      apiKey: cfg.openaiApiKey,
      rate: cfg.rate,
    })
  }
  if (cfg.engine === 'mimo') {
    return new MimoTtsEngine({
      baseUrl: cfg.mimoBaseUrl.trim() || 'https://api.xiaomimimo.com/v1',
      model: cfg.mimoModel.trim() || 'mimo-v2.5-tts',
      voice: cfg.mimoVoice.trim() || 'mimo_default',
      apiKey: cfg.mimoApiKey,
      rate: cfg.rate,
    })
  }
  if (cfg.engine === 'vits' || cfg.engine === 'kokoro') {
    return new LocalTtsEngine({
      kind: cfg.engine,
      precision: cfg.kokoroPrecision,
      voice: cfg.voice,
      rate: cfg.rate,
      modelDir: cfg.localModelDir,
      ctx,
    })
  }
  return new EdgeTtsEngine({ voice: cfg.voice, rate: cfg.rate })
}

export function createDynamicTts(
  getConfig: () => AppConfig['tts'],
  buildEngine: (cfg: AppConfig['tts']) => TtsEngine = defaultTtsEngineFactory,
): DynamicTtsHandle {
  let signature = ''
  let inner: TtsEngine
  const initial = getConfig()
  signature = ttsConfigSignature(initial)
  inner = buildEngine(initial)
  return {
    get engine(): TtsEngine { return inner },
    refresh: (): void => {
      const next = getConfig()
      const sig = ttsConfigSignature(next)
      if (sig === signature) return
      const old = inner
      inner = buildEngine(next)
      signature = sig
      try { void old.close() } catch { /* ignore */ }
    },
    close: async (): Promise<void> => {
      await inner.close()
    },
  }
}
