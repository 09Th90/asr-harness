/** Encode mono Float32 PCM samples into a standard 16-bit PCM WAV file. */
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
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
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
    const intVal = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767)
    buf.writeInt16LE(intVal, 44 + i * 2)
  }
  return buf
}

/** Concatenate Float32 chunks. */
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
