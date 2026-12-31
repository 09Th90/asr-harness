/** Bounded HTTP response reader shared by TTS and ASR adapters. */
export async function readBoundedBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  const lengthHeader = response.headers.get('content-length')
  if (lengthHeader) {
    const n = Number(lengthHeader)
    if (Number.isFinite(n) && n > maxBytes) throw new Error(`HTTP response exceeds ${maxBytes} bytes`)
  }
  if (!response.body) return Buffer.from(await response.arrayBuffer())
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          try { await reader.cancel() } catch { /* ignore */ }
          throw new Error(`HTTP response exceeds ${maxBytes} bytes`)
        }
        chunks.push(Buffer.from(value))
      }
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}
