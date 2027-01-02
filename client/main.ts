import { MicCapture } from './capture.js'
import { AudioPlayer } from './player.js'

type JsonMap = Record<string, unknown>

const qs = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

const params = new URLSearchParams(location.search)
const tokenFromUrl = params.get('token')
if (tokenFromUrl) {
  sessionStorage.setItem('asr_harness_token', tokenFromUrl)
  history.replaceState({}, '', location.pathname)
}
const token = tokenFromUrl || sessionStorage.getItem('asr_harness_token') || ''

const state = {
  wsOpen: false,
  listening: false,
  mode: 'toggle',
  agentBusy: false,
  ttsPlaying: false,
  ttsBusy: false,
  asrTranscribing: false,
  aecActive: true,
  backend: 'local',
  lang: 'zh',
  autoSubmit: true,
  voiceRate: 1,
  settingsView: null as null | { settings: JsonMap; secrets: Record<string, { configured: boolean; mask: string }> },
  effectiveWorkspaceRoot: '',
}

const player = new AudioPlayer()
let ws: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let reconnectTimerPending = false
let lastTurnId: string | null = null
let currentTextBubble: HTMLDivElement | null = null
const toolCards = new Map<string, { root: HTMLDivElement; status: HTMLSpanElement; outputPre: HTMLPreElement }>()
let activeConfirmCallId: string | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null

type WebSpeechResult = { isFinal: boolean; 0?: { transcript?: string } }
type WebSpeechRecognition = {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((ev: { results: ArrayLike<WebSpeechResult>; resultIndex: number }) => void) | null
  onerror: ((ev: { error?: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}
let webSpeech: WebSpeechRecognition | null = null
let webSpeechWanted = false

function webSpeechLang(): string {
  if (state.lang === 'ja') return 'ja-JP'
  if (state.lang === 'ko') return 'ko-KR'
  if (state.lang === 'en') return 'en-US'
  return 'zh-CN'
}

function stopWebSpeech(): void {
  webSpeechWanted = false
  const rec = webSpeech
  webSpeech = null
  if (rec) {
    try { rec.onend = null; rec.onresult = null; rec.onerror = null; rec.abort() } catch { /* ignore */ }
  }
}

function startWebSpeech(): void {
  const holder = window as unknown as {
    SpeechRecognition?: new () => WebSpeechRecognition
    webkitSpeechRecognition?: new () => WebSpeechRecognition
  }
  const Ctor = holder.SpeechRecognition || holder.webkitSpeechRecognition
  if (!Ctor) {
    showToast('当前浏览器不支持 Web Speech，请改用 Chrome 或 Edge')
    return
  }
  stopWebSpeech()
  const rec = new Ctor()
  rec.lang = webSpeechLang()
  rec.continuous = true
  rec.interimResults = true
  rec.onresult = (ev) => {
    let interim = ''
    for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
      const r = ev.results[i]
      const text = String(r[0]?.transcript || '').trim()
      if (!text) continue
      if (r.isFinal) sendJson({ type: 'webspeech_final', text })
      else interim += text
    }
    if (interim.trim()) sendJson({ type: 'webspeech_partial', text: interim.trim() })
  }
  rec.onerror = (ev) => {
    if (ev.error && ev.error !== 'no-speech' && ev.error !== 'aborted') showToast(`Web Speech 错误：${ev.error}`)
  }
  rec.onend = () => {
    if (webSpeechWanted && state.listening) {
      try { rec.start() } catch { /* ignore */ }
    }
  }
  webSpeech = rec
  webSpeechWanted = true
  try { rec.start() } catch { /* ignore */ }
}

const capture = new MicCapture({
  onPcm: (chunk) => handleMicPcm(chunk),
  onState: (running, aec) => {
    state.aecActive = aec
    if (!running && state.listening) {
      sendJson({ type: 'stop_listening' })
    }
  },
})

function handleMicPcm(chunk: Float32Array): void {

  if (!state.wsOpen || !state.listening) return
  const buf = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength)
  try {
    ws?.send(buf)
  } catch {
  }
}

function connectWs(): void {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const url = `${proto}//${location.host}/ws?token=${encodeURIComponent(token)}`
  try {
    ws = new WebSocket(url)
  } catch {
    scheduleReconnect()
    return
  }
  ws.binaryType = 'arraybuffer'
  ws.onopen = () => {
    state.wsOpen = true
    refreshStatusUI()
  }
  ws.onclose = () => {
    state.wsOpen = false
    state.listening = false
    capture.stop()
    stopWebSpeech()
    refreshStatusUI()
    scheduleReconnect()
  }
  ws.onerror = () => {
    state.wsOpen = false
    try { ws?.close() } catch { /* ignore */ }
  }
  ws.onmessage = (ev: MessageEvent) => {
    if (typeof ev.data !== 'string') return
    let msg: JsonMap
    try { msg = JSON.parse(ev.data) as JsonMap } catch { return }
    handleServerEvent(msg)
  }
}

function scheduleReconnect(): void {
  if (reconnectTimerPending) return
  reconnectTimerPending = true
  reconnectTimer = setTimeout(() => {
    reconnectTimerPending = false
    connectWs()
  }, 2000)
}

function sendJson(obj: JsonMap): boolean {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj))
    return true
  }
  showToast('与本地服务连接尚未就绪，请稍候…')
  return false
}

async function api(path: string, method = 'GET', body?: JsonMap): Promise<JsonMap> {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({})) as JsonMap
  if (res.status === 401) {
    showToast('访问令牌无效：请使用终端窗口里带 ?token= 的完整地址重新打开页面')
    throw new Error('unauthorized')
  }
  if (!res.ok) {
    throw new Error(String(data.error || `HTTP ${res.status}`))
  }
  return data
}

function refreshStatusUI(): void {

  const pill = qs('statusPill')
  const text = qs('statusText')
  pill.classList.remove('listening', 'busy', 'speaking')
  if (!state.wsOpen) {
    text.textContent = '连接断开'
  } else if (state.agentBusy) {
    pill.classList.add('busy')
    text.textContent = '思考 / 执行中'
  } else {
    text.textContent = '空闲'
  }


  const asrPill = qs('asrStatusPill')
  const asrText = qs('asrStatusText')
  asrPill.classList.remove('listening', 'busy', 'speaking')
  if (state.asrTranscribing) {
    asrPill.classList.add('busy')
    asrText.textContent = 'ASR 识别中…'
  } else if (state.listening) {
    asrPill.classList.add('listening')
    asrText.textContent = state.mode === 'hold' ? 'ASR 按住收音中' : 'ASR 聆听中'
  } else {
    asrText.textContent = 'ASR 未收音'
  }


  const micBtn = qs<HTMLButtonElement>('micBtn')
  micBtn.classList.toggle('listening', state.listening)
  if (state.mode === 'hold') {
    micBtn.textContent = state.listening ? '🔴 松开结束' : '🎙 按住说话'
  } else {
    micBtn.textContent = state.listening ? '■ 停止收音' : '🎙 开始说话'
  }


  const ttsPill = qs('ttsStatusPill')
  const ttsText = qs('ttsStatusText')
  ttsPill.classList.remove('listening', 'busy', 'speaking')
  const speaking = state.ttsPlaying || player.isPlaying()
  if (speaking) {
    ttsPill.classList.add('speaking')
    ttsText.textContent = 'TTS 朗读中'
  } else if (state.ttsBusy) {
    ttsPill.classList.add('busy')
    ttsText.textContent = 'TTS 合成中'
  } else {
    ttsText.textContent = 'TTS 空闲'
  }

  qs('asrBadge').textContent = ASR_BADGES[state.backend] || `${state.backend} ASR`
}

const ASR_BADGES: Record<string, string> = {
  local: '本地 ASR',
  whisper: 'Whisper ASR',
  openai: 'OpenAI ASR',
  dashscope: '百炼 ASR',
  mimo: 'MiMo ASR',
  deepgram: 'Deepgram ASR',
  tencent: '腾讯云 ASR',
  volcengine: '火山引擎 ASR',
  webspeech: 'Web Speech',
}

const TTS_OPENAI_PRESETS: Record<string, { baseUrl: string; model: string; voice: string }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'tts-1', voice: 'alloy' },
  siliconflow: { baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/CosyVoice2-0.5B', voice: 'alex' },
  'selfhosted-vllm': { baseUrl: 'http://127.0.0.1:8000/v1', model: 'tts-1', voice: 'default' },
}

function setSubtitle(text: string): void {
  qs('subtitleText').textContent = text
}

const MAX_SUBTITLE_LINES = 4

function setSubtitleSegments(segments: unknown, fallbackText: unknown): void {
  const el = qs('subtitleText')
  const list = Array.isArray(segments)
    ? segments.map(item => String(item ?? '').trim()).filter(Boolean)
    : []
  if (list.length === 0) {
    const text = String(fallbackText ?? '').trim()
    el.textContent = text
    return
  }
  el.textContent = ''
  const hiddenCount = Math.max(0, list.length - MAX_SUBTITLE_LINES)
  const shown = hiddenCount > 0 ? list.slice(hiddenCount) : list
  if (hiddenCount > 0) {
    const head = document.createElement('span')
    head.className = 'subtitle-line omitted'
    head.textContent = `…前面还有 ${hiddenCount} 句`
    el.appendChild(head)
  }
  shown.forEach((line, i) => {
    const span = document.createElement('span')
    span.className = 'subtitle-line' + (i === shown.length - 1 ? ' current' : ' prev')
    span.textContent = line
    span.title = line
    el.appendChild(span)
  })
}

function clearEmptyHint(): void {
  const hint = document.getElementById('emptyHint')
  if (hint) hint.remove()
}

function scrollBottom(): void {
  const log = qs('chatLog')
  log.scrollTop = log.scrollHeight
}

function appendBubble(role: 'user' | 'assistant' | 'error', text: string): HTMLDivElement {
  clearEmptyHint()
  const el = document.createElement('div')
  el.className = `msg ${role === 'error' ? 'assistant error' : role}`
  el.textContent = text
  qs('chatLog').appendChild(el)
  scrollBottom()
  return el
}

function upsertToolCard(msg: JsonMap, isEnd: boolean): void {
  clearEmptyHint()
  const callId = String(msg.callId || '')
  currentTextBubble = null
  let card = toolCards.get(callId)
  if (!card) {
    const root = document.createElement('div')
    root.className = 'tool-card'
    const head = document.createElement('div')
    head.className = 'tool-head'
    const nameSpan = document.createElement('span')
    nameSpan.textContent = `🔧 ${String(msg.name || 'tool')}`
    const status = document.createElement('span')
    status.className = 'tool-status'
    status.textContent = '执行中…'
    head.append(nameSpan, status)
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    summary.textContent = '参数与输出'
    const argsPre = document.createElement('pre')
    const outputPre = document.createElement('pre')
    details.append(summary, argsPre, outputPre)
    root.append(head, details)
    argsPre.textContent = `参数:\n${JSON.stringify(msg.argsPreview ?? {}, null, 2)}`
    qs('chatLog').appendChild(root)
    card = { root, status, outputPre }
    toolCards.set(callId, card)
  }
  if (isEnd) {
    const ok = Boolean(msg.ok)
    card.root.classList.remove('ok', 'fail')
    card.root.classList.add(ok ? 'ok' : 'fail')
    const preview = String(msg.outputPreview || '')
    const isRejected = preview.startsWith('Rejected:') || preview.startsWith('Cancelled:')
    card.status.textContent = `${ok ? '✓ 完成' : isRejected ? '已拒绝/取消' : '✗ 失败'} (${Number(msg.durationMs || 0)}ms)`
    card.outputPre.textContent = `输出:\n${preview}`
  }
  scrollBottom()
}

function handleServerEvent(msg: JsonMap): void {
  const type = String(msg.type || '')
  switch (type) {
    case 'connected':
      if (typeof msg.workspaceRoot === 'string') {
        state.effectiveWorkspaceRoot = msg.workspaceRoot
        qs('workspaceTip').textContent = `工作区: ${msg.workspaceRoot}`
        qs('workspaceTip').title = msg.workspaceRoot
      }
      break
    case 'state':
      state.listening = Boolean(msg.listening)
      state.agentBusy = Boolean(msg.agentBusy)
      state.ttsBusy = Boolean(msg.ttsBusy)
      if (!state.listening) capture.stop()
      refreshStatusUI()
      break
    case 'listening_changed':
      state.listening = Boolean(msg.active)
      if (msg.mode) {
        state.mode = String(msg.mode)
        qs<HTMLSelectElement>('modeSelect').value = state.mode
      }
      if (!state.listening) {
        capture.stop()
        stopWebSpeech()
        state.asrTranscribing = false
        setSubtitle('收音已结束')
      }
      refreshStatusUI()
      break
    case 'asr_loading':
      setSubtitle(msg.loading ? String(msg.message || '模型加载中…') : (state.listening ? '请开始说话…' : ''))
      break
    case 'asr_transcribing':
      state.asrTranscribing = Boolean(msg.active)
      if (msg.active) setSubtitle('云端语音识别中…')
      refreshStatusUI()
      break
    case 'polishing':
      if (msg.active) setSubtitle('LLM 口述整理中…')
      break
    case 'asr_partial':
      if (msg.text) setSubtitleSegments(msg.segments, msg.text)
      break
    case 'asr_final':
      state.asrTranscribing = false
      setSubtitleSegments(msg.segments, msg.text || '')
      refreshStatusUI()
      break
    case 'auto_submit_pending':
      setSubtitle(`即将发送：${String(msg.text || '')}（${Math.round(Number(msg.delayMs || 0))}ms 内继续开口可合并）`)
      break
    case 'auto_submit_paused':
      setSubtitle(`已暂停自动发送，继续补充中…`)
      break
    case 'draft_text': {
      const input = qs<HTMLTextAreaElement>('inputBox')
      const prev = input.value.trim()
      input.value = prev ? `${prev} ${String(msg.text || '')}` : String(msg.text || '')
      input.focus()
      break
    }
    case 'asr_notice':
      showToast(String(msg.message || ''))
      break
    case 'asr_error':
      showToast(`ASR 错误：${String(msg.message || '')}`)
      setSubtitle(`识别出错：${String(msg.message || '')}`)
      break
    case 'utterance_empty':
      state.asrTranscribing = false
      setSubtitle('未听到清晰语音，请靠近麦克风再试')
      refreshStatusUI()
      break
    case 'turn_started': {
      lastTurnId = String(msg.turnId || '')
      player.setActiveTurn(lastTurnId)
      currentTextBubble = null
      const userLines = Array.isArray(msg.inputSegments)
        ? (msg.inputSegments as unknown[]).map(item => String(item ?? '').trim()).filter(Boolean)
        : []
      appendBubble('user', userLines.length > 0 ? userLines.join('\n') : String(msg.input || ''))
      refreshStatusUI()
      break
    }
    case 'llm_delta': {
      const turnId = String(msg.turnId || '')
      if (!currentTextBubble || currentTextBubble.dataset.turnId !== turnId) {
        currentTextBubble = appendBubble('assistant', '')
        currentTextBubble.dataset.turnId = turnId
      }
      currentTextBubble.textContent = (currentTextBubble.textContent || '') + String(msg.delta || '')
      scrollBottom()
      break
    }
    case 'llm_step':
      currentTextBubble = null
      break
    case 'tool_start':
      upsertToolCard(msg, false)
      break
    case 'tool_end':
      upsertToolCard(msg, true)
      break
    case 'tool_confirm_required': {
      activeConfirmCallId = String(msg.callId || '')
      qs('confirmReason').textContent = String(msg.reason || '')
      qs('confirmArgs').textContent = JSON.stringify(msg.argsPreview || {}, null, 2)
      qs('confirmModal').classList.remove('hidden')
      player.playChime()
      break
    }
    case 'tool_confirm_resolved':
      if (!msg.callId || activeConfirmCallId === String(msg.callId)) {
        qs('confirmModal').classList.add('hidden')
        activeConfirmCallId = null
      }
      break
    case 'tts_audio':
      player.pushAudio(String(msg.turnId || ''), String(msg.data || ''), String(msg.mime || 'audio/mpeg'))
      break
    case 'tts_idle':
      state.ttsBusy = false
      refreshStatusUI()
      break
    case 'tts_error':
      showToast(`语音合成失败：${String(msg.message || '')}（回复文字仍保留）`)
      break
    case 'tts_cancelled':
      player.cancel()
      state.ttsPlaying = false
      state.ttsBusy = false
      refreshStatusUI()
      break
    case 'turn_error':
      appendBubble('error', `出错了：${String(msg.message || '')}`)
      break
    case 'turn_done': {
      if (!msg.aborted) {
      }
      currentTextBubble = null
      if (lastTurnId) player.activeTurnId = lastTurnId
      refreshStatusUI()
      break
    }
    case 'chat_cleared':
      qs('chatLog').innerHTML = ''
      const hint = document.createElement('div')
      hint.className = 'empty-hint'
      hint.textContent = '已开始新对话（历史上下文已清空）'
      qs('chatLog').appendChild(hint)
      player.cancel()
      toolCards.clear()
      currentTextBubble = null
      setSubtitle('已清空会话记忆')
      break
    case 'model_progress': {
      const bar = qs<HTMLProgressElement>('modelProgressBar')
      bar.classList.remove('hidden')
      bar.value = Number(msg.percent || 0)
      qs('modelStatusLine').textContent = `${String(msg.key)} / ${String(msg.file)}: ${Number(msg.percent || 0)}%`
      break
    }
    case 'model_ready':
      qs('modelProgressBar').classList.add('hidden')
      qs('modelStatusLine').textContent = '本地模型已就绪'
      void loadModelStatus()
      showToast('本地 ASR 模型下载/加载完成')
      break
    case 'model_error':
      qs('modelStatusLine').textContent = `模型准备失败：${String(msg.message || '')}`
      showToast(`模型准备失败：${String(msg.message || '')}`)
      break
  }
}

function startMic(mode?: string): void {
  const m = mode || (qs<HTMLSelectElement>('modeSelect').value as string)
  state.mode = m
  if (!state.wsOpen) {
    showToast('正在连接本地服务，请稍后再点麦克风')
    return
  }
  if (state.backend === 'webspeech') {
    sendJson({ type: 'start_listening', mode: m })
    startWebSpeech()
    setSubtitle('请说话…')
    refreshStatusUI()
    return
  }
  capture.start()
    .then(() => {
      state.aecActive = capture.aecActive
      sendJson({ type: 'start_listening', mode: m })
      setSubtitle('请说话…')
      refreshStatusUI()
    })
    .catch((err: unknown) => {
      showToast(`无法打开麦克风：${err instanceof Error ? err.message : String(err)}`)
    })
}

function stopMic(): void {
  stopWebSpeech()
  capture.stop()
  sendJson({ type: 'stop_listening' })
}

function interruptEverything(): void {
  player.cancel()
  state.ttsPlaying = false
  state.ttsBusy = false
  if (activeConfirmCallId) {
    sendJson({ type: 'confirm_tool', callId: activeConfirmCallId, approved: false })
    activeConfirmCallId = null
    qs('confirmModal').classList.add('hidden')
  }
  sendJson({ type: 'stop_turn' })
  setSubtitle(state.listening ? '已停止当前回复（收音保持开启）' : '已停止当前回复')
  refreshStatusUI()
}

function stopTts(): void {
  player.cancel()
  state.ttsPlaying = false
  state.ttsBusy = false
  sendJson({ type: 'stop_tts' })
  refreshStatusUI()
}

function showToast(text: string): void {
  const t = qs('toast')
  t.textContent = text
  t.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.add('hidden'), 4200)
}

function bindUiEvents(): void {
  qs('micBtn').addEventListener('click', () => {
    if (state.mode === 'hold') return
    if (state.listening) stopMic()
    else startMic(state.mode)
  })
  qs('micBtn').addEventListener('pointerdown', (ev) => {
    if (qs<HTMLSelectElement>('modeSelect').value !== 'hold') return
    ev.preventDefault()
    startMic('hold')
  })
  qs('micBtn').addEventListener('pointerup', () => {
    if (qs<HTMLSelectElement>('modeSelect').value !== 'hold') return
    if (state.listening) stopMic()
  })
  qs('micBtn').addEventListener('pointerleave', () => {
    if (qs<HTMLSelectElement>('modeSelect').value !== 'hold') return
    if (state.listening) stopMic()
  })
  qs<HTMLSelectElement>('modeSelect').addEventListener('change', (e) => {
    state.mode = (e.target as HTMLSelectElement).value
  })
  qs('interruptBtn').addEventListener('click', interruptEverything)
  qs('stopTtsBtn').addEventListener('click', stopTts)
  qs('clearBtn').addEventListener('click', () => sendJson({ type: 'clear_chat' }))
  qs('sendBtn').addEventListener('click', submitTextInput)
  qs<HTMLTextAreaElement>('inputBox').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault()
      submitTextInput()
    }
  })
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (!qs('settingsDrawer').classList.contains('hidden')) {
        qs('settingsDrawer').classList.add('hidden')
        return
      }
      interruptEverything()
    }
  })

  qs('settingsBtn').addEventListener('click', () => { void openSettings() })
  qs('drawerClose').addEventListener('click', () => qs('settingsDrawer').classList.add('hidden'))
  qs('cancelSettingsBtn').addEventListener('click', () => {
    pendingKeyChanges.clear()
    qs('settingsDrawer').classList.add('hidden')
  })
  qs('saveSettingsBtn').addEventListener('click', () => { void saveSettings() })

  qs('cfg-asrBackend').addEventListener('change', updateConditionalSettingsGroups)
  qs('cfg-localLang').addEventListener('change', updateConditionalSettingsGroups)
  qs('cfg-ttsEngine').addEventListener('change', updateConditionalSettingsGroups)
  qs('cfg-openaiTtsPreset').addEventListener('change', () => {
    const preset = TTS_OPENAI_PRESETS[getVal('cfg-openaiTtsPreset')]
    if (!preset) return
    setVal('cfg-openaiTtsBaseUrl', preset.baseUrl)
    setVal('cfg-openaiTtsModel', preset.model)
    setVal('cfg-openaiTtsVoice', preset.voice)
  })
  qs('cfg-ttsRate').addEventListener('input', (e) => {
    qs('ttsRateVal').textContent = Number((e.target as HTMLInputElement).value).toFixed(2)
  })

  document.querySelectorAll<HTMLButtonElement>('.clear-key').forEach(btn => {
    btn.addEventListener('click', () => {
      const keyName = btn.dataset.key || ''
      pendingKeyChanges.set(keyName, null)
      updateKeyMaskUI()
      showToast('已标记清除该密钥，点击「保存设置」生效')
    })
  })

  qs('prepareModelsBtn').addEventListener('click', () => {
    void api('/api/models/prepare', 'POST', {}).then(() => showToast('已开始准备本地模型，下载进度会显示在下方'))
  })
  qs('testLlmBtn').addEventListener('click', () => {
    qs('llmTestResult').textContent = '测试中…'
    void api('/api/llm/test', 'POST', {}).then(r => {
      qs('llmTestResult').textContent = r.ok ? `成功：${String(r.reply || '')}` : `失败：${String(r.error || '')}`
    })
  })
  qs('testTtsBtn').addEventListener('click', () => {
    qs('llmTestResult').textContent = '正在合成试听音频…'
    void api('/api/tts/test', 'POST', {}).then(r => {
      qs('llmTestResult').textContent = r.ok ? '试听播放中' : `试听失败：${String(r.error || '')}`
      if (r.ok) player.playBase64Once(String(r.base64 || ''), String(r.mime || 'audio/mpeg'))
    })
  })

  qs('confirmApprove').addEventListener('click', () => {
    if (activeConfirmCallId) sendJson({ type: 'confirm_tool', callId: activeConfirmCallId, approved: true })
    qs('confirmModal').classList.add('hidden')
    activeConfirmCallId = null
  })
  qs('confirmReject').addEventListener('click', () => {
    if (activeConfirmCallId) sendJson({ type: 'confirm_tool', callId: activeConfirmCallId, approved: false })
    qs('confirmModal').classList.add('hidden')
    activeConfirmCallId = null
  })
}

function submitTextInput(): void {
  const input = qs<HTMLTextAreaElement>('inputBox')
  const text = input.value.trim()
  if (!text) return
  if (state.agentBusy) {
    interruptEverything()
  }
  input.value = ''
  sendJson({ type: 'send_text', text })
}

function updateConditionalSettingsGroups(): void {
  const asr = qs<HTMLSelectElement>('cfg-asrBackend').value
  qs('group-local').classList.toggle('hidden', asr !== 'local' && asr !== 'whisper' && asr !== 'webspeech')
  qs('group-whisper').classList.toggle('hidden', asr !== 'whisper')
  qs('group-openai').classList.toggle('hidden', asr !== 'openai')
  qs('group-dashscope').classList.toggle('hidden', asr !== 'dashscope')
  qs('group-mimo').classList.toggle('hidden', asr !== 'mimo')
  qs('group-deepgram').classList.toggle('hidden', asr !== 'deepgram')
  qs('group-tencent').classList.toggle('hidden', asr !== 'tencent')
  qs('group-volcengine').classList.toggle('hidden', asr !== 'volcengine')
  qs('group-webspeech').classList.toggle('hidden', asr !== 'webspeech')
  const localLang = qs<HTMLSelectElement>('cfg-localLang')?.value || 'zh'
  const senseOnly = localLang === 'ja' || localLang === 'ko'
  const senseBox = qs<HTMLInputElement>('cfg-useSenseVoice')
  if (senseBox) {
    if (senseOnly) {
      senseBox.checked = true
      senseBox.disabled = true
    } else {
      senseBox.disabled = false
    }
  }
  const hint = qs('cfg-senseHint')
  if (hint) {
    hint.textContent = senseOnly
      ? '日语 / 韩语由 SenseVoice 显式语言增量识别（实时预览 + 停顿分段定稿），已自动启用。'
      : localLang === 'auto'
        ? '自动模式由 SenseVoice 检测语种并按上下文断句。'
        : '中文 / 英文：流式 Zipformer 实时预览，句末由 SenseVoice 按所选语言定稿；长句按停顿分段解码并按上下文断句显示。'
  }
  const tts = qs<HTMLSelectElement>('cfg-ttsEngine').value
  qs('group-edgeTts').classList.toggle('hidden', tts !== 'edge')
  qs('group-openaiTts').classList.toggle('hidden', tts !== 'openai')
  qs('group-mimoTts').classList.toggle('hidden', tts !== 'mimo')
  qs('group-localTts').classList.toggle('hidden', tts !== 'vits' && tts !== 'kokoro')
}

const pendingKeyChanges = new Map<string, string | null>()

const KEY_FIELD_DEF: Record<string, { patchPath: [string, string]; inputId: string; secretKey: string }> = {
  llm: { patchPath: ['llm', 'apiKey'], inputId: 'cfg-llmKey', secretKey: 'llmApiKey' },
  asrOpenai: { patchPath: ['asr', 'openaiApiKey'], inputId: 'cfg-asrOpenaiKey', secretKey: 'asrOpenaiApiKey' },
  asrDashscope: { patchPath: ['asr', 'dashscopeApiKey'], inputId: 'cfg-dashscopeKey', secretKey: 'asrDashscopeApiKey' },
  asrMimo: { patchPath: ['asr', 'mimoApiKey'], inputId: 'cfg-asrMimoKey', secretKey: 'asrMimoApiKey' },
  asrDeepgram: { patchPath: ['asr', 'deepgramApiKey'], inputId: 'cfg-asrDeepgramKey', secretKey: 'asrDeepgramApiKey' },
  asrTencentId: { patchPath: ['asr', 'tencentSecretId'], inputId: 'cfg-tencentSecretId', secretKey: 'asrTencentSecretId' },
  asrTencentKey: { patchPath: ['asr', 'tencentSecretKey'], inputId: 'cfg-tencentSecretKey', secretKey: 'asrTencentSecretKey' },
  asrVolcengine: { patchPath: ['asr', 'volcengineApiKey'], inputId: 'cfg-volcengineKey', secretKey: 'asrVolcengineApiKey' },
  ttsOpenai: { patchPath: ['tts', 'openaiApiKey'], inputId: 'cfg-openaiTtsKey', secretKey: 'ttsOpenaiApiKey' },
  ttsMimo: { patchPath: ['tts', 'mimoApiKey'], inputId: 'cfg-mimoTtsKey', secretKey: 'ttsMimoApiKey' },
}

function updateKeyMaskUI(): void {
  const secrets = state.settingsView?.secrets
  for (const [name, def] of Object.entries(KEY_FIELD_DEF)) {
    const mask = secrets?.[def.secretKey]
    const el = qs(`keyStatus-${name}`)
    const pending = pendingKeyChanges.get(name)
    if (pending === null) {
      el.textContent = '待清除'
    } else if (typeof pending === 'string') {
      el.textContent = '待保存新密钥'
    } else {
      el.textContent = mask?.configured ? `已配置 ${mask.mask}` : '未配置'
    }
    const input = qs<HTMLInputElement>(def.inputId)
    input.placeholder = mask?.configured ? `已配置 (${mask.mask})，输入新值覆盖` : '输入密钥（未配置）'
  }
}

function setVal(id: string, value: unknown): void {
  const el = qs<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id)
  el.value = String(value ?? '')
}

function getVal(id: string): string {
  return qs<HTMLInputElement | HTMLSelectElement>(id).value
}

function setCheck(id: string, value: unknown): void {
  qs<HTMLInputElement>(id).checked = Boolean(value)
}

function getCheck(id: string): boolean {
  return qs<HTMLInputElement>(id).checked
}

function fillSettingsForm(view: { settings: JsonMap; secrets: Record<string, { configured: boolean; mask: string }> }): void {
  const s = view.settings as unknown as Record<string, JsonMap>
  setVal('cfg-llmBaseUrl', s.llm.baseUrl)
  setVal('cfg-llmModel', s.llm.model)
  setVal('cfg-maxSteps', s.llm.maxSteps)
  setVal('cfg-loadProfile', String(s.llm.loadProfile))
  setVal('cfg-extraPrompt', s.llm.systemPromptExtra)

  setVal('cfg-asrBackend', s.asr.backend)
  setVal('cfg-localLang', s.asr.localLanguage)
  setVal('cfg-modelHost', s.asr.modelHost)
  setCheck('cfg-useSenseVoice', s.asr.useSenseVoice)
  setCheck('cfg-senseITN', s.asr.senseITN)
  setVal('cfg-localModelDir', s.asr.localModelDir ?? '')
  setVal('cfg-localEncoderPath', s.asr.localEncoderPath ?? '')
  setVal('cfg-localDecoderPath', s.asr.localDecoderPath ?? '')
  setVal('cfg-localJoinerPath', s.asr.localJoinerPath ?? '')
  setVal('cfg-localTokensPath', s.asr.localTokensPath ?? '')
  setVal('cfg-vadModelPath', s.asr.vadModelPath ?? '')
  setVal('cfg-senseModelPath', s.asr.senseModelPath ?? '')
  setVal('cfg-senseTokensPath', s.asr.senseTokensPath ?? '')
  setVal('cfg-whisperModel', s.asr.whisperModel ?? 'base')
  setVal('cfg-whisperModelPath', s.asr.whisperModelPath ?? '')
  setVal('cfg-whisperAcceleration', s.asr.whisperAcceleration ?? 'default')
  setVal('cfg-whisperPrompt', s.asr.whisperPrompt ?? '')
  setVal('cfg-asrOpenaiEndpoint', s.asr.openaiEndpoint)
  setVal('cfg-asrOpenaiModel', s.asr.openaiModel)
  setVal('cfg-dashscopeHost', s.asr.dashscopeHost)
  setVal('cfg-dashscopeModel', s.asr.dashscopeModel)
  setVal('cfg-mimoModel', s.asr.mimoModel)
  setVal('cfg-deepgramEndpoint', s.asr.deepgramEndpoint ?? '')
  setVal('cfg-deepgramModel', s.asr.deepgramModel ?? '')
  setVal('cfg-tencentAppId', s.asr.tencentAppId ?? '')
  setVal('cfg-tencentEngineType', s.asr.tencentEngineType ?? '16k_zh')
  setVal('cfg-volcengineResourceId', s.asr.volcengineResourceId ?? '')
  setVal('cfg-silenceMs', s.asr.silenceMs)
  setVal('cfg-replacements', s.asr.replacementsText)

  setCheck('cfg-polishEnabled', s.polish.enabled)
  setVal('cfg-polishBaseUrl', s.polish.baseUrl)
  setVal('cfg-polishModel', s.polish.model)

  setCheck('cfg-ttsEnabled', s.tts.enabled)
  setVal('cfg-ttsEngine', s.tts.engine)
  setVal('cfg-ttsVoice', s.tts.voice)
  setVal('cfg-ttsRate', s.tts.rate)
  qs('ttsRateVal').textContent = Number(s.tts.rate).toFixed(2)
  setVal('cfg-openaiTtsPreset', s.tts.openaiPreset ?? 'custom')
  setVal('cfg-openaiTtsBaseUrl', s.tts.openaiBaseUrl)
  setVal('cfg-openaiTtsModel', s.tts.openaiModel)
  setVal('cfg-openaiTtsVoice', s.tts.openaiVoice)
  setVal('cfg-mimoTtsBaseUrl', s.tts.mimoBaseUrl ?? '')
  setVal('cfg-mimoTtsModel', s.tts.mimoModel ?? '')
  setVal('cfg-mimoTtsVoice', s.tts.mimoVoice ?? '')
  setVal('cfg-kokoroPrecision', s.tts.kokoroPrecision ?? 'int8')
  setVal('cfg-ttsLocalModelDir', s.tts.localModelDir ?? '')
  setVal('cfg-localTtsVoice', s.tts.engine === 'vits' || s.tts.engine === 'kokoro' ? s.tts.voice : '')

  setVal('cfg-workspaceRoot', s.agent.workspaceRoot)
  setCheck('cfg-autoSubmit', s.voice.autoSubmit)
  setVal('cfg-autoSubmitDelayMs', s.voice.autoSubmitDelayMs ?? 800)
  setCheck('cfg-confirmDangerous', s.agent.confirmDangerous)
  setVal('cfg-commandTimeoutSec', s.agent.commandTimeoutMs ? Math.round(Number(s.agent.commandTimeoutMs) / 1000) : 30)
  for (const def of Object.values(KEY_FIELD_DEF)) qs<HTMLInputElement>(def.inputId).value = ''
  updateKeyMaskUI()
  updateConditionalSettingsGroups()
}

async function openSettings(): Promise<void> {
  try {
    const view = await api('/api/settings') as unknown as { settings: JsonMap; secrets: Record<string, { configured: boolean; mask: string }> }
    state.settingsView = view
    pendingKeyChanges.clear()
    fillSettingsForm(view)
    qs('settingsDrawer').classList.remove('hidden')
    void loadModelStatus()
  } catch {
    showToast('读取设置失败，请确认本地服务与令牌正常')
  }
}

function assignPath(target: JsonMap, top: string, field: string, value: unknown): void {
  const obj = (target[top] as JsonMap) || {}
  obj[field] = value
  target[top] = obj
}

async function saveSettings(): Promise<void> {
  const patch: JsonMap = {}
  const put = (top: string, field: string, value: unknown): void => assignPath(patch, top, field, value)

  put('llm', 'baseUrl', getVal('cfg-llmBaseUrl').trim())
  put('llm', 'model', getVal('cfg-llmModel').trim())
  put('llm', 'maxSteps', Number(getVal('cfg-maxSteps')))
  put('llm', 'loadProfile', getVal('cfg-loadProfile') === 'true')
  put('llm', 'systemPromptExtra', getVal('cfg-extraPrompt'))

  put('asr', 'backend', getVal('cfg-asrBackend'))
  put('asr', 'localLanguage', getVal('cfg-localLang'))
  put('asr', 'modelHost', getVal('cfg-modelHost'))
  put('asr', 'useSenseVoice', getCheck('cfg-useSenseVoice'))
  put('asr', 'senseITN', getCheck('cfg-senseITN'))
  put('asr', 'localModelDir', getVal('cfg-localModelDir').trim())
  put('asr', 'localEncoderPath', getVal('cfg-localEncoderPath').trim())
  put('asr', 'localDecoderPath', getVal('cfg-localDecoderPath').trim())
  put('asr', 'localJoinerPath', getVal('cfg-localJoinerPath').trim())
  put('asr', 'localTokensPath', getVal('cfg-localTokensPath').trim())
  put('asr', 'vadModelPath', getVal('cfg-vadModelPath').trim())
  put('asr', 'senseModelPath', getVal('cfg-senseModelPath').trim())
  put('asr', 'senseTokensPath', getVal('cfg-senseTokensPath').trim())
  put('asr', 'whisperModel', getVal('cfg-whisperModel'))
  put('asr', 'whisperModelPath', getVal('cfg-whisperModelPath').trim())
  put('asr', 'whisperAcceleration', getVal('cfg-whisperAcceleration'))
  put('asr', 'whisperPrompt', getVal('cfg-whisperPrompt').trim())
  put('asr', 'openaiEndpoint', getVal('cfg-asrOpenaiEndpoint').trim())
  put('asr', 'openaiModel', getVal('cfg-asrOpenaiModel').trim())
  put('asr', 'dashscopeHost', getVal('cfg-dashscopeHost').trim())
  put('asr', 'dashscopeModel', getVal('cfg-dashscopeModel').trim())
  put('asr', 'mimoModel', getVal('cfg-mimoModel').trim())
  put('asr', 'deepgramEndpoint', getVal('cfg-deepgramEndpoint').trim())
  put('asr', 'deepgramModel', getVal('cfg-deepgramModel').trim())
  put('asr', 'tencentAppId', getVal('cfg-tencentAppId').trim())
  put('asr', 'tencentEngineType', getVal('cfg-tencentEngineType').trim())
  put('asr', 'volcengineResourceId', getVal('cfg-volcengineResourceId').trim())
  put('asr', 'silenceMs', Number(getVal('cfg-silenceMs')))
  put('asr', 'replacementsText', getVal('cfg-replacements'))

  put('polish', 'enabled', getCheck('cfg-polishEnabled'))
  put('polish', 'baseUrl', getVal('cfg-polishBaseUrl').trim())
  put('polish', 'model', getVal('cfg-polishModel').trim())

  put('tts', 'enabled', getCheck('cfg-ttsEnabled'))
  const ttsEngine = getVal('cfg-ttsEngine')
  put('tts', 'engine', ttsEngine)
  put('tts', 'voice', ttsEngine === 'vits' || ttsEngine === 'kokoro' ? getVal('cfg-localTtsVoice').trim() : getVal('cfg-ttsVoice').trim())
  put('tts', 'rate', Number(getVal('cfg-ttsRate')))
  put('tts', 'openaiPreset', getVal('cfg-openaiTtsPreset'))
  put('tts', 'openaiBaseUrl', getVal('cfg-openaiTtsBaseUrl').trim())
  put('tts', 'openaiModel', getVal('cfg-openaiTtsModel').trim())
  put('tts', 'openaiVoice', getVal('cfg-openaiTtsVoice').trim())
  put('tts', 'mimoBaseUrl', getVal('cfg-mimoTtsBaseUrl').trim())
  put('tts', 'mimoModel', getVal('cfg-mimoTtsModel').trim())
  put('tts', 'mimoVoice', getVal('cfg-mimoTtsVoice').trim())
  put('tts', 'kokoroPrecision', getVal('cfg-kokoroPrecision'))
  put('tts', 'localModelDir', getVal('cfg-ttsLocalModelDir').trim())

  put('agent', 'workspaceRoot', getVal('cfg-workspaceRoot').trim())
  put('agent', 'confirmDangerous', getCheck('cfg-confirmDangerous'))
  put('agent', 'commandTimeoutMs', Math.round(Number(getVal('cfg-commandTimeoutSec')) * 1000))

  put('voice', 'autoSubmit', getCheck('cfg-autoSubmit'))
  put('voice', 'autoSubmitDelayMs', Number(getVal('cfg-autoSubmitDelayMs')))

  for (const [name, def] of Object.entries(KEY_FIELD_DEF)) {
    const typed = qs<HTMLInputElement>(def.inputId).value.trim()
    if (typed) put(def.patchPath[0], def.patchPath[1], typed)
    else {
      const pending = pendingKeyChanges.get(name)
      if (pending !== undefined) put(def.patchPath[0], def.patchPath[1], pending)
    }
  }

  try {
    const view = await api('/api/settings', 'POST', patch) as unknown as {
      settings: JsonMap
      secrets: Record<string, { configured: boolean; mask: string }>
      effectiveWorkspaceRoot: string
    }
    state.settingsView = view
    state.backend = String((view.settings.asr as JsonMap).backend)
    state.lang = String((view.settings.asr as JsonMap).localLanguage || 'zh')
    state.autoSubmit = Boolean((view.settings.voice as JsonMap).autoSubmit)
    state.effectiveWorkspaceRoot = view.effectiveWorkspaceRoot
    qs('workspaceTip').textContent = `工作区: ${view.effectiveWorkspaceRoot}`
    pendingKeyChanges.clear()
    fillSettingsForm(view)
    qs('settingsDrawer').classList.add('hidden')
    refreshStatusUI()
    showToast('设置已保存')
  } catch (err) {
    showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

async function loadModelStatus(): Promise<void> {
  try {
    const res = await api('/api/models/status') as { models?: Record<string, { ready: boolean; bytes: number }> }
    const m = res.models
    if (!m) return
    const fmtMb = (b: number): string => (b / 1024 / 1024).toFixed(0) + 'MB'
    const whisperKey = Object.keys(m).find(k => k.startsWith('whisper'))
    const whisperText = whisperKey ? ` · Whisper ${m[whisperKey]?.ready ? '已缓存' : '未下载'}` : ''
    qs('modelStatusLine').textContent =
      `中文 ${m.zh?.ready ? '已缓存(' + fmtMb(m.zh.bytes) + ')' : '未下载'} · VAD ${m.vad?.ready ? '就绪' : '未下载'} · SenseVoice ${m.sense?.ready ? '已缓存' : '未下载'}${whisperText}`
  } catch {
  }
}

async function init(): Promise<void> {
  if (!token) {
    showToast('URL 缺少 ?token= 参数，请从启动窗口复制完整地址打开')
  }
  player.onPlaybackChange = (playing) => {
    state.ttsPlaying = playing
    refreshStatusUI()
  }
  bindUiEvents()
  connectWs()
  try {
    const view = await api('/api/settings') as unknown as {
      settings: JsonMap
      secrets: Record<string, { configured: boolean; mask: string }>
      effectiveWorkspaceRoot: string
    }
    state.settingsView = view
    state.backend = String((view.settings.asr as JsonMap).backend)
    state.lang = String((view.settings.asr as JsonMap).localLanguage || 'zh')
    state.autoSubmit = Boolean((view.settings.voice as JsonMap).autoSubmit)
    state.effectiveWorkspaceRoot = view.effectiveWorkspaceRoot
    qs('workspaceTip').textContent = `工作区: ${view.effectiveWorkspaceRoot}`
    qs('workspaceTip').title = view.effectiveWorkspaceRoot
    fillSettingsForm(view)
    void loadModelStatus()
  } catch {
  }
  refreshStatusUI()
}

void init()
