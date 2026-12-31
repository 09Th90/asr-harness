import { describe, it, expect } from 'vitest'
import { ToolCallAccumulator, parseToolArguments, streamChatCompletion } from '../src/agent/llm-client.js'

describe('ToolCallAccumulator', () => {
  it('assembles parallel tool calls across interleaved and split chunks in index order', () => {
    const acc = new ToolCallAccumulator()
    // index 1 arrives before index 0; names and args split across chunks.
    acc.addDeltas([
      { index: 1, id: 'call_b', type: 'function', function: { name: 'read_', arguments: '{"pa' } },
    ])
    acc.addDeltas([
      { index: 0, id: 'call_a', type: 'function', function: { name: 'get_time', arguments: '' } },
      { index: 1, function: { name: 'file', arguments: 'th":"a' } },
    ])
    acc.addDeltas([
      { index: 1, function: { arguments: '.txt"}' } },
      { index: 0, function: { arguments: '{}' } },
    ])
    const list = acc.list()
    expect(list.map(c => c.id)).toEqual(['call_a', 'call_b'])
    expect(list[0].function.name).toBe('get_time')
    expect(list[1].function.name).toBe('read_file')
    expect(JSON.parse(list[1].function.arguments)).toEqual({ path: 'a.txt' })
    expect(JSON.parse(list[0].function.arguments)).toEqual({})
  })

  it('handles providers omitting index and empty argument strings', () => {
    const acc = new ToolCallAccumulator()
    acc.addDeltas([
      { id: 'c1', function: { name: 'get_time', arguments: '' } },
      { id: 'c2', function: { name: 'list_dir', arguments: '{"path":"."}' } },
    ])
    const list = acc.list()
    expect(list.length).toBe(2)
    expect(list[0].function.arguments).toBe('{}')
    expect(list[1].function.arguments).toBe('{"path":"."}')
  })

  it('parseToolArguments tolerates truncated/invalid JSON without throwing', () => {
    expect(parseToolArguments('')).toEqual({ ok: true, value: {} })
    expect(parseToolArguments('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
    const bad = parseToolArguments('{"path":"D:\\\\cut"')
    expect(bad.ok).toBe(false)
  })
})

function sseResponse(chunks: string[], splitByteOffsets?: number[]): Response {
  const enc = new TextEncoder()
  const full = enc.encode(chunks.join(''))
  const offsets = splitByteOffsets ?? [0, full.byteLength]
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 1; i < offsets.length; i++) {
        controller.enqueue(full.slice(offsets[i - 1], offsets[i]))
      }
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

describe('streamChatCompletion SSE parsing', () => {
  it('reassembles SSE lines and multi-byte UTF-8 characters split mid-byte', async () => {
    const raw = [
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"，世界！"}}]}\n',
      '\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ]
    const fullStr = raw.join('')
    const bytes = new TextEncoder().encode(fullStr)
    // Pick offsets inside multi-byte characters and inside JSON lines.
    const split = [0, 11, 25, 46, 73, 91, bytes.byteLength]
    const fetchMock = async () => sseResponse([fullStr], split)
    const deltas: string[] = []
    const res = await streamChatCompletion({
      baseUrl: 'https://api.example.com/v1/',
      model: 'm',
      apiKey: 'k',
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
      fetchImpl: fetchMock as unknown as typeof fetch,
      onContentDelta: d => deltas.push(d),
    })
    expect(res.content).toBe('你好，世界！')
    expect(res.finishReason).toBe('stop')
    expect(deltas.join('')).toBe('你好，世界！')
  })

  it('throws descriptive AppError on non-2xx HTTP responses', async () => {
    const fetchMock = async () => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 401 })
    await expect(streamChatCompletion({
      baseUrl: 'https://api.example.com/v1',
      model: 'm',
      apiKey: 'bad',
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/invalid api key/)
  })

  it('rejects non-http baseUrl before calling network', async () => {
    let called = false
    const fetchMock = async () => { called = true; return new Response('') }
    await expect(streamChatCompletion({
      baseUrl: 'file:///etc/passwd',
      model: 'm',
      apiKey: 'k',
      messages: [],
      signal: new AbortController().signal,
      fetchImpl: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow()
    expect(called).toBe(false)
  })
})
