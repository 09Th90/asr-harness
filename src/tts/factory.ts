import type { AppConfig } from '../config.js'
import type { TtsEngine } from './types.js'
import { EdgeTtsEngine } from './edge.js'
import { OpenAiTtsEngine } from './openai.js'

export interface DynamicTtsHandle {
  engine: TtsEngine
  refresh: () => void
  close: () => Promise<void>
}

/** Default engine construction from TTS config (edge / openai-compatible). */
export function defaultTtsEngineFactory(cfg: AppConfig['tts']): TtsEngine {
  if (cfg.engine === 'openai') {
    return new OpenAiTtsEngine({
      baseUrl: cfg.openaiBaseUrl,
      model: cfg.openaiModel,
      voice: cfg.openaiVoice,
      apiKey: cfg.openaiApiKey,
      rate: cfg.rate,
    })
  }
  return new EdgeTtsEngine({ voice: cfg.voice, rate: cfg.rate })
}

/** Holds the active TTS engine and swaps it atomically only when relevant settings change. */
export function createDynamicTts(
  getConfig: () => AppConfig['tts'],
  buildEngine: (cfg: AppConfig['tts']) => TtsEngine = defaultTtsEngineFactory,
): DynamicTtsHandle {
  let signature = ''
  let inner: TtsEngine
  const computeSignature = (cfg: AppConfig['tts']): string =>
    JSON.stringify([cfg.engine, cfg.voice, cfg.rate, cfg.openaiBaseUrl, cfg.openaiModel, cfg.openaiVoice, cfg.openaiApiKey ? 'key' : 'nokey'])

  const initial = getConfig()
  signature = computeSignature(initial)
  inner = buildEngine(initial)

  const handle: DynamicTtsHandle = {
    get engine(): TtsEngine {
      return inner
    },
    refresh: (): void => {
      const next = getConfig()
      const sig = computeSignature(next)
      if (sig === signature) return
      const old = inner
      inner = buildEngine(next)
      signature = sig
      try { void old.close() } catch { /* ignore */ }
    },
    close: async (): Promise<void> => {
      await inner.close()
    },
  } as DynamicTtsHandle
  return handle
}
