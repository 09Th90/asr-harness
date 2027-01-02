import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import { ConfigManager } from './config.js'
import { VoiceController, type MicMode } from './voice-controller.js'
import { errorMessageOf, redactSecrets } from './config.js'

export interface RunningServer {
  port: number
  url: string
  token: string
  controller: VoiceController
  config: ConfigManager
  close: () => Promise<void>
}

const STATIC_FILES: Record<string, { file: string; mime: string }> = {
  '/': { file: 'index.html', mime: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', mime: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', mime: 'application/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', mime: 'text/css; charset=utf-8' },
  '/capture-worklet.js': { file: 'capture-worklet.js', mime: 'application/javascript; charset=utf-8' },
}

function tokenMatches(supplied: string, expected: string): boolean {
  const a = Buffer.from(supplied || '')
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export async function startServer(options: {
  projectDir: string
  port?: number
  bindHost?: string
}): Promise<RunningServer> {
  const bindHost = options.bindHost ?? '127.0.0.1'
  const config = new ConfigManager(options.projectDir)
  const accessToken = randomBytes(32).toString('hex')
  const staticDir = join(options.projectDir, 'dist', 'client')

  let boundPort = options.port ?? 17931
  let controller: VoiceController

  const clients = new Map<symbol, WebSocket>()
  const broadcast = (message: Record<string, unknown>): void => {
    const text = JSON.stringify(message)
    for (const ws of clients.values()) {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(text) } catch { /* ignore send errors on closing sockets */ }
      }
    }
  }

  controller = new VoiceController(options.projectDir, config, {
    broadcast,
    sendToOwner: (ownerSymbol, message) => {
      const ws = clients.get(ownerSymbol)
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
    },
  })

  const isOriginAllowed = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin
    if (!origin) return true
    if (typeof origin !== 'string') return false
    return origin === `http://127.0.0.1:${boundPort}` || origin === `http://localhost:${boundPort}`
  }

  const isAuthorized = (req: IncomingMessage): boolean => {
    if (!isOriginAllowed(req)) return false
    const auth = req.headers.authorization
    if (typeof auth === 'string' && auth.startsWith('Bearer ') && tokenMatches(auth.slice(7), accessToken)) return true
    try {
      const u = new URL(req.url || '/', `http://${bindHost}`)
      const q = u.searchParams.get('token')
      return Boolean(q && tokenMatches(q, accessToken))
    } catch {
      return false
    }
  }

  const readJsonBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += b.length
      if (size > 512 * 1024) throw new Error('request body too large')
      chunks.push(b)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    const parsed = JSON.parse(raw || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON body must be an object')
    return parsed as Record<string, unknown>
  }

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(text)
  }

  const server = createServer(async (req, res) => {
    try {
      const pathname = (() => {
        try { return new URL(req.url || '/', `http://${bindHost}`).pathname } catch { return '/' }
      })()
      const method = req.method ?? 'GET'

      if (pathname === '/favicon.ico') {
        res.writeHead(204)
        res.end()
        return
      }

      const staticEntry = STATIC_FILES[pathname]
      if (staticEntry && (method === 'GET' || method === 'HEAD')) {
        try {
          const data = await readFile(join(staticDir, staticEntry.file))
          res.writeHead(200, { 'Content-Type': staticEntry.mime, 'Cache-Control': 'no-cache' })
          res.end(method === 'HEAD' ? undefined : data)
        } catch {
          sendJson(res, 404, { error: 'static file not built; run pnpm build first' })
        }
        return
      }

      if (pathname.startsWith('/api/')) {
        if (!isAuthorized(req)) {
          sendJson(res, 401, { error: 'unauthorized (invalid or missing token / Origin)' })
          return
        }
        try {
          if (method === 'GET' && pathname === '/api/settings') {
            sendJson(res, 200, {
              ...config.getPublicView(),
              effectiveWorkspaceRoot: config.get().agent.workspaceRoot,
              llmConfigured: Boolean(config.get().llm.apiKey),
            })
            return
          }
          if (method === 'POST' && pathname === '/api/settings') {
            const patch = await readJsonBody(req)
            await config.update(patch)
            sendJson(res, 200, {
              ...config.getPublicView(),
              effectiveWorkspaceRoot: config.get().agent.workspaceRoot,
              llmConfigured: Boolean(config.get().llm.apiKey),
            })
            return
          }
          if (method === 'GET' && pathname === '/api/models/status') {
            sendJson(res, 200, { models: await controller.modelStatus() })
            return
          }
          if (method === 'POST' && pathname === '/api/models/prepare') {
            sendJson(res, 200, await controller.prepareLocalModels())
            return
          }
          if (method === 'POST' && pathname === '/api/tts/test') {
            const body = await readJsonBody(req)
            try {
              const r = await controller.testTts(typeof body.text === 'string' ? body.text : undefined)
              sendJson(res, 200, { ok: true, ...r })
            } catch (err) {
              sendJson(res, 200, { ok: false, error: redactSecrets(errorMessageOf(err)) })
            }
            return
          }
          if (method === 'POST' && pathname === '/api/llm/test') {
            sendJson(res, 200, await controller.testLlm())
            return
          }
          sendJson(res, 404, { error: 'not found' })
        } catch (err) {
          sendJson(res, 400, { error: errorMessageOf(err) })
        }
        return
      }

      res.writeHead(404)
      res.end('Not found')
    } catch (err) {
      sendJson(res, 500, { error: errorMessageOf(err) })
    }
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 })
  server.on('upgrade', (req, socket, head) => {
    let pathname = ''
    try { pathname = new URL(req.url || '/', `http://${bindHost}`).pathname } catch { pathname = '' }
    if (pathname !== '/ws' || !isAuthorized(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
  })

  wss.on('connection', (ws: WebSocket) => {
    const connSymbol = Symbol('ws-client')
    clients.set(connSymbol, ws)
    ws.send(JSON.stringify({
      type: 'connected',
      workspaceRoot: config.get().agent.workspaceRoot,
      backend: config.get().asr.backend,
    }))

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        controller.handleAudio(connSymbol, buf)
        return
      }
      const text = Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8')
      let msg: Record<string, unknown>
      try { msg = JSON.parse(text) as Record<string, unknown> } catch { return }
      const t = String(msg.type || '')
      switch (t) {
        case 'ping':
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong' }))
          break
        case 'start_listening':
          void controller.startListening(connSymbol, (msg.mode as MicMode | undefined))
          break
        case 'stop_listening':
          void controller.stopListening()
          break
        case 'cancel_utterance':
          void controller.cancelUtterance()
          break
        case 'webspeech_partial':
          controller.handleExternalText(String(msg.text ?? ''), false)
          break
        case 'webspeech_final':
          controller.handleExternalText(String(msg.text ?? ''), true)
          break
        case 'barge_in':
          controller.handleBargeIn(connSymbol, typeof msg.preRollBase64 === 'string' ? msg.preRollBase64 : undefined)
          break
        case 'stop_tts':
          controller.stopTts()
          break
        case 'stop_turn':
          controller.stopCurrentTurn()
          break
        case 'send_text':
          void controller.runAgentTurn(String(msg.text ?? ''))
          break
        case 'confirm_tool':
          controller.respondToolConfirm(String(msg.callId ?? ''), Boolean(msg.approved))
          break
        case 'clear_chat':
          controller.clearChat()
          break
      }
    })

    ws.on('close', () => {
      clients.delete(connSymbol)
      void controller.stopListening()
    })
    ws.on('error', () => undefined)
  })


  const startPort = options.port ?? 17931
  for (let attempt = 0; attempt < 20; attempt++) {
    const tryPort = startPort === 0 ? 0 : startPort + attempt
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException): void => {
          server.off('listening', onListening)
          reject(err)
        }
        const onListening = (): void => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(tryPort, bindHost)
      })
      boundPort = (server.address() as AddressInfo).port
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && startPort !== 0) continue
      throw err
    }
  }

  return {
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/?token=${accessToken}`,
    token: accessToken,
    controller,
    config,
    close: async () => {
      for (const ws of clients.values()) {
        try { ws.close() } catch { /* ignore */ }
      }
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await controller.close()
    },
  }
}
