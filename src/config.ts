import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'

export class AppError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AppError'
    this.code = code
  }
}

export function errorMessageOf(err: unknown): string {
  if (err instanceof AppError) return `${err.code}: ${err.message}`
  if (err instanceof Error) return err.message || err.name
  return String(err ?? 'unknown error')
}

const SECRET_KEY_PATTERN = /(api[_-]?key|secret[_-]?key|secret[_-]?id|authorization|access[_-]?token|password|credential)\s*[:=]\s*['"]?([^\s'",;}]{4,})['"]?/gi
const BEARER_PATTERN = /\bBearer\s+([A-Za-z0-9._\-~+/]{8,})\b/g

export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let out = String(text)
  out = out.replace(BEARER_PATTERN, 'Bearer ***')
  out = out.replace(SECRET_KEY_PATTERN, (_m, k: string) => `${k}=***`)
  for (const secret of extraSecrets) {
    const s = secret?.trim()
    if (s && s.length >= 4) out = out.split(s).join('***')
  }
  return out
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function collectBounded(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const length = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`HTTP response exceeds ${maxBytes} bytes`)
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.byteLength > maxBytes) throw new Error(`HTTP response exceeds ${maxBytes} bytes`)
    return buf
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`HTTP response exceeds ${maxBytes} bytes`)
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

export async function readBoundedBuffer(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted()
  return collectBounded(response, maxBytes, signal)
}

export async function readBoundedText(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  return (await collectBounded(response, maxBytes, signal)).toString('utf8')
}

export function linkedAbort(parent: AbortSignal, timeoutMs: number, timeoutMessage = 'Request timed out'): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error(timeoutMessage)), timeoutMs)
  const onAbort = (): void => ac.abort(parent.reason ?? new Error('aborted'))
  if (parent.aborted) onAbort()
  else parent.addEventListener('abort', onAbort, { once: true })
  return {
    signal: ac.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent.removeEventListener('abort', onAbort)
    },
  }
}

export interface AsrReplacementRule {
  from: string[]
  to: string
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function compileReplacementPattern(from: string): RegExp | null {
  const trimmed = from.trim()
  if (!trimmed) return null
  const tokens = trimmed.match(/[A-Za-z0-9_]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_\u4e00-\u9fff]/g)
  if (!tokens || tokens.length === 0) return null
  const body = tokens.map(escapeRegExp).join('\\s*')
  const pureLatin = /^[A-Za-z0-9_\s.-]+$/.test(trimmed) && tokens.some(t => /[A-Za-z]/.test(t))
  return new RegExp(pureLatin ? `\\b${body}\\b` : body, 'gi')
}

export function applyReplacements(text: string, rules: readonly AsrReplacementRule[]): string {
  let out = text
  for (const rule of rules) {
    if (!rule.to && rule.to !== '') continue
    for (const variant of rule.from ?? []) {
      const re = compileReplacementPattern(variant)
      if (re) out = out.replace(re, rule.to)
    }
  }
  return out
}

export function parseReplacementText(text: string): AsrReplacementRule[] {
  const rules: AsrReplacementRule[] = []
  for (const line of (text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf('=>') >= 0 ? trimmed.indexOf('=>') : trimmed.indexOf('=')
    if (idx <= 0) continue
    const left = trimmed.slice(0, idx)
    const right = trimmed.slice(idx + (trimmed.slice(idx, idx + 2) === '=>' ? 2 : 1)).trim()
    const from = left.split(/[,，|]/).map(s => s.trim()).filter(Boolean)
    if (from.length > 0) rules.push({ from, to: right })
  }
  return rules
}

export const ASR_BACKENDS = ['local', 'whisper', 'openai', 'dashscope', 'mimo', 'deepgram', 'tencent', 'volcengine', 'webspeech'] as const
export const TTS_ENGINES = ['edge', 'openai', 'mimo', 'vits', 'kokoro'] as const
export const WHISPER_MODELS = ['tiny', 'base', 'small', 'medium', 'large', 'turbo'] as const
export const WHISPER_ACCELERATIONS = ['default', 'vulkan', 'cuda'] as const
export const LANGUAGE_CODES = ['zh', 'en', 'ja', 'ko', 'auto'] as const

const SettingsSchema = z.object({
  llm: z.object({
    baseUrl: z.string().default('https://api.deepseek.com'),
    model: z.string().default('deepseek-chat'),
    temperature: z.number().min(0).max(2).default(0.3),
    maxTokens: z.number().int().min(64).max(32000).default(2000),
    maxSteps: z.number().int().min(1).max(30).default(12),
    contextBudgetTokens: z.number().int().min(8000).max(500000).default(48000),
    systemPromptExtra: z.string().default(''),
    loadProfile: z.boolean().default(false),
  }).default({}),
  asr: z.object({
    backend: z.enum(ASR_BACKENDS).default('local'),
    localLanguage: z.enum(LANGUAGE_CODES).default('zh'),
    useSenseVoice: z.boolean().default(true),
    senseITN: z.boolean().default(true),
    silenceMs: z.number().int().min(500).max(5000).default(1500),
    modelHost: z.string().default('https://huggingface.co'),
    localModelDir: z.string().default(''),
    localEncoderPath: z.string().default(''),
    localDecoderPath: z.string().default(''),
    localJoinerPath: z.string().default(''),
    localTokensPath: z.string().default(''),
    vadModelPath: z.string().default(''),
    senseModelPath: z.string().default(''),
    senseTokensPath: z.string().default(''),
    whisperModel: z.enum(WHISPER_MODELS).default('base'),
    whisperModelPath: z.string().default(''),
    whisperAcceleration: z.enum(WHISPER_ACCELERATIONS).default('default'),
    whisperPrompt: z.string().default(''),
    openaiEndpoint: z.string().default('https://api.groq.com/openai/v1/audio/transcriptions'),
    openaiModel: z.string().default('whisper-large-v3-turbo'),
    dashscopeHost: z.string().default('https://dashscope.aliyuncs.com'),
    dashscopeModel: z.string().default('qwen3-asr-flash'),
    mimoService: z.enum(['token-plan', 'api', 'custom']).default('token-plan'),
    mimoCluster: z.string().default('cn'),
    mimoCustomEndpoint: z.string().default(''),
    mimoModel: z.string().default('mimo-v2.5-asr'),
    deepgramEndpoint: z.string().default('https://api.deepgram.com/v1/listen'),
    deepgramModel: z.string().default('nova-3'),
    tencentAppId: z.string().default(''),
    tencentEngineType: z.string().default('16k_zh'),
    volcengineResourceId: z.string().default('volc.seedasr.auc'),
    replacementsText: z.string().default(''),
  }).default({}),
  polish: z.object({
    enabled: z.boolean().default(false),
    timeoutMs: z.number().int().min(2000).max(60000).default(15000),
    baseUrl: z.string().default(''),
    model: z.string().default(''),
    systemPrompt: z.string().default(''),
  }).default({}),
  tts: z.object({
    enabled: z.boolean().default(true),
    engine: z.enum(TTS_ENGINES).default('edge'),
    voice: z.string().default('zh-CN-XiaoxiaoNeural'),
    rate: z.number().min(0.5).max(2).default(1),
    openaiPreset: z.string().default('custom'),
    openaiBaseUrl: z.string().default('https://api.openai.com/v1'),
    openaiModel: z.string().default('tts-1'),
    openaiVoice: z.string().default('alloy'),
    mimoBaseUrl: z.string().default('https://api.xiaomimimo.com/v1'),
    mimoModel: z.string().default('mimo-v2.5-tts'),
    mimoVoice: z.string().default('mimo_default'),
    kokoroPrecision: z.enum(['int8', 'fp32']).default('int8'),
    localModelDir: z.string().default(''),
  }).default({}),
  agent: z.object({
    workspaceRoot: z.string().default(''),
    commandTimeoutMs: z.number().int().min(1000).max(300000).default(30000),
    maxToolOutputChars: z.number().int().min(2000).max(100000).default(16000),
    confirmDangerous: z.boolean().default(true),
  }).default({}),
  voice: z.object({
    autoSubmit: z.boolean().default(true),
    autoSubmitDelayMs: z.number().int().min(0).max(5000).default(800),
    silenceRms: z.number().min(0.002).max(0.2).default(0.015),
  }).default({}),
})

export type SettingsFile = z.infer<typeof SettingsSchema>

export interface SecretStore {
  llmApiKey: string
  asrOpenaiApiKey: string
  asrDashscopeApiKey: string
  asrMimoApiKey: string
  asrDeepgramApiKey: string
  asrTencentSecretId: string
  asrTencentSecretKey: string
  asrVolcengineApiKey: string
  ttsOpenaiApiKey: string
  ttsMimoApiKey: string
  polishApiKey: string
}

export type SecretKeyName = keyof SecretStore

export interface AppConfig {
  llm: SettingsFile['llm'] & { apiKey: string }
  asr: SettingsFile['asr'] & {
    openaiApiKey: string
    dashscopeApiKey: string
    mimoApiKey: string
    deepgramApiKey: string
    tencentSecretId: string
    tencentSecretKey: string
    volcengineApiKey: string
  }
  polish: SettingsFile['polish'] & { apiKey: string }
  tts: SettingsFile['tts'] & { openaiApiKey: string; mimoApiKey: string }
  agent: SettingsFile['agent']
  voice: SettingsFile['voice']
}

const SECRET_ENV: Record<SecretKeyName, readonly string[]> = {
  llmApiKey: ['LLM_API_KEY'],
  asrOpenaiApiKey: ['ASR_OPENAI_API_KEY'],
  asrDashscopeApiKey: ['DASHSCOPE_API_KEY'],
  asrMimoApiKey: ['MIMO_API_KEY'],
  asrDeepgramApiKey: ['DEEPGRAM_API_KEY'],
  asrTencentSecretId: ['TENCENT_SECRET_ID'],
  asrTencentSecretKey: ['TENCENT_SECRET_KEY'],
  asrVolcengineApiKey: ['VOLCENGINE_API_KEY', 'VOLC_API_KEY'],
  ttsOpenaiApiKey: ['TTS_OPENAI_API_KEY'],
  ttsMimoApiKey: ['MIMO_API_KEY'],
  polishApiKey: ['POLISH_API_KEY'],
}

const KEY_PATHS: Record<SecretKeyName, string> = {
  llmApiKey: 'llm.apiKey',
  asrOpenaiApiKey: 'asr.openaiApiKey',
  asrDashscopeApiKey: 'asr.dashscopeApiKey',
  asrMimoApiKey: 'asr.mimoApiKey',
  asrDeepgramApiKey: 'asr.deepgramApiKey',
  asrTencentSecretId: 'asr.tencentSecretId',
  asrTencentSecretKey: 'asr.tencentSecretKey',
  asrVolcengineApiKey: 'asr.volcengineApiKey',
  ttsOpenaiApiKey: 'tts.openaiApiKey',
  ttsMimoApiKey: 'tts.mimoApiKey',
  polishApiKey: 'polish.apiKey',
}

export function loadDotEnv(projectDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const p = join(projectDir, '.env')
  if (!existsSync(p)) return out
  try {
    for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const idx = t.indexOf('=')
      if (idx <= 0) continue
      const k = t.slice(0, idx).trim().replace(/^export\s+/, '')
      let v = t.slice(idx + 1).trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      out[k] = v
    }
  } catch {
    return out
  }
  return out
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch)) return base
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v)
    else out[k] = v
  }
  return out as T
}

function getNested(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => isPlainObject(acc) ? acc[key] : undefined, obj)
}

function setNested(obj: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.')
  let cur = obj
  for (let i = 0; i < keys.length - 1; i++) {
    if (!isPlainObject(cur[keys[i]])) cur[keys[i]] = {}
    cur = cur[keys[i]] as Record<string, unknown>
  }
  cur[keys[keys.length - 1]] = value
}

function maskOf(secret: string): { configured: boolean; mask: string } {
  const s = (secret || '').trim()
  if (!s) return { configured: false, mask: '' }
  return { configured: true, mask: `••••••${s.length >= 4 ? s.slice(-4) : ''}` }
}

async function writeJsonAtomic(path: string, value: unknown, tightenAcl = false): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, path)
  try { await chmod(path, 0o600) } catch { /* best effort on Windows */ }
  if (tightenAcl && process.platform === 'win32' && process.env.USERNAME) {
    await new Promise<void>(resolvePromise => {
      execFile('icacls', [path, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], {
        timeout: 5000,
        windowsHide: true,
      }, () => resolvePromise())
    })
  }
}

export class ConfigManager {
  private settings: SettingsFile
  private secrets: SecretStore
  private readonly settingsPath: string
  private readonly secretsPath: string
  private readonly dataDir: string
  private readonly dotEnv: Record<string, string>
  private writeChain: Promise<void> = Promise.resolve()

  constructor(private readonly projectDir: string) {
    this.dotEnv = loadDotEnv(projectDir)
    this.dataDir = process.env.ASR_HARNESS_DATA_DIR || join(projectDir, 'data')
    this.settingsPath = join(this.dataDir, 'settings.json')
    this.secretsPath = join(this.dataDir, 'secrets.json')

    const defaults = SettingsSchema.parse({})
    const workspaceFromEnv = process.env.WORKSPACE_ROOT || this.dotEnv.WORKSPACE_ROOT
    if (workspaceFromEnv) defaults.agent.workspaceRoot = workspaceFromEnv
    const llmBaseFromEnv = process.env.LLM_BASE_URL || this.dotEnv.LLM_BASE_URL
    if (llmBaseFromEnv) defaults.llm.baseUrl = llmBaseFromEnv
    const llmModelFromEnv = process.env.LLM_MODEL || this.dotEnv.LLM_MODEL
    if (llmModelFromEnv) defaults.llm.model = llmModelFromEnv
    const ttsEnabledEnv = process.env.TTS_ENABLED || this.dotEnv.TTS_ENABLED
    if (ttsEnabledEnv === '0' || ttsEnabledEnv === 'false') defaults.tts.enabled = false

    let stored: unknown = {}
    let storedSecrets: Partial<SecretStore> = {}
    try {
      if (existsSync(this.settingsPath)) stored = JSON.parse(readFileSync(this.settingsPath, 'utf8'))
      if (existsSync(this.secretsPath)) storedSecrets = JSON.parse(readFileSync(this.secretsPath, 'utf8')) as Partial<SecretStore>
    } catch {
      stored = {}
      storedSecrets = {}
    }
    const merged = SettingsSchema.safeParse(deepMerge(defaults, stored))
    this.settings = merged.success ? merged.data : defaults
    const secrets = {} as SecretStore
    for (const key of Object.keys(SECRET_ENV) as SecretKeyName[]) {
      const fromEnv = SECRET_ENV[key].map(name => process.env[name] || this.dotEnv[name]).find(Boolean)
      secrets[key] = storedSecrets[key] || fromEnv || ''
    }
    this.secrets = secrets
  }

  private effectiveWorkspaceRoot(): string {
    const raw = (process.env.WORKSPACE_ROOT || this.dotEnv.WORKSPACE_ROOT || this.settings.agent.workspaceRoot || '.').trim()
    const path = isAbsolute(raw) ? raw : resolve(this.projectDir, raw)
    return path || this.projectDir
  }

  get(): AppConfig {
    const s = this.settings
    const ttsEnv = process.env.TTS_ENABLED || this.dotEnv.TTS_ENABLED
    const ttsEnabled = (ttsEnv === '0' || ttsEnv === 'false') ? false : s.tts.enabled
    return {
      llm: {
        ...s.llm,
        baseUrl: (process.env.LLM_BASE_URL || this.dotEnv.LLM_BASE_URL || s.llm.baseUrl).trim(),
        model: (process.env.LLM_MODEL || this.dotEnv.LLM_MODEL || s.llm.model).trim(),
        apiKey: this.secrets.llmApiKey.trim(),
      },
      asr: {
        ...s.asr,
        openaiApiKey: this.secrets.asrOpenaiApiKey.trim(),
        dashscopeApiKey: this.secrets.asrDashscopeApiKey.trim(),
        mimoApiKey: this.secrets.asrMimoApiKey.trim(),
        deepgramApiKey: this.secrets.asrDeepgramApiKey.trim(),
        tencentSecretId: this.secrets.asrTencentSecretId.trim(),
        tencentSecretKey: this.secrets.asrTencentSecretKey.trim(),
        volcengineApiKey: this.secrets.asrVolcengineApiKey.trim(),
      },
      polish: { ...s.polish, apiKey: this.secrets.polishApiKey.trim() || this.secrets.llmApiKey.trim() },
      tts: {
        ...s.tts,
        enabled: ttsEnabled,
        openaiApiKey: this.secrets.ttsOpenaiApiKey.trim(),
        mimoApiKey: this.secrets.ttsMimoApiKey.trim(),
      },
      agent: { ...s.agent, workspaceRoot: this.effectiveWorkspaceRoot() },
      voice: { ...s.voice },
    }
  }

  getPublicView(): { settings: SettingsFile; secrets: Record<SecretKeyName, { configured: boolean; mask: string }> } {
    const eff = this.get()
    const settings = structuredClone(this.settings)
    settings.llm = { ...settings.llm, baseUrl: eff.llm.baseUrl, model: eff.llm.model }
    settings.agent = { ...settings.agent, workspaceRoot: eff.agent.workspaceRoot }
    settings.tts = { ...settings.tts, enabled: eff.tts.enabled }
    const secrets = {} as Record<SecretKeyName, { configured: boolean; mask: string }>
    for (const key of Object.keys(SECRET_ENV) as SecretKeyName[]) secrets[key] = maskOf(this.secrets[key])
    return { settings, secrets }
  }

  async update(patch: Record<string, unknown>): Promise<void> {
    const nonSecretPatch = structuredClone(patch)
    const secretUpdates = new Map<SecretKeyName, string>()
    for (const [key, path] of Object.entries(KEY_PATHS) as Array<[SecretKeyName, string]>) {
      const val = getNested(patch, path)
      if (val !== undefined && val !== null) {
        if (typeof val === 'string' && val.trim() !== '') secretUpdates.set(key, val.trim())
        setNested(nonSecretPatch as Record<string, unknown>, path, undefined)
      } else if (val === null) {
        secretUpdates.set(key, '')
        setNested(nonSecretPatch as Record<string, unknown>, path, undefined)
      }
    }
    const mergedSettings = SettingsSchema.parse(deepMerge(this.settings, nonSecretPatch))
    const mergedSecrets: SecretStore = { ...this.secrets }
    for (const [key, value] of secretUpdates) mergedSecrets[key] = value
    this.settings = mergedSettings
    this.secrets = mergedSecrets

    this.writeChain = this.writeChain.then(async () => {
      await mkdir(this.dataDir, { recursive: true })
      await writeJsonAtomic(this.settingsPath, this.settings)
      await writeJsonAtomic(this.secretsPath, this.secrets, true)
    })
    await this.writeChain
  }
}
