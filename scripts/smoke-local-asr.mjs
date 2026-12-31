#!/usr/bin/env node
/**
 * Real offline local-ASR child-process smoke test:
 *  - forks compiled dist/asr/local-child.mjs over real Node IPC
 *  - synthesizes Chinese speech with Edge TTS -> ffmpeg -> 16kHz mono PCM (or falls back to synthetic PCM)
 *  - streams PCM via `feed`, then runs `final` (streaming zipformer + VAD + optional SenseVoice ITN)
 */
import { fork } from 'node:child_process'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cacheDir = join(root, 'models')
const mod = await import('../dist/scripts/model-download.mjs')

const asrCfg = {
  useSenseVoice: !process.argv.includes('--no-sense'),
}
const paths = {
  zh: await mod.ensureModel('zh', { cacheDir, preferredHost: mod.HOST_FALLBACK }),
  vad: await mod.ensureModel('vad', { cacheDir, preferredHost: mod.HOST_FALLBACK }),
  sense: asrCfg.useSenseVoice ? await mod.ensureModel('sense', { cacheDir, preferredHost: mod.HOST_FALLBACK }) : null,
}

let pcm = null
let usedRealSpeech = false
const phrase = '你好，这是一段本地语音识别测试。'
const tmpDir = await mkdtemp(join(tmpdir(), 'asr-smoke-'))

function findFfmpeg() {
  if (existsSync('D:\\ffmpeg\\bin\\ffmpeg.exe')) return 'D:\\ffmpeg\\bin\\ffmpeg.exe'
  return 'ffmpeg'
}

try {
  try {
    const { MsEdgeTTS, OUTPUT_FORMAT } = await import('msedge-tts')
    const tts = new MsEdgeTTS()
    await tts.setMetadata('zh-CN-XiaoxiaoNeural', OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3)
    const mp3Path = join(tmpDir, 'speech.mp3')
    const pcmPath = join(tmpDir, 'speech.f32')
    const { audioStream } = tts.toStream(phrase)
    const chunks = []
    for await (const c of audioStream) chunks.push(Buffer.from(c))
    await writeFile(mp3Path, Buffer.concat(chunks))
    tts.close()
    const r = spawnSync(findFfmpeg(), ['-y', '-i', mp3Path, '-ar', '16000', '-ac', '1', '-f', 'f32le', pcmPath], { encoding: 'utf8', timeout: 30_000 })
    if (r.status !== 0 || !existsSync(pcmPath)) throw new Error(`ffmpeg failed: ${r.stderr || r.error?.message}`)
    const raw = await readFile(pcmPath)
    pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4)
    usedRealSpeech = true
    console.log(`Generated real speech audio (${(pcm.length / 16000).toFixed(2)}s) via Edge TTS + ffmpeg.`)
  } catch (err) {
    console.log(`Speech synthesis unavailable (${err instanceof Error ? err.message : String(err)}); falling back to synthetic PCM for pipeline-only check.`)
    // 2s synthetic amplitude-modulated signal so VAD sees non-silent energy.
    pcm = new Float32Array(16000 * 2)
    for (let i = 0; i < pcm.length; i++) pcm[i] = 0.1 * Math.sin(2 * Math.PI * 220 * (i / 16000)) * (0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * (i / 16000)))
  }

  const child = fork(join(root, 'dist', 'asr', 'local-child.mjs'), [], {
    execPath: process.execPath,
    stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
  })
  let stderrText = ''
  child.stderr?.on('data', d => { stderrText += d.toString() })
  let nextId = 1
  const pending = new Map()
  child.on('message', (msg) => {
    if (msg && msg.kind === 'reply') {
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      if (msg.ok) p.resolve(msg.data)
      else p.reject(new Error(`${msg.errorCode}: ${msg.errorMessage}`))
    }
  })
  child.on('exit', (code) => {
    for (const [, p] of pending) p.reject(new Error(`child exited early code=${code}\n${stderrText}`))
    pending.clear()
  })
  const rpc = (msg) => new Promise((resolveP, rejectP) => {
    const id = nextId++
    pending.set(id, { resolve: resolveP, reject: rejectP })
    child.send({ ...msg, id })
  })

  try {
    await rpc({
      kind: 'init',
      config: {
        encoder: paths.zh.encoder,
        decoder: paths.zh.decoder,
        joiner: paths.zh.joiner,
        tokens: paths.zh.tokens,
        vadModel: paths.vad.vadModel,
        language: 'zh',
        finalizePadSec: paths.zh.finalizePadSec,
        silenceMs: 1500,
        useSenseVoice: Boolean(paths.sense),
        senseITN: true,
        senseModel: paths.sense?.model,
        senseTokens: paths.sense?.modelTokens,
        senseWorkerPath: join(root, 'dist', 'asr', 'sense-worker.mjs'),
      },
    })
    console.log('Child process initialized (zipformer + Silero VAD' + (paths.sense ? ' + SenseVoice worker' : '') + ').')

    const streamId = 'smoke-stream-1'
    const chunkSize = 3200 // 200ms
    for (let off = 0; off < pcm.length; off += chunkSize) {
      const slice = pcm.subarray(off, Math.min(off + chunkSize, pcm.length))
      const bytes = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength)
      await rpc({ kind: 'feed', streamId, pcmBase64: bytes.toString('base64') })
    }
    const finalRes = await rpc({ kind: 'final', streamId })
    console.log(`Final result: ${JSON.stringify(finalRes)}`)
    await rpc({ kind: 'shutdown' }).catch(() => undefined)
    child.disconnect()
    setTimeout(() => { if (child.exitCode === null) child.kill() }, 2000).unref()

    if (usedRealSpeech && !String(finalRes?.text || '').trim()) {
      throw new Error('Real speech audio produced empty ASR transcript')
    }
    console.log(`LOCAL ASR SMOKE PASS (realSpeech=${usedRealSpeech}).`)
  } catch (err) {
    if (child.exitCode === null) child.kill('SIGKILL')
    throw err
  }
} finally {
  await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
}
