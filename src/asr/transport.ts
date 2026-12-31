export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read an HTTP response body up to maxBytes. Adapted from dsh-ears transport.ts (MIT). */
export async function readBoundedText(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const contentLength = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try { await response.body?.cancel() } catch { /* ignore */ }
    throw new Error('HTTP response is too large')
  }
  if (response.body === null) {
    const body = await response.text()
    signal?.throwIfAborted()
    if (Buffer.byteLength(body) > maxBytes) throw new Error('HTTP response is too large')
    return body
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      signal?.throwIfAborted()
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch { /* ignore */ }
        throw new Error('HTTP response is too large')
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

/** Create a child AbortController linked to parent signal and a timeout. */
export function linkedAbort(parent: AbortSignal, timeoutMs: number, timeoutMessage = 'Request timed out'): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error(timeoutMessage)), timeoutMs)
  const onAbort = (): void => ac.abort(parent.reason ?? new Error('aborted'))
  if (parent.aborted) onAbort()
  else parent.addEventListener('abort', onAbort, { once: true })
  return {
    signal: ac.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent.removeEventListener('abort', onAbort)
    },
  }
}
