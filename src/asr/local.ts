import { fork, type ChildProcess } from 'node:child_process'
import { AppError } from '../config.js'
import type { AsrLanguage } from './sentences.js'

export interface LocalChildInitConfig {
  encoder: string
  decoder: string
  joiner: string
  tokens: string
  vadModel: string
  language: AsrLanguage
  streamingEnabled: boolean
  senseLanguage: AsrLanguage
  finalizePadSec: number
  silenceMs: number
  useSenseVoice: boolean
  senseITN: boolean
  senseModel?: string
  senseTokens?: string
  senseWorkerPath: string
}

export type LocalChildRequest =
  | { kind: 'init'; id: number; config: LocalChildInitConfig }
  | { kind: 'feed'; id: number; streamId: string; pcmBase64: string }
  | { kind: 'final'; id: number; streamId: string }
  | { kind: 'reset'; id: number; streamId: string }
  | { kind: 'shutdown'; id: number }

export type LocalChildOutbound =
  | { kind: 'reply'; id: number; ok: true; data?: unknown }
  | { kind: 'reply'; id: number; ok: false; errorCode: string; errorMessage: string }
  | { kind: 'partial'; streamId: string; text: string; speaking: boolean; silenceMs: number }

export interface LocalPartialEvent {
  text: string
  speaking: boolean
  silenceMs: number
}

export interface LocalFinalResult {
  text: string
  refinedBySenseVoice: boolean
  durationMs: number
}

export function isFatalWasmError(message: string): boolean {
  return (
    /memory access out of bounds|out of bounds|unreachable|null function|table index|Aborted|out of memory|RuntimeError/i.test(message) ||
    /^\d+$/.test(message.trim())
  )
}

export function cleanChildEnv(): NodeJS.ProcessEnv {
  const keep = [
    'PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'USERPROFILE',
    'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE', 'OS', 'COMSPEC', 'LANG', 'LC_ALL',
  ]
  const out: NodeJS.ProcessEnv = {}
  for (const key of keep) {
    if (process.env[key] !== undefined) out[key] = process.env[key]
  }
  return out
}

interface PendingCall {
  resolve: (data: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export interface LocalAsrClientOptions {
  childPath: string
  onPartial?: (streamId: string, partial: LocalPartialEvent) => void
  onCrash?: (message: string) => void
}

export class LocalAsrClient {
  private readonly childPath: string
  private readonly onPartial?: (streamId: string, partial: LocalPartialEvent) => void
  private readonly onCrash?: (message: string) => void
  private child: ChildProcess | null = null
  private nextId = 0
  private pending = new Map<number, PendingCall>()
  private initPromise: Promise<void> | null = null
  private currentConfig: LocalChildInitConfig | null = null
  private closed = false

  constructor(options: LocalAsrClientOptions) {
    this.childPath = options.childPath
    this.onPartial = options.onPartial
    this.onCrash = options.onCrash
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null
  }

  async ensureReady(config: LocalChildInitConfig): Promise<void> {
    if (this.closed) throw new AppError('asr_client_closed', 'Local ASR client is closed')
    if (this.isRunning && this.currentConfig && sameConfig(this.currentConfig, config)) return
    if (this.initPromise) {
      await this.initPromise.catch(() => undefined)
      if (this.currentConfig && sameConfig(this.currentConfig, config) && this.isRunning) return
    }
    const p = this.bootAndInit(config)
    this.initPromise = p
    try {
      await p
    } finally {
      if (this.initPromise === p) this.initPromise = null
    }
  }

  private async bootAndInit(config: LocalChildInitConfig): Promise<void> {
    if (this.child) await this.terminateChild(false)
    const child = fork(this.childPath, [], {
      execPath: process.execPath,
      env: cleanChildEnv(),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    this.child = child
    child.stderr?.on('data', (chunk) => {
      if (process.env.ASR_DEBUG_CHILD_STDERR) process.stderr.write(`[asr-child] ${String(chunk)}`)
    })
    child.on('message', (msg: LocalChildOutbound) => this.handleMessage(msg))
    child.on('exit', (code) => {
      if (this.child !== child) return
      this.child = null
      this.currentConfig = null
      const err = new AppError('asr_child_exited', `Local ASR child process exited (code=${code})`)
      this.rejectAll(err)
      if (!this.closed) this.onCrash?.(err.message)
    })
    child.on('error', (err) => {
      if (this.child !== child) return
      this.child = null
      this.rejectAll(new AppError('asr_child_error', `ASR child spawn error: ${err.message}`))
    })
    try {
      await this.rpc({ kind: 'init', id: 0, config }, 90_000)
      this.currentConfig = config
    } catch (err) {
      await this.terminateChild(false)
      throw err
    }
  }

  async feed(streamId: string, pcm: Float32Array): Promise<{ text: string; speaking: boolean; silenceMs: number }> {
    if (!this.child || !this.currentConfig) throw new AppError('asr_not_ready', 'Local ASR not ready')
    if (pcm.byteLength > 8 * 1024 * 1024) throw new AppError('asr_feed_too_large', 'PCM feed chunk exceeds 8 MiB')
    const pcmBase64 = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64')
    const data = await this.rpc({ kind: 'feed', id: 0, streamId, pcmBase64 }, 10_000)
    const d = data as { text: string; speaking: boolean; silenceMs: number }
    return { text: d.text ?? '', speaking: Boolean(d.speaking), silenceMs: Number(d.silenceMs ?? 0) }
  }

  async finalize(streamId: string): Promise<LocalFinalResult> {
    if (!this.child || !this.currentConfig) throw new AppError('asr_not_ready', 'Local ASR not ready')
    const data = await this.rpc({ kind: 'final', id: 0, streamId }, 60_000)
    return data as LocalFinalResult
  }

  async reset(streamId: string): Promise<void> {
    if (!this.child) return
    await this.rpc({ kind: 'reset', id: 0, streamId }, 5_000).catch(() => undefined)
  }

  private rpc(req: LocalChildRequest, timeoutMs: number): Promise<unknown> {
    const child = this.child
    if (!child || !child.connected) return Promise.reject(new AppError('asr_child_down', 'ASR child process is not connected'))
    const id = ++this.nextId
    const withId = { ...req, id } as LocalChildRequest
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new AppError('asr_child_timeout', `ASR child ${req.kind} timed out after ${timeoutMs}ms`))
        void this.terminateChild(true)
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      child.send(withId, (err) => {
        if (err) {
          const p = this.pending.get(id)
          if (p) {
            clearTimeout(p.timer)
            this.pending.delete(id)
            p.reject(err)
          }
        }
      })
    })
  }

  private handleMessage(msg: LocalChildOutbound): void {
    if (!msg || typeof msg !== 'object') return
    if (msg.kind === 'partial') {
      this.onPartial?.(msg.streamId, { text: msg.text ?? '', speaking: msg.speaking, silenceMs: msg.silenceMs })
      return
    }
    if (msg.kind === 'reply') {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.ok) {
        p.resolve(msg.data)
        return
      }
      const err = new AppError(msg.errorCode, msg.errorMessage)
      if (msg.errorCode === 'asr_child_fatal') {
        p.reject(err)
        this.restartAfterFatal(msg.errorMessage)
        return
      }
      p.reject(err)
    }
  }

  private restartAfterFatal(reason: string): void {
    const child = this.child
    if (!child) return
    this.child = null
    this.currentConfig = null
    const err = new AppError('asr_child_restarting', `Local ASR child hit a fatal WASM error: ${reason}`)
    this.rejectAll(err)
    try { child.kill() } catch { /* ignore */ }
    if (!this.closed) this.onCrash?.(err.message)
  }

  private rejectAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  private async terminateChild(killFirst: boolean): Promise<void> {
    const child = this.child
    this.child = null
    if (!child) return
    this.rejectAll(new Error('ASR child terminated'))
    if (child.exitCode !== null || child.signalCode) return
    try {
      if (killFirst || !child.connected) {
        child.kill()
        return
      }
      await new Promise<void>(resolve => {
        const t = setTimeout(() => {
          if (child.exitCode === null) child.kill()
          resolve()
        }, 1500)
        child.once('exit', () => {
          clearTimeout(t)
          resolve()
        })
        child.send({ kind: 'shutdown', id: -1 } as LocalChildRequest, () => undefined)
      })
      if (child.exitCode === null) child.kill()
    } catch {
      try { child.kill() } catch { /* ignore */ }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.terminateChild(false)
  }
}

function sameConfig(a: LocalChildInitConfig, b: LocalChildInitConfig): boolean {
  return (
    a.encoder === b.encoder &&
    a.decoder === b.decoder &&
    a.joiner === b.joiner &&
    a.tokens === b.tokens &&
    a.vadModel === b.vadModel &&
    a.language === b.language &&
    a.streamingEnabled === b.streamingEnabled &&
    a.senseLanguage === b.senseLanguage &&
    a.silenceMs === b.silenceMs &&
    a.useSenseVoice === b.useSenseVoice &&
    a.senseITN === b.senseITN &&
    a.senseModel === b.senseModel &&
    a.senseTokens === b.senseTokens
  )
}
