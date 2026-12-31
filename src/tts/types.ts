/** Unified TTS engine interface (design adapted from dsh-voice-mode's TtsEngine). */
export interface TtsSynthesizeOptions {
  voice?: string
  rate?: number
}

export interface TtsSynthesizedAudio {
  buf: Buffer
  mime: string
}

export interface TtsEngine {
  readonly mime: string
  synthesize(text: string, options?: TtsSynthesizeOptions): Promise<Buffer>
  synthesizeWithMime?(text: string, options?: TtsSynthesizeOptions): Promise<TtsSynthesizedAudio>
  /** Interrupt in-flight synthesis immediately; next call starts clean. */
  interrupt?(): void
  close(): Promise<void>
}

export interface TtsQueueEvents {
  /** Called for each synthesized sentence belonging to the current epoch. */
  onAudio: (frame: { turnId: string; seq: number; text: string; buf: Buffer; mime: string }) => void
  onError?: (info: { turnId: string; text: string; message: string }) => void
  /** Called when the queue is idle after at least one turn was marked ended. */
  onIdle?: (turnId: string) => void
}
