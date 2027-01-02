import { pcm16FromFloat32 } from './audio.js'
import { AppError } from '../config.js'

interface WhisperJob {
  promise: Promise<{ result?: string }>
  stop?: () => Promise<void>
}

interface WhisperContext {
  transcribeData: (data: ArrayBuffer, options?: Record<string, unknown>) => WhisperJob
  release: () => Promise<void>
}

interface WhisperModule {
  initWhisper: (options: Record<string, unknown>, variant?: 'default' | 'vulkan' | 'cuda') => Promise<WhisperContext>
}

export interface WhisperOptions {
  modelPath: string
  acceleration: 'default' | 'vulkan' | 'cuda'
  language: string
  prompt?: string
  signal?: AbortSignal
}

export class WhisperAsr {
  private loadedKey: string | null = null
  private context: WhisperContext | null = null
  private loading: Promise<WhisperContext> | null = null

  async transcribe(pcm: Float32Array, options: WhisperOptions): Promise<string> {
    if (pcm.length === 0) return ''
    options.signal?.throwIfAborted()
    const context = await this.ensure(options)
    const pcm16 = pcm16FromFloat32(pcm)
    const lang = options.language && options.language !== 'auto' ? options.language : undefined
    const job = context.transcribeData(pcm16.buffer as ArrayBuffer, {
      language: lang,
      ...(options.prompt?.trim() ? { prompt: options.prompt.trim() } : {}),
      temperature: 0,
      maxThreads: Math.max(1, Math.min(8, Number(process.env.NUMBER_OF_PROCESSORS) || 4)),
      translate: false,
      noContext: true,
      singleSegment: false,
    })
    const onAbort = (): void => { void job.stop?.().catch(() => undefined) }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await job.promise
      return (result.result ?? '').replace(/\[BLANK_AUDIO\]/gi, '').trim()
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  private async ensure(options: WhisperOptions): Promise<WhisperContext> {
    const key = `${options.modelPath}|${options.acceleration}`
    if (this.context && this.loadedKey === key) return this.context
    if (this.loading && this.loadedKey === key) return this.loading
    await this.release()
    const task = this.load(options, key)
    this.loading = task
    try {
      return await task
    } finally {
      if (this.loading === task) this.loading = null
    }
  }

  private async load(options: WhisperOptions, key: string): Promise<WhisperContext> {
    let mod: WhisperModule
    try {
      mod = await import('@fugood/whisper.node') as unknown as WhisperModule
    } catch (err) {
      throw new AppError('asr_whisper_unavailable', `Whisper native module failed to load: ${err instanceof Error ? err.message : String(err)}`)
    }
    const variant = options.acceleration === 'default' ? 'default' : options.acceleration
    const context = await mod.initWhisper({
      filePath: options.modelPath,
      useGpu: options.acceleration !== 'default',
      useFlashAttn: true,
    }, variant)
    this.context = context
    this.loadedKey = key
    return context
  }

  async release(): Promise<void> {
    const ctx = this.context
    this.context = null
    this.loadedKey = null
    if (ctx) await ctx.release().catch(() => undefined)
  }
}
