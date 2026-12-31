import { AppError } from '../errors.js'
import { readBoundedBuffer } from '../transport-http.js'
import type { ChatMessage, LlmUsage, ToolCall, ToolCallDelta } from './types.js'

/** Accumulates streamed tool_calls deltas by index (handles split function names & arguments). */
export class ToolCallAccumulator {
  private slots = new Map<number, { id: string; name: string; args: string }>()
  private fallbackCounter = 0

  addDeltas(deltas: readonly ToolCallDelta[] | undefined | null): void {
    if (!deltas || !Array.isArray(deltas)) return
    let positionInArray = 0
    for (const d of deltas) {
      if (!d || typeof d !== 'object') continue
      let idx: number
      if (typeof d.index === 'number' && Number.isInteger(d.index) && d.index >= 0) {
        idx = d.index
      } else {
        // Provider omitted index: reuse active slot for fragments without a fresh id, else new slot.
        const slot0 = this.slots.get(positionInArray)
        if (d.id && (!slot0 || (slot0.id && slot0.id !== d.id))) {
          idx = this.fallbackCounter
          this.fallbackCounter += 1
        } else {
          idx = Math.max(slot0 ? positionInArray : this.fallbackCounter, 0)
          if (idx === this.fallbackCounter) this.fallbackCounter += 1
        }
      }
      if (idx >= this.fallbackCounter) this.fallbackCounter = idx + 1
      positionInArray += 1

      const slot = this.slots.get(idx) ?? { id: '', name: '', args: '' }
      if (typeof d.id === 'string' && d.id && !slot.id) slot.id = d.id
      const fn = d.function
      if (fn && typeof fn === 'object') {
        if (typeof fn.name === 'string' && fn.name) slot.name += fn.name
        if (typeof fn.arguments === 'string') slot.args += fn.arguments
      }
      this.slots.set(idx, slot)
    }
  }

  list(): ToolCall[] {
    const sorted = [...this.slots.entries()].sort((a, b) => a[0] - b[0])
    const out: ToolCall[] = []
    let n = 0
    for (const [, s] of sorted) {
      if (!s.name && !s.args) continue
      out.push({
        id: s.id || `call_${Date.now().toString(36)}_${n}`,
        type: 'function',
        function: { name: s.name, arguments: s.args.trim() === '' ? '{}' : s.args },
      })
      n += 1
    }
    return out
  }
}

export function parseToolArguments(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = (raw || '').trim()
  if (!trimmed) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch (err) {
    return { ok: false, error: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}` }
  }
}

export interface OpenAiToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface StreamChatOptions {
  baseUrl: string
  model: string
  apiKey: string
  messages: ChatMessage[]
  tools?: OpenAiToolSpec[]
  temperature?: number
  maxTokens?: number
  signal: AbortSignal
  timeoutMs?: number
  onContentDelta?: (delta: string) => void
  fetchImpl?: typeof fetch
}

export interface StreamChatResult {
  content: string
  toolCalls: ToolCall[]
  usage?: LlmUsage
  finishReason?: string
}

/** Parse an SSE event block into data payload strings (joining multi-line data fields). */
export function parseSseBlock(block: string): string[] {
  const lines = block.split(/\r?\n/)
  const dataLines: string[] = []
  for (const line of lines) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }
  return dataLines.length > 0 ? [dataLines.join('\n')] : []
}

export function feedSseBuffer(
  state: { buffer: string },
  chunkText: string,
  flush: boolean,
  onPayload: (jsonText: string) => void,
): void {
  state.buffer += chunkText
  // Events separated by blank line (LF or CRLF).
  while (true) {
    const m = /\r?\n\r?\n/.exec(state.buffer)
    if (!m) break
    const block = state.buffer.slice(0, m.index)
    state.buffer = state.buffer.slice(m.index + m[0].length)
    for (const payload of parseSseBlock(block)) onPayload(payload)
  }
  if (flush) {
    const tail = state.buffer.trim()
    state.buffer = ''
    if (tail) for (const payload of parseSseBlock(tail)) onPayload(payload)
  }
}

export async function streamChatCompletion(opts: StreamChatOptions): Promise<StreamChatResult> {
  const base = opts.baseUrl.trim().replace(/\/+$/, '')
  if (!base || !/^https?:\/\//i.test(base)) throw new AppError('llm_base_invalid', 'LLM baseUrl must be HTTP or HTTPS')
  const url = `${base}/chat/completions`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('LLM request timed out')), opts.timeoutMs ?? 180_000)
  const onParentAbort = (): void => ac.abort(opts.signal.reason ?? new Error('aborted'))
  if (opts.signal.aborted) onParentAbort()
  else opts.signal.addEventListener('abort', onParentAbort, { once: true })

  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages.map(m => {
      const clean: Record<string, unknown> = { role: m.role, content: m.content }
      if (m.tool_calls && m.tool_calls.length > 0) clean.tool_calls = m.tool_calls
      if (m.tool_call_id !== undefined) clean.tool_call_id = m.tool_call_id
      if (m.name !== undefined) clean.name = m.name
      return clean
    }),
    stream: true,
  }
  if (opts.temperature !== undefined) body.temperature = opts.temperature
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens
  if (opts.tools && opts.tools.length > 0) body.tools = opts.tools

  const doFetch = opts.fetchImpl ?? fetch
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`

  try {
    const res = await doFetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal })
    if (!res.ok) {
      const text = Buffer.from(await res.arrayBuffer()).toString('utf8').slice(0, 4000)
      let msg = `HTTP ${res.status}`
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
        const detail = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message
        if (detail) msg = `${msg}: ${detail}`
      } catch {
        if (text.trim()) msg = `${msg}: ${text.trim().slice(0, 300)}`
      }
      throw new AppError('llm_http_failed', msg)
    }
    if (!res.body) throw new AppError('llm_no_stream', 'LLM response has no body stream')

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    const state = { buffer: '' }
    const accumulator = new ToolCallAccumulator()
    let content = ''
    let usage: LlmUsage | undefined
    let finishReason: string | undefined

    const handlePayload = (payload: string): void => {
      const t = payload.trim()
      if (!t || t === '[DONE]') return
      let obj: Record<string, unknown>
      try { obj = JSON.parse(t) as Record<string, unknown> } catch { return }
      if (obj.usage && typeof obj.usage === 'object') usage = obj.usage as LlmUsage
      const choices = obj.choices
      if (!Array.isArray(choices) || choices.length === 0) return
      const first = choices[0] as { delta?: { content?: unknown; tool_calls?: ToolCallDelta[] }; message?: { content?: unknown; tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: unknown }
      if (typeof first.finish_reason === 'string' && first.finish_reason) finishReason = first.finish_reason
      const delta = first.delta
      if (delta) {
        if (typeof delta.content === 'string' && delta.content.length > 0) {
          content += delta.content
          opts.onContentDelta?.(delta.content)
        }
        if (delta.tool_calls) accumulator.addDeltas(delta.tool_calls)
      } else if (first.message) {
        // Some proxies send non-delta message objects inside stream chunks.
        if (typeof first.message.content === 'string') content += first.message.content
        if (Array.isArray(first.message.tool_calls)) {
          first.message.tool_calls.forEach((tc, i) => {
            accumulator.addDeltas([{ index: i, id: tc.id, function: { name: tc.function?.name, arguments: tc.function?.arguments } }])
          })
        }
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          feedSseBuffer(state, decoder.decode(), true, handlePayload)
          break
        }
        feedSseBuffer(state, decoder.decode(value, { stream: true }), false, handlePayload)
      }
    } finally {
      reader.releaseLock()
    }

    return { content, toolCalls: accumulator.list(), usage, finishReason }
  } catch (err) {
    if (opts.signal.aborted) throw new AppError('llm_aborted', 'LLM request aborted')
    if (err instanceof AppError) throw err
    throw new AppError('llm_request_failed', err instanceof Error ? err.message : String(err))
  } finally {
    clearTimeout(timer)
    opts.signal.removeEventListener('abort', onParentAbort)
  }
}
