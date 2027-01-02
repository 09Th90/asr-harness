#!/usr/bin/env node
/**
 * Offline whole-video transcription with the local SenseVoice model (no cloud ASR / LLM).
 *
 * Pipeline:
 *   ffmpeg decode -> 16 kHz mono f32 PCM
 *   -> Silero VAD (same sherpa-onnx vad model/params as local-child.ts) cuts speech utterances
 *   -> each utterance split into pause-aligned <=8s chunks (splitPcmAtPauses), decoded in
 *      parallel by N dist/asr/sense-worker.mjs worker threads (explicit language, ITN on)
 *   -> normalizeAsrText + splitAsrSentences -> one JSON record per utterance (utterances.jsonl)
 *
 * Resume: every finished utterance is appended to utterances.jsonl; re-run with --resume to skip.
 * Deliverables (SRT / TXT / segmentation report) are produced by scripts/report-segmentation.mjs.
 *
 * Usage:
 *   node scripts/transcribe-video.mjs --video <path> [--lang ko] [--out-dir <dir>]
 *        [--limit-seconds N] [--workers 4] [--resume] [--silence-gap 0.8] [--max-utterance 28]
 */
import { spawn } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, dirname, basename, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import sherpa_onnx from 'sherpa-onnx'
import { splitPcmAtPauses } from '../dist/asr/chunks.mjs'
import { normalizeAsrText, splitAsrSentences } from '../dist/asr/sentences.mjs'
import * as modelDownload from '../dist/scripts/model-download.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SAMPLE_RATE = 16_000
const sleep = ms => new Promise(r => setTimeout(r, ms))

const argv = process.argv.slice(2)
function arg(name, def = '') {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def
}
function slugify(videoPath) {
  const stem = basename(videoPath, extname(videoPath))
  const ascii = stem.replace(/[^A-Za-z0-9가-힣]+/g, '-').replace(/^-+|-+$/g, '')
  return ascii.slice(0, 48) || 'video'
}
const video = arg('video')
if (!video || !existsSync(video)) {
  console.error('Missing --video <path> (file not found)')
  process.exit(2)
}
const lang = arg('lang', 'ko')
const limitSec = Math.max(0, Number(arg('limit-seconds', '0')) || 0)
const resume = argv.includes('--resume')
const silenceGapSec = Math.max(0.3, Number(arg('silence-gap', '0.8')) || 0.8)
const maxUttSec = Math.max(8, Number(arg('max-utterance', '28')) || 28)
const cpuCount = os.availableParallelism?.() ?? os.cpus().length
const workers = Math.max(1, Number(arg('workers', '0')) || Math.min(4, Math.max(1, cpuCount - 2)))
const outDir = resolve(arg('out-dir', join(root, 'out', 'transcribe', slugify(video))))
const workerPath = join(root, 'dist', 'asr', 'sense-worker.mjs')
const cacheDir = join(root, 'models')

function findFfmpeg() {
  return existsSync('D:\\ffmpeg\\bin\\ffmpeg.exe') ? 'D:\\ffmpeg\\bin\\ffmpeg.exe' : 'ffmpeg'
}
const joiner = lang === 'en' || lang === 'ko' ? ' ' : ''

// ---------- 1) decode audio ----------
function extractPcm(videoPath, limit) {
  return new Promise((resolveP, rejectP) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-i', videoPath]
    if (limit > 0) args.push('-t', String(limit))
    args.push('-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', 'pipe:1')
    const ff = spawn(findFfmpeg(), args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []
    let bytes = 0
    let nextLog = 60
    let stderr = ''
    ff.stdout.on('data', (buf) => {
      chunks.push(buf)
      bytes += buf.length
      const sec = bytes / (SAMPLE_RATE * 4)
      if (sec >= nextLog) {
        console.log(`[decode] ${sec.toFixed(1)}s extracted`)
        nextLog += 60
      }
    })
    ff.stderr.on('data', (d) => { stderr += d.toString() })
    ff.on('error', (err) => rejectP(new Error(`ffmpeg spawn failed: ${err.message}`)))
    ff.on('exit', (code) => {
      if (code !== 0) return rejectP(new Error(`ffmpeg exited ${code}: ${stderr.slice(-800)}`))
      const raw = Buffer.concat(chunks)
      const aligned = new Uint8Array(raw.byteLength - (raw.byteLength % 4))
      aligned.set(raw.subarray(0, aligned.byteLength))
      const pcm = new Float32Array(aligned.buffer, 0, aligned.byteLength / 4)
      resolveP(pcm)
    })
  })
}

// ---------- 2) VAD speech utterance segmentation ----------
function segmentSpeech(pcm, vadModel, opts) {
  const vad = sherpa_onnx.createVad({
    sileroVad: {
      model: vadModel,
      threshold: 0.5,
      minSilenceDuration: opts.silenceGapSec,
      minSpeechDuration: 0.25,
      maxSpeechDuration: opts.maxUttSec,
      windowSize: 512,
    },
    sampleRate: SAMPLE_RATE,
    numThreads: 1,
    provider: 'cpu',
    debug: 0,
    bufferSizeInSeconds: 60,
  })
  const raw = []
  const drain = () => {
    let guard = 0
    while (!vad.isEmpty()) {
      const seg = vad.front()
      raw.push({ start: Number(seg.start), end: Number(seg.start) + seg.samples.length })
      vad.pop()
      if (++guard > 100_000) break
    }
  }
  const W = 512
  const windows = Math.floor(pcm.length / W)
  const t0 = Date.now()
  let nextLog = 300
  for (let w = 0; w < windows; w++) {
    const off = w * W
    vad.acceptWaveform(pcm.subarray(off, off + W))
    drain()
    const sec = off / SAMPLE_RATE
    if (sec >= nextLog) {
      console.log(`[vad] ${sec.toFixed(0)}s scanned, ${raw.length} speech spans (${((Date.now() - t0) / 1000).toFixed(1)}s elapsed)`)
      nextLog += 300
    }
  }
  const rem = pcm.length - windows * W
  if (rem > 0) {
    const pad = new Float32Array(W)
    pad.set(pcm.subarray(windows * W))
    vad.acceptWaveform(pad)
    drain()
  }
  vad.flush()
  drain()
  try { vad.free() } catch { /* ignore */ }
  const clamped = []
  for (const s of raw) {
    const start = Math.max(0, Math.min(pcm.length, Math.floor(s.start)))
    const end = Math.max(start, Math.min(pcm.length, Math.floor(s.end)))
    if (end - start >= Math.round(0.15 * SAMPLE_RATE)) clamped.push({ start, end })
  }
  clamped.sort((a, b) => a.start - b.start)
  // merge accidental overlaps or sub-150ms gaps
  const merged = []
  for (const s of clamped) {
    const prev = merged[merged.length - 1]
    if (prev && s.start - prev.end < Math.round(0.15 * SAMPLE_RATE) && s.end - prev.end <= maxUttSec * SAMPLE_RATE) {
      prev.end = Math.max(prev.end, s.end)
    } else {
      merged.push({ ...s })
    }
  }
  return merged
}

// ---------- 3) SenseVoice worker pool ----------
class SensePool {
  constructor(wp, workerData, size) {
    this.wp = wp
    this.workerData = workerData
    this.size = size
    this.slots = []
    this.queue = []
    this.closed = false
    this.nextId = 1
  }

  async start() {
    for (let i = 0; i < this.size; i++) this.#spawn()
    const timeout = sleep(120_000).then(() => { throw new Error('SenseVoice worker init timeout (120s)') })
    await Promise.race([Promise.all(this.slots.map(s => s.ready)), timeout])
  }

  #spawn() {
    const slot = { worker: null, busy: false, current: null, exited: false }
    slot.ready = new Promise((res, rej) => { slot.resolveReady = res; slot.rejectReady = rej })
    slot.ready.catch(() => undefined)
    const w = new Worker(this.wp, { workerData: this.workerData })
    slot.worker = w
    const pingId = this.nextId++
    w.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.id === pingId) {
        if (msg.ok) slot.resolveReady()
        else slot.rejectReady(new Error(msg.error || 'SenseVoice worker init failed'))
        return
      }
      if (!slot.current || msg.id !== slot.current.id) return
      if (msg.ok) {
        const cur = slot.current
        slot.current = null
        slot.busy = false
        cur.resolve(String(msg.text || ''))
        this.#pump()
      } else {
        // A WASM trap can poison the worker recognizer: recycle the worker thread.
        this.#failSlot(slot, new Error(msg.error || 'SenseVoice decode failed'))
      }
    })
    w.on('error', (err) => this.#failSlot(slot, err))
    w.on('exit', (code) => {
      if (!slot.exited) this.#failSlot(slot, new Error(`SenseVoice worker exited (code=${code})`))
    })
    w.postMessage({ id: pingId, op: 'ping' })
    this.slots.push(slot)
  }

  #failSlot(slot, err) {
    if (slot.exited) return
    slot.exited = true
    const cur = slot.current
    slot.current = null
    slot.busy = false
    if (cur) cur.reject(err)
    slot.rejectReady(err)
    const idx = this.slots.indexOf(slot)
    if (idx >= 0) this.slots.splice(idx, 1)
    try { slot.worker.terminate().catch(() => undefined) } catch { /* ignore */ }
    if (!this.closed) {
      try { this.#spawn() } catch { /* ignore */ }
      this.#pump()
    }
  }

  decode(samples) {
    if (this.closed) return Promise.reject(new Error('SensePool closed'))
    return new Promise((resolveP, rejectP) => {
      this.queue.push({ samples, resolve: resolveP, reject: rejectP })
      this.#pump()
    })
  }

  #pump() {
    while (this.queue.length > 0) {
      const slot = this.slots.find(s => !s.exited && !s.busy && s.worker)
      if (!slot) return
      const task = this.queue.shift()
      const id = this.nextId++
      slot.busy = true
      slot.current = { id, resolve: task.resolve, reject: task.reject }
      slot.worker.postMessage({ id, samples: task.samples })
    }
  }

  close() {
    this.closed = true
    for (const t of this.queue) t.reject(new Error('SensePool closed'))
    this.queue = []
    for (const slot of this.slots) {
      slot.exited = true
      const cur = slot.current
      slot.current = null
      if (cur) cur.reject(new Error('SensePool closed'))
      try { slot.worker.terminate().catch(() => undefined) } catch { /* ignore */ }
    }
    this.slots = []
  }
}

async function decodeRetry(pool, samples, attempts = 3) {
  let lastErr
  for (let a = 0; a < attempts; a++) {
    try {
      return await pool.decode(samples)
    } catch (err) {
      lastErr = err
      await sleep(200 * (a + 1))
    }
  }
  throw lastErr
}

// ---------- 4) main ----------
async function main() {
  await mkdir(outDir, { recursive: true })
  const metaPath = join(outDir, 'meta.json')
  const outFile = join(outDir, 'utterances.jsonl')

  const [vadPaths, sensePaths] = await Promise.all([
    modelDownload.ensureModel('vad', { cacheDir, preferredHost: modelDownload.HOST_FALLBACK }),
    modelDownload.ensureModel('sense', { cacheDir, preferredHost: modelDownload.HOST_FALLBACK }),
  ])
  console.log(`[setup] lang=${lang} workers=${workers} outDir=${outDir}`)
  console.log(`[setup] vad=${vadPaths.vadModel}`)
  console.log(`[setup] sense=${sensePaths.model}`)

  console.log('[decode] extracting 16k mono PCM via ffmpeg...')
  const pcm = await extractPcm(video, limitSec)
  const audioSec = pcm.length / SAMPLE_RATE
  console.log(`[decode] ready: ${audioSec.toFixed(1)}s audio (${(pcm.length * 4 / 1048576).toFixed(0)} MB PCM)`)

  console.log('[vad] detecting speech utterances...')
  const utts = segmentSpeech(pcm, vadPaths.vadModel, { silenceGapSec, maxUttSec })
  const speechSec = utts.reduce((n, u) => n + (u.end - u.start), 0) / SAMPLE_RATE
  console.log(`[vad] ${utts.length} utterances, speech=${speechSec.toFixed(1)}s (${(speechSec / Math.max(1, audioSec) * 100).toFixed(1)}% coverage)`)
  if (utts.length === 0) throw new Error('VAD found no speech utterances')

  let done = new Set()
  if (resume && existsSync(outFile)) {
    const lines = (await readFile(outFile, 'utf8')).split('\n').filter(Boolean)
    for (const line of lines) {
      try { done.add(JSON.parse(line).startSample) } catch { /* skip broken tail line */ }
    }
    console.log(`[resume] ${done.size} utterances already transcribed, skipping`)
  } else {
    await writeFile(outFile, '')
  }
  await writeFile(metaPath, JSON.stringify({
    video, lang, limitSec, silenceGapSec, maxUttSec, workers,
    audioSec: Number(audioSec.toFixed(3)),
    utteranceCount: utts.length,
    speechSec: Number(speechSec.toFixed(3)),
    model: basename(sensePaths.model),
    generatedAt: new Date().toISOString(),
  }, null, 2))

  const pool = new SensePool(workerPath, {
    model: sensePaths.model,
    tokens: sensePaths.modelTokens,
    itn: true,
    language: lang,
  }, workers)
  await pool.start()
  console.log(`[decode] ${workers} SenseVoice workers ready`)

  let onSigint = false
  process.on('SIGINT', () => {
    if (onSigint) process.exit(130)
    onSigint = true
    console.log('\n[stop] SIGINT received, closing workers (finished utterances are saved; rerun with --resume)')
    pool.close()
    process.exit(130)
  })

  const tStart = Date.now()
  let processed = 0
  let processedSpeech = 0
  let skippedSpeech = 0
  let failedChunks = 0
  let lastLogAt = 0
  for (let i = 0; i < utts.length; i++) {
    const u = utts[i]
    if (done.has(u.start)) {
      skippedSpeech += (u.end - u.start) / SAMPLE_RATE
      continue
    }
    const slice = pcm.subarray(u.start, u.end)
    const chunks = splitPcmAtPauses(slice, { sampleRate: SAMPLE_RATE, maxChunkSec: 8, minChunkSec: 3 })
    const settled = await Promise.allSettled(chunks.map(c => decodeRetry(pool, c)))
    const parts = []
    const errs = []
    for (const r of settled) {
      if (r.status === 'fulfilled') {
        const t = r.value.trim()
        if (t) parts.push(t)
      } else {
        failedChunks += 1
        errs.push(String(r.reason?.message || r.reason).slice(0, 120))
      }
    }
    const rawText = parts.join(joiner)
    const text = normalizeAsrText(rawText, lang)
    const segments = text ? splitAsrSentences(text, lang) : []
    const rec = {
      idx: i,
      startSample: u.start,
      endSample: u.end,
      start: Number((u.start / SAMPLE_RATE).toFixed(3)),
      end: Number((u.end / SAMPLE_RATE).toFixed(3)),
      rawText,
      text,
      segments,
      chunks: chunks.length,
      errors: errs,
    }
    await appendFile(outFile, JSON.stringify(rec) + '\n')
    processed += 1
    processedSpeech += (u.end - u.start) / SAMPLE_RATE
    const now = Date.now()
    if (processed === 1 || processed % 10 === 0 || now - lastLogAt > 15_000 || i === utts.length - 1) {
      lastLogAt = now
      const el = (now - tStart) / 1000
      const speed = processedSpeech / Math.max(0.001, el)
      const remainSpeech = Math.max(0, speechSec - skippedSpeech - processedSpeech)
      const etaMin = remainSpeech / Math.max(0.01, speed) / 60
      console.log(`[${done.size + processed}/${utts.length}] speech ${processedSpeech.toFixed(0)}s / ~${(speechSec - skippedSpeech).toFixed(0)}s | ${speed.toFixed(1)}x realtime | ETA ~${etaMin.toFixed(1)}min | ${JSON.stringify(text.slice(0, 70))}`)
    }
  }
  pool.close()
  console.log(`[done] ${processed} utterances transcribed in ${((Date.now() - tStart) / 1000).toFixed(1)}s (failedChunks=${failedChunks})`)
  console.log(`[done] records: ${outFile}`)
  console.log(`[next] node scripts/report-segmentation.mjs --out-dir "${outDir}"`)
}

main().catch((err) => {
  console.error('[fatal]', err?.stack || err)
  process.exit(1)
})
