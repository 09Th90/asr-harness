import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { AsrReplacementRule } from './asr/replacements.js'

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
    backend: z.enum(['local', 'openai', 'dashscope', 'mimo']).default('local'),
    localLanguage: z.enum(['zh', 'en', 'ja', 'ko']).default('zh'),
    useSenseVoice: z.boolean().default(true),
    senseITN: z.boolean().default(true),
    silenceMs: z.number().int().min(500).max(5000).default(1500),
    modelHost: z.string().default('https://huggingface.co'),
    openaiEndpoint: z.string().default('https://api.groq.com/openai/v1/audio/transcriptions'),
    openaiModel: z.string().default('whisper-large-v3-turbo'),
    dashscopeHost: z.string().default('https://dashscope.aliyuncs.com'),
    dashscopeModel: z.string().default('qwen3-asr-flash'),
    mimoService: z.enum(['token-plan', 'custom']).default('token-plan'),
    mimoCluster: z.string().default('cn'),
    mimoCustomEndpoint: z.string().default(''),
    mimoModel: z.string().default('mimo-v2.5-asr'),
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
    engine: z.enum(['edge', 'openai']).default('edge'),
    voice: z.string().default('zh-CN-XiaoxiaoNeural'),
    rate: z.number().min(0.5).max(2).default(1),
    openaiBaseUrl: z.string().default('https://api.openai.com/v1'),
    openaiModel: z.string().default('tts-1'),
    openaiVoice: z.string().default('alloy'),
  }).default({}),
  agent: z.object({
    workspaceRoot: z.string().default('G:\\Agent Work\\软件开发'),
    commandTimeoutMs: z.number().int().min(1000).max(300000).default(30000),
    maxToolOutputChars: z.number().int().min(2000).max(100000).default(16000),
    confirmDangerous: z.boolean().default(true),
  }).default({}),
  voice: z.object({
    autoSubmit: z.boolean().default(true),
    autoSubmitDelayMs: z.number().int().min(0).max(5000).default(800),
    bargeIn: z.boolean().default(true),
    silenceRms: z.number().min(0.002).max(0.2).default(0.015),
  }).default({}),
})

export type SettingsFile = z.infer<typeof SettingsSchema>

export interface SecretStore {
  llmApiKey: string
  asrOpenaiApiKey: string
  asrDashscopeApiKey: string
  asrMimoApiKey: string
  ttsOpenaiApiKey: string
  polishApiKey: string
}

export type SecretKeyName = keyof SecretStore

export interface AppConfig {
  llm: SettingsFile['llm'] & { apiKey: string }
  asr: SettingsFile['asr'] & {
    openaiApiKey: string
    dashscopeApiKey: string
    mimoApiKey: string
  }
  polish: SettingsFile['polish'] & { apiKey: string }
  tts: SettingsFile['tts'] & { openaiApiKey: string }
  agent: SettingsFile['agent']
  voice: SettingsFile['voice']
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
    // ignore unreadable .env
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

const KEY_PATHS: Record<SecretKeyName, string> = {
  llmApiKey: 'llm.apiKey',
  asrOpenaiApiKey: 'asr.openaiApiKey',
  asrDashscopeApiKey: 'asr.dashscopeApiKey',
  asrMimoApiKey: 'asr.mimoApiKey',
  ttsOpenaiApiKey: 'tts.openaiApiKey',
  polishApiKey: 'polish.apiKey',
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
    // Restrict secrets.json to current user only (best effort; never block saving).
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
    else if (!existsSync(defaults.agent.workspaceRoot)) defaults.agent.workspaceRoot = projectDir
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
      // ignore malformed persisted files; keep defaults
    }
    const merged = SettingsSchema.safeParse(deepMerge(defaults, stored))
    this.settings = merged.success ? merged.data : defaults
    this.secrets = {
      llmApiKey: storedSecrets.llmApiKey || process.env.LLM_API_KEY || this.dotEnv.LLM_API_KEY || '',
      asrOpenaiApiKey: storedSecrets.asrOpenaiApiKey || process.env.ASR_OPENAI_API_KEY || this.dotEnv.ASR_OPENAI_API_KEY || '',
      asrDashscopeApiKey: storedSecrets.asrDashscopeApiKey || process.env.DASHSCOPE_API_KEY || this.dotEnv.DASHSCOPE_API_KEY || '',
      asrMimoApiKey: storedSecrets.asrMimoApiKey || process.env.MIMO_API_KEY || this.dotEnv.MIMO_API_KEY || '',
      ttsOpenaiApiKey: storedSecrets.ttsOpenaiApiKey || '',
      polishApiKey: storedSecrets.polishApiKey || '',
    }
  }

  get(): AppConfig {
    const s = this.settings
    const rawWs = process.env.WORKSPACE_ROOT || this.dotEnv.WORKSPACE_ROOT || s.agent.workspaceRoot
    const ws = isAbsolute(rawWs) ? rawWs : resolve(process.cwd(), rawWs)
    const baseUrl = (process.env.LLM_BASE_URL || this.dotEnv.LLM_BASE_URL || s.llm.baseUrl).trim()
    const model = (process.env.LLM_MODEL || this.dotEnv.LLM_MODEL || s.llm.model).trim()
    const ttsEnv = process.env.TTS_ENABLED || this.dotEnv.TTS_ENABLED
    const ttsEnabled = (ttsEnv === '0' || ttsEnv === 'false') ? false : s.tts.enabled
    return {
      llm: { ...s.llm, baseUrl, model, apiKey: this.secrets.llmApiKey.trim() },
      asr: {
        ...s.asr,
        openaiApiKey: this.secrets.asrOpenaiApiKey.trim(),
        dashscopeApiKey: this.secrets.asrDashscopeApiKey.trim(),
        mimoApiKey: this.secrets.asrMimoApiKey.trim(),
      },
      polish: { ...s.polish, apiKey: this.secrets.polishApiKey.trim() || this.secrets.llmApiKey.trim() },
      tts: { ...s.tts, enabled: ttsEnabled, openaiApiKey: this.secrets.ttsOpenaiApiKey },
      agent: { ...s.agent, workspaceRoot: ws },
      voice: { ...s.voice },
    }
  }

  getPublicView(): { settings: SettingsFile; secrets: Record<SecretKeyName, { configured: boolean; mask: string }> } {
    const eff = this.get()
    const settings = structuredClone(this.settings)
    settings.llm = { ...settings.llm, baseUrl: eff.llm.baseUrl, model: eff.llm.model }
    settings.agent = { ...settings.agent, workspaceRoot: eff.agent.workspaceRoot }
    settings.tts = { ...settings.tts, enabled: eff.tts.enabled }
    return {
      settings: structuredClone(this.settings),
      secrets: {
        llmApiKey: maskOf(this.secrets.llmApiKey),
        asrOpenaiApiKey: maskOf(this.secrets.asrOpenaiApiKey),
        asrDashscopeApiKey: maskOf(this.secrets.asrDashscopeApiKey),
        asrMimoApiKey: maskOf(this.secrets.asrMimoApiKey),
        ttsOpenaiApiKey: maskOf(this.secrets.ttsOpenaiApiKey),
        polishApiKey: maskOf(this.secrets.polishApiKey),
      },
    }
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
