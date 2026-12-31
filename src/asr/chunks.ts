/**
 * Slice long 16 kHz mono PCM into pause-aligned chunks before offline SenseVoice decoding.
 *
 * Offline accuracy degrades and punctuation is often lost when a 30–55 s utterance is decoded
 * in a single pass. We search for the quietest 20 ms frame inside a [minChunkSec, maxChunkSec]
 * window so cuts land in natural pauses (never mid-word when there is a pause to exploit).
 */

export interface AudioChunkOptions {
  sampleRate?: number
  maxChunkSec?: number
  minChunkSec?: number
  frameSec?: number
}

export function splitPcmAtPauses(pcm: Float32Array, options: AudioChunkOptions = {}): Float32Array[] {
  const sampleRate = options.sampleRate ?? 16_000
  const maxChunkSec = options.maxChunkSec ?? 8
  const minChunkSec = options.minChunkSec ?? 3
  const frameSec = options.frameSec ?? 0.02
  const maxSamples = Math.round(maxChunkSec * sampleRate)
  const minSamples = Math.round(minChunkSec * sampleRate)
  const frame = Math.max(1, Math.round(frameSec * sampleRate))
  if (pcm.length === 0) return []
  if (pcm.length <= maxSamples) return [pcm]

  const out: Float32Array[] = []
  let start = 0
  while (pcm.length - start > maxSamples) {
    const windowStart = start + minSamples
    const windowEnd = start + maxSamples
    let bestPos = -1
    let bestEnergy = Infinity
    for (let pos = windowStart; pos + frame <= windowEnd; pos += frame) {
      let energy = 0
      for (let i = pos; i < pos + frame; i++) {
        const v = pcm[i]
        energy += v * v
      }
      if (energy < bestEnergy) {
        bestEnergy = energy
        bestPos = pos + (frame >> 1)
      }
    }
    const cut = bestPos > start ? bestPos : start + maxSamples
    out.push(pcm.subarray(start, cut))
    start = cut
  }
  if (start < pcm.length) out.push(pcm.subarray(start))
  const tiny = Math.round(sampleRate * 0.15)
  return out.filter(c => c.length >= tiny)
}
