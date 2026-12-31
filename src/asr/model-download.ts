import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { MODEL_SPECS, type ModelFileSpec, type ModelKey } from './model-data.js'
import { AppError } from '../errors.js'

export { MODEL_SPECS } from './model-data.js'
export type { ModelKey } from './model-data.js'

export const HOST_PRIMARY = 'https://huggingface.co'
export const HOST_FALLBACK = 'https://hf-mirror.com'

export interface LocalModelPaths {  repoDir: string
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

/** Verified-file cache keyed by size+mtime so 150MB weights are not re-hashed on every segment. */
const verifiedCache = new Map<string, string>()
const inflight = new Map<ModelKey, Promise<LocalModelPaths>>()

export function modelRepoDir(key: ModelKey, cacheDir: string): string {
  return join(cacheDir, MODEL_SPECS[key].repo)
}

interface ModelSpecShape {
  repo: string
  revision?: string
  encoder?: string
  decoder?: string
  joiner?: string
  tokens?: string
  file?: string
  model?: string
  finalizePadSec?: number
  files: ModelFileSpec[]
}

export function modelPathsFor(key: ModelKey, cacheDir: string): LocalModelPaths {
  const spec = MODEL_SPECS[key] as unknown as ModelSpecShape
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
  if (key === 'vad') {
    return { repoDir: dir, vadModel: join(dir, spec.file!), finalizePadSec: 0.5 }
  }
  return { repoDir: dir, model: join(dir, spec.model!), modelTokens: join(dir, spec.tokens!), finalizePadSec: 0.5 }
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
    const modelRevision = (MODEL_SPECS[key] as unknown as { revision?: string }).revision || 'main'
    const url = `${host}/${MODEL_SPECS[key].repo}/resolve/${modelRevision}/${encodedFile}`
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
        const sink = createWriteStream(partPath, appended > 0 ? { flags: 'a' } : {})
        const reader = res.body!.getReader()
        let received = appended
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            kickIdle()
            received += value.byteLength
            if (!sink.write(value)) {
              await new Promise<void>(r => sink.once('drain', () => r()))
            }
            if (total > 0) {
              opts.onProgress?.({
                key,
                file: spec.file,
                receivedBytes: received,
                totalBytes: total,
                percent: Math.min(100, Math.floor((received / total) * 100)),
              })
            }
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
      if (attempt < 4) {
        await new Promise(r => setTimeout(r, attempt * 1500))
        continue
      }
    }
    }
  }
  throw new AppError('asr_model_download_failed', `Failed to download ${key} model file ${spec.file}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

export async function ensureModel(key: ModelKey, opts: EnsureModelOptions): Promise<LocalModelPaths> {
  const existing = inflight.get(key)
  if (existing) return existing
  const task = (async () => {
    const spec = MODEL_SPECS[key]
    const dir = repoDirFor(key, opts.cacheDir)
    const repoDir = dir
    await mkdir(opts.cacheDir, { recursive: true })
    const preferred = validateModelHost(opts.preferredHost, Boolean(opts.allowCustomHost))
    const hosts = [...new Set([preferred, HOST_PRIMARY, HOST_FALLBACK].filter((h): h is string => Boolean(h)))]
    for (const fileSpec of spec.files) {
      await downloadOneFile(key, dir, fileSpec, hosts, opts)
    }
    void repoDir
    return modelPathsFor(key, opts.cacheDir)
  })()
  inflight.set(key, task)
  try {
    return await task
  } finally {
    inflight.delete(key)
  }
}

function repoDirFor(key: ModelKey, cacheDir: string): string {
  return modelRepoDir(key, cacheDir)
}