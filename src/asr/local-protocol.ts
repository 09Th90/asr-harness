import type { AsrLanguage } from './sentences.js'

export interface LocalChildInitConfig {
  encoder: string
  decoder: string
  joiner: string
  tokens: string
  vadModel: string
  language: AsrLanguage
  /** false for ja/ko: no local streaming zipformer exists, SenseVoice drives partials and finals. */
  streamingEnabled: boolean
  /** Explicit language passed to SenseVoice (zh/en/ja/ko) — far more accurate than 'auto' on short clips. */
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
