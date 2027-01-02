export interface AudioChunkOptions {
  sampleRate?: number
  maxChunkSec?: number
  minChunkSec?: number
  frameSec?: number
}

export function encodeWavPcm16(samples: Float32Array, sampleRate = 16_000): Buffer {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError('invalid sampleRate')
  const count = samples.length
  const dataBytes = count * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < count; i++) {
    let v = Number.isFinite(samples[i]) ? samples[i] : 0
    if (v > 1) v = 1
    if (v < -1) v = -1
    buf.writeInt16LE(v < 0 ? Math.round(v * 32768) : Math.round(v * 32767), 44 + i * 2)
  }
  return buf
}

export function pcm16FromFloat32(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    let v = Number.isFinite(samples[i]) ? samples[i] : 0
    if (v > 1) v = 1
    if (v < -1) v = -1
    out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767)
  }
  return out
}

export function concatFloat32(chunks: readonly Float32Array[]): Float32Array {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Float32Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

export function silenceWav(ms: number, sampleRate = 16_000): Buffer {
  const frames = Math.max(0, Math.round((ms / 1000) * sampleRate))
  return encodeWavPcm16(new Float32Array(frames), sampleRate)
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
