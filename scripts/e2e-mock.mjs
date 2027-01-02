#!/usr/bin/env node
/**
 * End-to-end smoke test using the real compiled server (dist/index.js):
 *   - starts an isolated mock OpenAI-compatible SSE LLM server on 127.0.0.1
 *   - spawns dist/index.js as a child process with isolated data/workspace directories
 *   - verifies token + Origin security, tool_calls streaming assembly, read-only tool execution,
 *     multi-step agent loop completion, and mid-turn interruption (Esc/stop_turn)
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}

async function startMockLlm() {
  let requestCount = 0
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404); res.end(); return
    }
    if (req.headers.authorization !== 'Bearer e2e-mock-key') {
      res.writeHead(401); res.end('unauthorized'); return
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requestCount++
    const hasToolResult = (body.messages || []).some(m => m.role === 'tool')
    const userMsgs = (body.messages || []).filter(m => m.role === 'user').map(m => String(m.content))
    const lastUser = userMsgs[userMsgs.length - 1] || ''

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    const base = { id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model }

    if (lastUser.includes('慢速长回复')) {
      try {
        for (let i = 0; i < 40; i++) {
          if (res.destroyed || res.writableEnded) return
          res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { content: `第${i}段文本。` }, finish_reason: null }] }))
          await sleep(50)
        }
        if (!res.destroyed && !res.writableEnded) res.end(sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
      } catch { /* client aborted */ }
      return
    }

    if (!hasToolResult) {
      // Emit tool_calls split across awkward SSE boundaries to exercise incremental assembly.
      const args = '{}'
      res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_', type: 'function', function: { name: 'get_time', arguments: '' } }] }, finish_reason: null }] }))
      await sleep(15)
      res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'e2e_1', function: { name: '', arguments: args.slice(0, 1) } }] }, finish_reason: null }] }))
      res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'e2e_1', function: { name: '', arguments: args.slice(1) } }] }, finish_reason: null }] }))
      await sleep(15)
      res.write(sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n')
      res.end()
    } else {
      const parts = ['你好，', '这是端到端测试回复。', '工具调用已完成。']
      for (const p of parts) {
        res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { content: p }, finish_reason: null }] }))
        await sleep(15)
      }
      res.end(sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n')
    }
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  return { server, port: server.address().port, count: () => requestCount }
}

async function freePort() {
  return new Promise((resolveP, rejectP) => {
    const s = http.createServer()
    s.once('error', rejectP)
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolveP(p))
    })
  })
}

const tempRoot = await mkdtemp(join(tmpdir(), 'asr-harness-e2e-'))
const workspaceDir = join(tempRoot, 'workspace with space')
const dataDir = join(tempRoot, 'data with space')
await mkdir(workspaceDir, { recursive: true })
await writeFile(join(workspaceDir, 'hello.txt'), 'hello from workspace\n', 'utf8')

const mock = await startMockLlm()
const port = await freePort()
const child = spawn(process.execPath, [join(root, 'dist', 'index.js'), '--no-open'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    OPEN_BROWSER: '0',
    LLM_BASE_URL: `http://127.0.0.1:${mock.port}/v1`,
    LLM_API_KEY: 'e2e-mock-key',
    LLM_MODEL: 'e2e-model',
    WORKSPACE_ROOT: workspaceDir,
    ASR_HARNESS_DATA_DIR: dataDir,
    TTS_ENABLED: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverOut = ''
child.stdout.on('data', d => { serverOut += d.toString() })
child.stderr.on('data', d => { serverOut += d.toString() })

function wsConnect(token, origin) {
  return new Promise(async (resolveP, rejectP) => {
    const { WebSocket } = await import('ws')
    const headers = origin ? { Origin: origin } : {}
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`, { headers })
    ws.once('open', () => resolveP(ws))
    ws.once('error', rejectP)
    ws.once('unexpected-response', (_req, res) => rejectP(new Error(`unexpected response status ${res.statusCode}`)))
  })
}

try {
  // Wait until server URL line is printed (or TCP responds).
  let runningUrl = ''
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const m = serverOut.match(/浏览器访问（含本次令牌）:\s*(\S+)/)
    if (m) { runningUrl = m[1]; break }
    await sleep(150)
  }
  assert.ok(runningUrl, `server did not become ready:\n${serverOut}`)
  const token = new URL(runningUrl).searchParams.get('token')
  assert.ok(token && token.length >= 32, 'token must be non-trivial')
  console.log('[1/5] Server started, URL + random token OK')

  // Unauthenticated REST /api/settings must be rejected.
  const unauth = await fetch(`http://127.0.0.1:${port}/api/settings`)
  assert.equal(unauth.status, 401)
  // Wrong Origin on authenticated request must be rejected.
  const badOrigin = await fetch(`http://127.0.0.1:${port}/api/settings`, {
    headers: { Authorization: `Bearer ${token}`, Origin: 'http://evil.example' },
  })
  assert.equal(badOrigin.status, 401)
  // Authenticated GET /api/settings must NOT leak apiKey plaintext.
  const authRes = await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(authRes.status, 200)
  const pubSettings = await authRes.json()
  assert.equal(pubSettings.settings.llm.apiKey, undefined)
  assert.equal(pubSettings.secrets.llmApiKey.configured, true)
  assert.ok(JSON.stringify(pubSettings).indexOf('e2e-mock-key') === -1, 'plaintext key must never be returned')
  // Index page loads and exposes JS bundle.
  const indexHtml = await (await fetch(runningUrl)).text()
  assert.ok(indexHtml.includes('app.js'))
  console.log('[2/5] Token/Origin auth + secret masking OK')

  // WS without token must fail.
  await assert.rejects(() => wsConnect('wrong-token'))
  // Valid WS connection with same-origin header.
  const ws = await wsConnect(token, `http://127.0.0.1:${port}`)
  const events = []
  const waiters = []
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw))
    events.push(msg)
    for (const w of [...waiters]) w(msg)
  })
  function waitFor(pred, timeoutMs = 15_000) {
    return new Promise((resolveP, rejectP) => {
      const existing = events.find(pred)
      if (existing) return resolveP(existing)
      const timer = setTimeout(() => rejectP(new Error('timeout waiting for event; tail=' + JSON.stringify(events.slice(-12)))), timeoutMs)
      const check = (msg) => {
        if (pred(msg)) {
          clearTimeout(timer)
          const i = waiters.indexOf(check)
          if (i >= 0) waiters.splice(i, 1)
          resolveP(msg)
        }
      }
      waiters.push(check)
    })
  }

  const connected = await waitFor(m => m.type === 'connected')
  assert.equal(connected.workspaceRoot, workspaceDir)
  ws.send(JSON.stringify({ type: 'send_text', text: '现在几点？' }))
  await waitFor(m => m.type === 'tool_start' && m.name === 'get_time')
  await waitFor(m => m.type === 'tool_end' && m.ok === true)
  await waitFor(m => m.type === 'turn_done' && m.aborted === false)
  const assistantDeltas = events.filter(e => e.type === 'llm_delta').map(e => e.delta).join('')
  assert.ok(assistantDeltas.includes('工具调用已完成'), `unexpected assistant text: ${assistantDeltas}`)
  console.log('[3/5] WS Agent tool-calling loop (SSE tool_calls -> get_time -> final answer) OK')

  // Turn 2: history includes previous turn (with a prior tool message), mock replies directly in 1 step.
  const beforeCalls = mock.count()
  const prevDoneIds = new Set(events.filter(e => e.type === 'turn_done').map(e => e.turnId))
  ws.send(JSON.stringify({ type: 'send_text', text: '请直接回复确认' }))
  const secondDone = await waitFor(m => m.type === 'turn_done' && !prevDoneIds.has(m.turnId) && !m.aborted)
  assert.equal(secondDone.steps, 1)
  assert.ok(mock.count() === beforeCalls + 1)
  console.log('[4/5] Second turn + multi-turn history OK')

  // Interrupt long streaming response mid-turn.
  const beforeCount = events.filter(e => e.type === 'turn_done').length
  ws.send(JSON.stringify({ type: 'send_text', text: '慢速长回复测试' }))
  await waitFor(m => m.type === 'llm_delta' && m.delta.includes('第2段'))
  // stop_tts must be independent from the agent/ASR: it must not abort the active turn.
  ws.send(JSON.stringify({ type: 'stop_tts' }))
  await sleep(300)
  assert.equal(events.filter(e => e.type === 'turn_done').length, beforeCount, 'stop_tts must not abort the active turn')
  ws.send(JSON.stringify({ type: 'stop_turn' }))
  await waitFor(() => events.filter(e => e.type === 'turn_done').length > beforeCount)
  const abortedDone = events.filter(e => e.type === 'turn_done').slice(-1)[0]
  assert.equal(abortedDone.aborted, true, 'stop_turn must abort active stream')
  ws.close()
  console.log('[5/5] Mid-turn abort (stop_turn) OK')
  console.log(`\nE2E PASS (mock LLM received ${mock.count()} requests, all checks green).`)
} finally {
  child.kill('SIGTERM')
  await new Promise(r => setTimeout(r, 500))
  if (child.exitCode === null) child.kill('SIGKILL')
  mock.server.close()
  await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
}
