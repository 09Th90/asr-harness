import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { AppError } from './config.js'

export const HOST_PRIMARY = 'https://huggingface.co'
export const HOST_FALLBACK = 'https://hf-mirror.com'

export interface ModelFileSpec {
  file: string
  sha256: string
  revision?: string
}

export interface ModelSpec {
  repo: string
  revision?: string
  dir?: string
  encoder?: string
  decoder?: string
  joiner?: string
  tokens?: string
  model?: string
  file?: string
  finalizePadSec?: number
  files: readonly ModelFileSpec[]
}

const VITS_REPO = 'csukuangfj/sherpa-onnx-vits-zh-ll'
const KOKORO_INT8_REPO = 'csukuangfj/kokoro-int8-multi-lang-v1_1'
const KOKORO_FP32_REPO = 'csukuangfj/kokoro-multi-lang-v1_1'
const KOKORO_INT8_REVISION = '155831f1b4ba23b1f5c058be6a61df90cefb2a37'
const KOKORO_FP32_REVISION = '914313412b607d95400bcd12446233fbd1248801'
const WHISPER_REPO = 'ggerganov/whisper.cpp'

const KOKORO_SHARED_FILES: readonly ModelFileSpec[] = [
  { file: 'voices.bin', sha256: 'e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c' },
  { file: 'tokens.txt', sha256: '931ab2df2400cd65d580a22402024c2347ced8ae9ea300e545144b1aacc48e14' },
  { file: 'lexicon-us-en.txt', sha256: '7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14' },
  { file: 'lexicon-zh.txt', sha256: '11111d8cd695fba2ace1367a1d0a708b586e6ef5c1f9be91da5d7eef129b651c' },
  { file: 'date-zh.fst', sha256: 'eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718' },
  { file: 'number-zh.fst', sha256: '743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd' },
  { file: 'phone-zh.fst', sha256: '1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7' },
]

function whisperSpec(model: string, file: string, sha256: string): ModelSpec {
  return { repo: WHISPER_REPO, dir: 'whisper', model: file, files: [{ file, sha256 }] }
}

export const MODEL_SPECS = {
  zh: {
    repo: 'csukuangfj/sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30',
    encoder: 'encoder.int8.onnx',
    decoder: 'decoder.onnx',
    joiner: 'joiner.int8.onnx',
    tokens: 'tokens.txt',
    finalizePadSec: 0.5,
    files: [
      { file: 'encoder.int8.onnx', sha256: '5ac51e27981bb4dab01bb9be4958453ba50c3b61c063ddda0eab23fd3671aa4f' },
      { file: 'decoder.onnx', sha256: '06522ad63cec0fdf6809f4e1db9bb4f7d710c34582e3b35db62ac60eccafac7e' },
      { file: 'joiner.int8.onnx', sha256: 'b34584dc6f561089e1d747fedebb3765f2caa72c927ef54d7ca55e5ae40a814b' },
      { file: 'tokens.txt', sha256: '6193c7ea1c96d0d9a1e9652789b40d13a8a913b434a5451e93158f5a09fd6652' },
    ],
  },
  en: {
    repo: 'csukuangfj/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06',
    revision: '572aaf4e2e0c603c3fc2a574d096e755a178faa1',
    encoder: 'encoder.onnx',
    decoder: 'decoder.onnx',
    joiner: 'joiner.onnx',
    tokens: 'tokens.txt',
    finalizePadSec: 1.5,
    files: [
      { file: 'encoder.onnx', sha256: 'd4881c57449d581e0770fd53fa66c2fdc6cd167d92ece7c715e603defc96d9d4' },
      { file: 'decoder.onnx', sha256: '455ba38466fce8d5a57e7db68a323b684079ca4d9e1dd93a740d9b2429aae3b1' },
      { file: 'joiner.onnx', sha256: 'd406f616736350e2a7df3e39398b78eb2fc1a2ca6973a19d3853fa3227e25b52' },
      { file: 'tokens.txt', sha256: '396dbeb5f4858875690716084f54e90d339679d0ba3e6b5b584f3d7589254d2d' },
    ],
  },
  vad: {
    repo: 'csukuangfj/vad',
    file: 'silero_vad.onnx',
    files: [{ file: 'silero_vad.onnx', sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28' }],
  },
  sense: {
    repo: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17',
    model: 'model.int8.onnx',
    tokens: 'tokens.txt',
    files: [
      { file: 'model.int8.onnx', sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51' },
      { file: 'tokens.txt', sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc' },
    ],
  },
  'whisper-tiny': whisperSpec('tiny', 'ggml-tiny.bin', 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21'),
  'whisper-base': whisperSpec('base', 'ggml-base.bin', '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe'),
  'whisper-small': whisperSpec('small', 'ggml-small.bin', '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b'),
  'whisper-medium': whisperSpec('medium', 'ggml-medium.bin', '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208'),
  'whisper-large': whisperSpec('large', 'ggml-large-v3.bin', '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2'),
  'whisper-turbo': whisperSpec('turbo', 'ggml-large-v3-turbo.bin', '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69'),
  vits: {
    repo: VITS_REPO,
    model: 'model.onnx',
    tokens: 'tokens.txt',
    files: [
      { file: 'model.onnx', sha256: '6c349bdd73dc928234dd7bc86929748bba32cd5264d32d915bf7b7aa0595965b' },
      { file: 'lexicon.txt', sha256: 'b3a82f16b286c424953dea3686039e7ab465fa8e15d87ef8abd0ec69175beb21' },
      { file: 'tokens.txt', sha256: '34b035b9aeb070df6188b022f29c00e0e142c7ade9f25611ced65db5e9cc8402' },
      { file: 'G_multisperaker_latest.json', sha256: 'f31e4bf23827c3528fdf090fd7b6fb8e63333709b80670d40fa864f1fa9fadf3' },
      { file: 'date.fst', sha256: 'eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718' },
      { file: 'phone.fst', sha256: '1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7' },
      { file: 'number.fst', sha256: '743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd' },
    ],
  },
  'kokoro-int8': {
    repo: KOKORO_INT8_REPO,
    model: 'model.int8.onnx',
    tokens: 'tokens.txt',
    files: [
      { file: 'model.int8.onnx', revision: KOKORO_INT8_REVISION, sha256: 'bda15858163726a492d02a9a727bc263551b86ac77f90812c4b30ff41d380e26' },
      ...KOKORO_SHARED_FILES.map(f => ({ ...f, revision: KOKORO_INT8_REVISION })),
    ],
  },
  'kokoro-fp32': {
    repo: KOKORO_FP32_REPO,
    model: 'model.onnx',
    tokens: 'tokens.txt',
    files: [
      { file: 'model.onnx', revision: KOKORO_FP32_REVISION, sha256: 'acc4adc175b9d9986106cd20060329673ad5a2e12ef3c557d2d3745b694f8b38' },
      ...KOKORO_SHARED_FILES.map(f => ({ ...f, revision: KOKORO_FP32_REVISION })),
    ],
  },
} as const satisfies Record<string, ModelSpec>

export type ModelKey = keyof typeof MODEL_SPECS

export interface LocalModelPaths {
  repoDir: string
  encoder?: string
  decoder?: string
  joiner?: string
  tokens?: string
  vadModel?: string
  model?: string
  modelTokens?: string
  finalizePadSec: number
}

export interface EnsureModelOptions {
  cacheDir: string
  preferredHost?: string
  allowCustomHost?: boolean
  signal?: AbortSignal
  onProgress?: (info: { key: ModelKey; file: string; receivedBytes: number; totalBytes: number; percent: number }) => void
}

const verifiedCache = new Map<string, string>()
const inflight = new Map<ModelKey, Promise<LocalModelPaths>>()

export function modelRepoDir(key: ModelKey, cacheDir: string): string {
  const spec = MODEL_SPECS[key] as ModelSpec
  return join(cacheDir, spec.dir ?? spec.repo)
}

export function modelPathsFor(key: ModelKey, cacheDir: string): LocalModelPaths {
  const spec = MODEL_SPECS[key] as ModelSpec
  const dir = modelRepoDir(key, cacheDir)
  if (key === 'zh' || key === 'en') {
    return {
      repoDir: dir,
      encoder: join(dir, spec.encoder!),
      decoder: join(dir, spec.decoder!),
      joiner: join(dir, spec.joiner!),
      tokens: join(dir, spec.tokens!),
      finalizePadSec: spec.finalizePadSec ?? 0.5,
    }
  }
  if (key === 'vad') return { repoDir: dir, vadModel: join(dir, spec.file!), finalizePadSec: 0.5 }
  return {
    repoDir: dir,
    model: join(dir, spec.model!),
    tokens: spec.tokens ? join(dir, spec.tokens) : undefined,
    modelTokens: spec.tokens ? join(dir, spec.tokens) : undefined,
    finalizePadSec: 0.5,
  }
}

export function vitsPaths(cacheDir: string, overrideDir?: string): Record<string, string> {
  const dir = overrideDir?.trim() || modelRepoDir('vits', cacheDir)
  return {
    model: join(dir, 'model.onnx'),
    lexicon: join(dir, 'lexicon.txt'),
    tokens: join(dir, 'tokens.txt'),
    date: join(dir, 'date.fst'),
    phone: join(dir, 'phone.fst'),
    number: join(dir, 'number.fst'),
  }
}

export function kokoroPaths(cacheDir: string, precision: 'int8' | 'fp32', overrideDir?: string): Record<string, string> {
  const key = precision === 'fp32' ? 'kokoro-fp32' : 'kokoro-int8'
  const dir = overrideDir?.trim() || modelRepoDir(key, cacheDir)
  return {
    model: join(dir, precision === 'fp32' ? 'model.onnx' : 'model.int8.onnx'),
    voices: join(dir, 'voices.bin'),
    tokens: join(dir, 'tokens.txt'),
    lexicon: `${join(dir, 'lexicon-us-en.txt')},${join(dir, 'lexicon-zh.txt')}`,
    date: join(dir, 'date-zh.fst'),
    phone: join(dir, 'phone-zh.fst'),
    number: join(dir, 'number-zh.fst'),
  }
}

export function whisperModelPath(cacheDir: string, model: string, overridePath?: string): string {
  if (overridePath?.trim()) return overridePath.trim()
  return modelPathsFor(`whisper-${model}` as ModelKey, cacheDir).model!
}

export function redirectHostAllowed(finalUrl: string, allowCustomHost = false): boolean {
  try {
    const u = new URL(finalUrl)
    if (u.protocol !== 'https:') return false
    if (allowCustomHost) return true
    const h = u.hostname.toLowerCase()
    return (
      h === 'huggingface.co' || h.endsWith('.huggingface.co') ||
      h === 'hf.co' || h.endsWith('.hf.co') ||
      h === 'hf-mirror.com' || h.endsWith('.hf-mirror.com')
    )
  } catch {
    return false
  }
}

export function validateModelHost(raw: string | undefined, allowCustomHost: boolean): string | null {
  const value = (raw ?? '').trim()
  if (!value) return null
  try {
    const u = new URL(value)
    if (u.protocol !== 'https:' || u.username || u.password) return null
    if (!allowCustomHost) {
      const h = u.hostname.toLowerCase()
      if (!(h === 'huggingface.co' || h.endsWith('.huggingface.co') || h === 'hf.co' || h.endsWith('.hf.co') || h === 'hf-mirror.com')) return null
    }
    return u.origin
  } catch {
    return null
  }
}

export async function sha256OfFile(path: string): Promise<string> {
  const st = await stat(path)
  const cacheKey = `${path}:${st.size}:${st.mtimeMs}`
  const cached = verifiedCache.get(cacheKey)
  if (cached) return cached
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('error', reject)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => {
      const hex = hash.digest('hex')
      verifiedCache.set(cacheKey, hex)
      resolve(hex)
    })
  })
}

async function isFileValid(localPath: string, spec: ModelFileSpec): Promise<boolean> {
  try {
    return (await sha256OfFile(localPath)) === spec.sha256
  } catch {
    return false
  }
}

async function streamToFile(response: Response, partPath: string, appended: number, total: number, onChunk: (bytes: number) => void): Promise<void> {
  const sink = createWriteStream(partPath, appended > 0 ? { flags: 'a' } : {})
  const reader = response.body!.getReader()
  let received = appended
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (!sink.write(value)) await new Promise<void>(r => sink.once('drain', () => r()))
      onChunk(received)
    }
    await new Promise<void>((resolve, reject) => {
      sink.once('error', reject)
      sink.end(resolve)
    })
  } catch (err) {
    sink.destroy()
    throw err
  } finally {
    reader.releaseLock()
  }
  void total
}

async function downloadOneFile(
  key: ModelKey,
  dir: string,
  spec: ModelFileSpec,
  hosts: readonly string[],
  opts: EnsureModelOptions,
): Promise<void> {
  const localPath = join(dir, spec.file)
  if (await isFileValid(localPath, spec)) return
  const partPath = `${localPath}.part`
  const encodedFile = spec.file.split('/').map(encodeURIComponent).join('/')
  let lastError: unknown = null
  for (const host of hosts) {
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (opts.signal?.aborted) throw new AppError('asr_download_aborted', 'Model download aborted')
      const model = MODEL_SPECS[key] as ModelSpec
      const revision = spec.revision || model.revision || 'main'
      const url = `${host}/${model.repo}/resolve/${revision}/${encodedFile}`
      try {
        const partSt = await stat(partPath).catch(() => null)
        const resumeFrom = partSt?.isFile() ? partSt.size : 0
        const headers: Record<string, string> = { 'user-agent': 'asr-harness/0.1' }
        if (resumeFrom > 0) headers.range = `bytes=${resumeFrom}-`
        const ac = new AbortController()
        const headersTimer = setTimeout(() => ac.abort(new Error('headers timeout')), 30_000)
        let idleTimer: ReturnType<typeof setTimeout> | null = null
        const kickIdle = (): void => {
          if (idleTimer) clearTimeout(idleTimer)
          idleTimer = setTimeout(() => ac.abort(new Error('download idle timeout')), 120_000)
        }
        const onParentAbort = (): void => ac.abort(opts.signal?.reason)
        opts.signal?.addEventListener('abort', onParentAbort, { once: true })
        try {
          const res = await fetch(url, { headers, redirect: 'follow', signal: ac.signal })
          clearTimeout(headersTimer)
          kickIdle()
          if (!redirectHostAllowed(res.url, Boolean(opts.allowCustomHost))) {
            await res.body?.cancel().catch(() => undefined)
            throw new Error(`redirected to disallowed host: ${new URL(res.url).hostname}`)
          }
          if (res.status === 416) {
            await res.body?.cancel().catch(() => undefined)
            if (await isFileValid(partPath, spec)) {
              await rename(partPath, localPath)
              return
            }
            await unlink(partPath).catch(() => undefined)
            continue
          }
          if (res.status !== 200 && res.status !== 206) {
            await res.body?.cancel().catch(() => undefined)
            throw new Error(`HTTP ${res.status}`)
          }
          const appended = res.status === 206 && resumeFrom > 0 ? resumeFrom : 0
          if (appended === 0) await mkdir(dir, { recursive: true })
          const totalHeader = Number(res.headers.get('content-length') ?? 0)
          const total = totalHeader > 0 ? totalHeader + appended : 0
          await streamToFile(res, partPath, appended, total, received => {
            if (total > 0) {
              opts.onProgress?.({
                key,
                file: spec.file,
                receivedBytes: received,
                totalBytes: total,
                percent: Math.min(100, Math.floor((received / total) * 100)),
              })
            }
          })
          if (ac.signal.aborted) throw ac.signal.reason ?? new Error('aborted')
          const actual = await sha256OfFile(partPath)
          if (actual !== spec.sha256) {
            await unlink(partPath).catch(() => undefined)
            throw new Error('SHA256 mismatch')
          }
          await rename(partPath, localPath)
          return
        } finally {
          clearTimeout(headersTimer)
          if (idleTimer) clearTimeout(idleTimer)
          opts.signal?.removeEventListener('abort', onParentAbort)
        }
      } catch (err) {
        lastError = err
        if (opts.signal?.aborted) throw new AppError('asr_download_aborted', 'Model download aborted')
        if (attempt < 4) await new Promise(r => setTimeout(r, attempt * 1500))
      }
    }
  }
  throw new AppError('asr_model_download_failed', `Failed to download ${key} model file ${spec.file}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

export async function ensureModel(key: ModelKey, opts: EnsureModelOptions): Promise<LocalModelPaths> {
  const existing = inflight.get(key)
  if (existing) return existing
  const task = (async () => {
    const spec = MODEL_SPECS[key] as ModelSpec
    const dir = modelRepoDir(key, opts.cacheDir)
    await mkdir(opts.cacheDir, { recursive: true })
    const preferred = validateModelHost(opts.preferredHost, Boolean(opts.allowCustomHost))
    const hosts = [...new Set([preferred, HOST_PRIMARY, HOST_FALLBACK].filter((h): h is string => Boolean(h)))]
    for (const fileSpec of spec.files) await downloadOneFile(key, dir, fileSpec, hosts, opts)
    return modelPathsFor(key, opts.cacheDir)
  })()
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}

export function ffmpegPath(): string {
  const fromEnv = process.env.FFMPEG_PATH?.trim()
  if (fromEnv) return fromEnv
  try {
    const req = createRequire(import.meta.url)
    const bin = req('ffmpeg-static') as unknown
    if (typeof bin === 'string' && bin) return bin
  } catch {
    return 'ffmpeg'
  }
  return 'ffmpeg'
}
