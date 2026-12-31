#!/usr/bin/env node
/**
 * Real-video ASR evaluation through the real compiled server over WebSocket (fake browser mic).
 *
 *  ffmpeg extract 16k mono f32le -> start dist/index.js (isolated data dir, autoSubmit off)
 *  -> WS start_listening -> stream 100ms PCM chunks at 1x real-time -> collect asr_partial/asr_final
 *  -> score against an optional reference SRT (CER/WER) + segmentation bounds.
 *
 * Usage:
 *   node scripts/eval-video-asr.mjs --video <path> --lang ko|en|ja|zh --start 0 --duration 40 \
 *        [--srt <path>] [--label name]
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sleep = ms => new Promise(r => setTimeout(r, ms))

function arg(name, def = '') {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def
}
const video = arg('video')
const lang = arg('lang', 'en')
const startSec = Number(arg('start', '0'))
const durationSec = Number(arg('duration', '40'))
const srtPath = arg('srt')
const label = arg('label', `${lang}-${startSec}s`)
if (!video || !existsSync(video)) {
  console.error('Missing --video path (or file not found):', video)
  process.exit(2)
}

const SOFT_LIMIT = { zh: 28, ja: 26, ko: 44, en: 90 }
const HARD_LIMIT = { zh: 36, ja: 34, ko: 57, en: 117 }
const softLimit = SOFT_LIMIT[lang] ?? 44
const hardLimit = HARD_LIMIT[lang] ?? 57

function findFfmpeg() {
  if (existsSync('D:\\ffmpeg\\bin\\ffmpeg.exe')) return 'D:\\ffmpeg\\bin\\ffmpeg.exe'
  return 'ffmpeg'
}

// ---------- reference SRT helpers ----------
function parseSrt(text) {
  const out = []
  const blocks = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.trim().split('\n')
    const ti = lines.findIndex(l => l.includes('-->'))
    if (ti < 0) continue
    const m = /(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/.exec(lines[ti])
    if (!m) continue
    const t1 = +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000
    const t2 = +m[5] * 3600 + +m[6] * 60 + +m[7] + +m[8] / 1000
    const body = lines.slice(ti + 1).join(' ').trim()
    if (body) out.push({ start: t1, end: t2, text: body })
  }
  return out
}

// ---------- text normalisation & metrics ----------
function stripForCer(s) {
  return Array.from(String(s || '').toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[^\p{L}\p{N}]/gu, ''))
}
function wordsForWer(s) {
  return String(s || '').toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim().split(/\s+/).filter(Boolean)
}
function editDistance(a, b) {
  const n = a.length, m = b.length
  if (!n) return m
  if (!m) return n
  let prev = new Array(m + 1)
  for (let j = 0; j <= m; j++) prev[j] = j
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1)
    cur[0] = i
    const ai = a[i - 1]
    for (let j = 1; j <= m; j++) {
      const cost = ai === b[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = cur
  }
  return prev[m]
}

const tmpDir = await mkdtemp(join(tmpdir(), 'asr-video-eval-'))
const dataDir = join(tmpDir, 'data')
const workspaceDir = join(tmpDir, 'workspace')
let server = null
let ws = null
let serverOut = ''

try {
  await mkdir(dataDir, { recursive: true })
  await mkdir(workspaceDir, { recursive: true })

  // 1) extract audio: 16 kHz mono f32le
  const pcmPath = join(tmpDir, 'audio.f32')
  const ff = spawnSync(findFfmpeg(), [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', String(startSec), '-t', String(durationSec), '-i', video,
    '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', pcmPath,
  ], { encoding: 'utf8', timeout: 120_000 })
  if (ff.status !== 0 || !existsSync(pcmPath)) throw new Error(`ffmpeg extract failed: ${ff.stderr || ff.error?.message}`)
  const raw = await readFile(pcmPath)
  const pcm = new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4))
  if (pcm.length < 16000) throw new Error('extracted audio too short / empty')
  const audioSec = pcm.length / 16000

  // 2) isolated server settings: local ASR + chosen language + autoSubmit off (no LLM call)
  await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
    asr: { backend: 'local', localLanguage: lang, useSenseVoice: true, senseITN: true, silenceMs: 1500 },
    voice: { autoSubmit: false, bargeIn: false },
  }, null, 2))

  // 3) spawn the real server on an ephemeral port
  server = spawn(process.execPath, [join(root, 'dist', 'index.js'), '--no-open'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: '0',
      OPEN_BROWSER: '0',
      TTS_ENABLED: '0',
      ASR_HARNESS_DATA_DIR: dataDir,
      WORKSPACE_ROOT: workspaceDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout.on('data', d => { serverOut += d.toString() })
  server.stderr.on('data', d => { serverOut += d.toString() })
  let url = ''
  const readyDeadline = Date.now() + 25_000
  while (Date.now() < readyDeadline) {
    const m = serverOut.match(/浏览器访问（含本次令牌）:\s*(\S+)/)
    if (m) { url = m[1]; break }
    await sleep(100)
  }
  if (!url) throw new Error(`server not ready:\n${serverOut}`)
  const u = new URL(url)
  const port = u.port
  const token = u.searchParams.get('token')

  // 4) connect WS as fake microphone client
  ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`)
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej) })

  const events = { partials: 0, finals: [], errors: [], errorTimes: [], loading: null, lastEventAt: Date.now(), emptyCount: 0 }
  const partialStats = {
    maxSegLines: 0, maxLineLen: 0, missingSegments: 0, emptyTextWithSegs: 0, maxTextLen: 0,
    partialTimeline: [], // {t, textLen, lines}
  }
  let listeningActive = false
  let ready = false
  let resolveReady
  const readyPromise = new Promise((res, rej) => {
    resolveReady = res
    setTimeout(() => rej(new Error(`local ASR not ready within 45s (errors: ${events.errors.join(' | ') || 'none'}):\n${serverOut}`)), 45_000)
  })

  ws.on('message', (data, isBinary) => {
    if (isBinary) return
    let msg
    try { msg = JSON.parse(data.toString()) } catch { return }
    events.lastEventAt = Date.now()
    if (msg.type === 'asr_partial') {
      if (!msg.text) return
      events.partials += 1
      const segs = Array.isArray(msg.segments) ? msg.segments : []
      partialStats.maxTextLen = Math.max(partialStats.maxTextLen, String(msg.text).length)
      if (segs.length === 0) partialStats.missingSegments += 1
      partialStats.maxSegLines = Math.max(partialStats.maxSegLines, segs.length)
      for (const s of segs) partialStats.maxLineLen = Math.max(partialStats.maxLineLen, Array.from(String(s)).length)
      partialStats.partialTimeline.push({ t: ((Date.now() - streamStartAt) / 1000).toFixed(1), len: String(msg.text).length, lines: segs.length })
    } else if (msg.type === 'asr_final') {
      events.finals.push({ text: String(msg.text || ''), segments: Array.isArray(msg.segments) ? msg.segments.map(String) : [], reason: String(msg.reason || ''), at: Date.now() })
    } else if (msg.type === 'asr_error') {
      events.errors.push(String(msg.message || ''))
      events.errorTimes.push({ rel: Number(((Date.now() - streamStartAt) / 1000).toFixed(1)), message: String(msg.message || '') })
    } else if (msg.type === 'utterance_empty') {
      events.emptyCount = (events.emptyCount || 0) + 1
    } else if (msg.type === 'asr_loading') {
      events.loading = Boolean(msg.loading)
      if (!msg.loading && !ready) { ready = true; resolveReady() }
    } else if (msg.type === 'listening_changed') {
      listeningActive = Boolean(msg.active)
    } else if (msg.type === 'state' && msg.listening) {
      listeningActive = true
    }
  })

  ws.send(JSON.stringify({ type: 'start_listening', mode: 'toggle' }))
  await readyPromise

  // 5) stream audio in 100ms chunks at 1x real-time
  const CHUNK_SAMPLES = 1600 // 100 ms @ 16 kHz
  const streamStartAt = Date.now()
  let sentSamples = 0
  for (let off = 0; off < pcm.length; off += CHUNK_SAMPLES) {
    const slice = pcm.subarray(off, Math.min(off + CHUNK_SAMPLES, pcm.length))
    ws.send(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength))
    sentSamples += slice.length
    const target = streamStartAt + (sentSamples / 16000) * 1000
    const wait = target - Date.now()
    if (wait > 0) await sleep(wait)
  }
  const audioEndAt = Date.now()
  // trailing 2.6s silence so VAD/silence endpoint finalizes the last utterance
  for (let i = 0; i < 26; i++) {
    ws.send(Buffer.alloc(CHUNK_SAMPLES * 4))
    await sleep(100)
  }
  // wait for the silence-endpoint final (SenseVoice chunked decode can take several seconds);
  // a max_length final may already have arrived before the audio ended, so wait for a NEW one.
  const finalsBeforeTail = events.finals.length
  const emptyBeforeTail = events.emptyCount
  const finalDeadline = Date.now() + 40_000
  let sawTailResultAt = 0
  while (Date.now() < finalDeadline) {
    if (!sawTailResultAt && (events.finals.length > finalsBeforeTail || events.emptyCount > emptyBeforeTail)) {
      sawTailResultAt = Date.now()
    }
    if (sawTailResultAt && Date.now() - sawTailResultAt > 1200) break
    await sleep(100)
  }
  const endAt = Date.now()
  try { ws.send(JSON.stringify({ type: 'stop_listening' })) } catch { /* ignore */ }
  await sleep(300)

  const finals = events.finals
  const hypAll = finals.map(f => f.text).join(' ')
  const allSegs = finals.flatMap(f => f.segments)

  // segmentation stats per final
  const finalDetails = finals.map((f, idx) => {
    const segLens = f.segments.map(s => Array.from(s).length)
    const maxSegLen = segLens.length ? Math.max(...segLens) : 0
    const violations = segLens.filter(n => n > hardLimit).length
    return {
      idx: idx + 1,
      reason: f.reason,
      textLen: f.text.length,
      lines: f.segments.length,
      maxLine: maxSegLen,
      violations,
      overSoft: segLens.filter(n => n > softLimit).length,
      latencyAfterSendEndMs: f.at - audioEndAt,
      text: f.text,
      segments: f.segments,
    }
  })

  console.log(`\n================ EVAL ${label} (lang=${lang}) ================`)
  console.log(`video: ${video}`)
  console.log(`window: +${startSec}s .. +${startSec + durationSec}s | extracted audio: ${audioSec.toFixed(1)}s (${pcm.length} samples)`)
  console.log(`partials=${events.partials} finals=${finals.length} errors=${events.errors.length}${events.errors.length ? ' -> ' + events.errors.slice(0, 3).join(' | ') : ''}`)
  if (events.errorTimes.length) {
    console.log(`error timeline (first 5): ${events.errorTimes.slice(0, 5).map(e => `${e.rel}s ${e.message.slice(0, 60)}`).join(' ; ')}`)
  }
  console.log(`partial stats: maxLines=${partialStats.maxSegLines} maxLineLen=${partialStats.maxLineLen} maxTextLen=${partialStats.maxTextLen} missingSegments=${partialStats.missingSegments}`)
  console.log(`final segments: total=${allSegs.length} overSoft(>${softLimit})=${finalDetails.reduce((n, d) => n + d.overSoft, 0)} violations(>${hardLimit})=${finalDetails.reduce((n, d) => n + d.violations, 0)}`)
  console.log(`timing: audioEnd->evalEnd=${((endAt - audioEndAt) / 1000).toFixed(1)}s; per-final latency after audio end (ms)=${finalDetails.map(d => d.latencyAfterSendEndMs).join(', ') || 'n/a'}`)

  for (const d of finalDetails) {
    console.log(`\n--- final #${d.idx} reason=${d.reason} chars=${d.textLen} lines=${d.lines} maxLine=${d.maxLine} violations=${d.violations} latency=${d.latencyAfterSendEndMs}ms ---`)
    d.segments.forEach((s, i) => console.log(`  L${i + 1}(${Array.from(s).length}): ${s}`))
    if (d.text && d.segments.length > 0) {
      const joined = d.segments.join(lang === 'en' || lang === 'ko' ? ' ' : '')
      if (stripForCer(joined).join('') !== stripForCer(d.text).join('')) {
        console.log('  [warn] segments do not cover final text!', JSON.stringify(d.text.slice(0, 120)))
      }
    }
  }

  // reference SRT scoring
  if (srtPath && existsSync(srtPath)) {
    const entries = parseSrt(await readFile(srtPath, 'utf8'))
      .filter(e => e.start >= startSec && e.start < startSec + durationSec)
    const refText = entries.map(e => e.text).join(' ')
    const refChars = stripForCer(refText)
    const hypChars = stripForCer(hypAll)
    const cer = refChars.length ? editDistance(refChars, hypChars) / refChars.length : 0
    const refWords = wordsForWer(refText)
    const hypWords = wordsForWer(hypAll)
    const wer = refWords.length ? editDistance(refWords, hypWords) / refWords.length : 0
    console.log(`\n--- reference SRT (${entries.length} cues in window) ---`)
    console.log(`CER=${(cer * 100).toFixed(1)}% (refChars=${refChars.length}, hypChars=${hypChars.length}, edit=${editDistance(refChars, hypChars)})`)
    console.log(`WER=${(wer * 100).toFixed(1)}% (refWords=${refWords.length}, hypWords=${hypWords.length}, edit=${editDistance(refWords, hypWords)})`)
    console.log(`REF: ${refText.slice(0, 500)}`)
    console.log(`HYP: ${hypAll.slice(0, 500)}`)
  }
} finally {
  try { ws?.close() } catch { /* ignore */ }
  try { if (server && server.exitCode === null) server.kill() } catch { /* ignore */ }
  await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
}
