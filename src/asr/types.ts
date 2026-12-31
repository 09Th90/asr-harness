export type AsrBackendId = 'local' | 'openai' | 'dashscope' | 'mimo'

export interface AsrBatchInput {
  /** Mono 16kHz PCM16 WAV bytes for batch cloud ASR. */
  audio: Uint8Array
  mimeType: string
  language: string
  signal: AbortSignal
}

export interface AsrBatchProvider {
  readonly id: AsrBackendId
  transcribe(input: AsrBatchInput): Promise<string>
}

export interface LocalAsrSegmentCallbacks {
  onPartial?: (text: string, speechMs?: number) => void
  onFinal: (text: string, info: { durationMs: number; refinedBySenseVoice: boolean }) => void
  onError?: (code: string, message: string) => void
  onState?: (state: 'ready' | 'loading' | 'speaking' | 'idle') => void
}
