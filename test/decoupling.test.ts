import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ConfigManager, AppConfig } from '../src/config.js'
import { AsrService, type AsrFinalResult, type AsrServiceOptions } from '../src/asr/service.js'
import { TtsService } from '../src/tts/service.js'
import { VoiceController } from '../src/voice-controller.js'
import type { TtsEngine } from '../src/tts/queue.js'

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function makeConfig(overrides?: { ttsEnabled?: boolean }): AppConfig {
  return {
    llm: {
      baseUrl: 'http://127.0.0.1:9/v1', model: 'mock', temperature: 0.3, maxTokens: 512, maxSteps: 4,
      contextBudgetTokens: 48000, systemPromptExtra: '', loadProfile: false, apiKey: '',
    },
    asr: {
      backend: 'openai', localLanguage: 'en', useSenseVoice: true, senseITN: true, silenceMs: 1500,
      modelHost: 'https://huggingface.co', openaiEndpoint: 'http://127.0.0.1:9/asr', openaiModel: 'mock',
      dashscopeHost: '', dashscopeModel: '', mimoService: 'token-plan', mimoCluster: 'cn', mimoCustomEndpoint: '',
      mimoModel: '', replacementsText: '', openaiApiKey: '', dashscopeApiKey: '', mimoApiKey: '',
      localModelDir: '', localEncoderPath: '', localDecoderPath: '', localJoinerPath: '', localTokensPath: '',
      vadModelPath: '', senseModelPath: '', senseTokensPath: '', whisperModel: 'base', whisperModelPath: '',
      whisperAcceleration: 'default', whisperPrompt: '', deepgramEndpoint: '', deepgramModel: 'nova-3',
      tencentAppId: '', tencentEngineType: '16k_zh', volcengineResourceId: 'volc.seedasr.auc',
      deepgramApiKey: '', tencentSecretId: '', tencentSecretKey: '', volcengineApiKey: '',
    },
    polish: { enabled: false, timeoutMs: 15000, baseUrl: '', model: '', systemPrompt: '', apiKey: '' },
    tts: {
      enabled: overrides?.ttsEnabled ?? true, engine: 'edge', voice: 'v', rate: 1,
      openaiBaseUrl: '', openaiModel: '', openaiVoice: '', openaiApiKey: '', openaiPreset: 'custom',
      mimoBaseUrl: '', mimoModel: '', mimoVoice: '', mimoApiKey: '', kokoroPrecision: 'int8', localModelDir: '',
    },
    agent: { workspaceRoot: root, commandTimeoutMs: 30000, maxToolOutputChars: 16000, confirmDangerous: true },
    voice: { autoSubmit: false, autoSubmitDelayMs: 800, silenceRms: 0.015 },
  }
}

describe('ASR / TTS module independence', () => {
  it('ASR sources never import TTS/agent, and TTS sources never import ASR/agent', () => {
    const forbiddenAsr = /from\s+['"][^'"]*(?:\/tts\/|\.\.\/tts|\.\.\/agent|voice-controller)[^'"]*['"]/
    const forbiddenTts = /from\s+['"][^'"]*(?:\/asr\/|\.\.\/asr|\.\.\/agent|voice-controller)[^'"]*['"]/
    const asrFiles = readdirSync(join(root, 'src', 'asr')).filter(f => f.endsWith('.ts'))
    const ttsFiles = readdirSync(join(root, 'src', 'tts')).filter(f => f.endsWith('.ts'))
    expect(asrFiles.length).toBeGreaterThan(0)
    expect(ttsFiles.length).toBeGreaterThan(0)
    for (const f of asrFiles) {
      const src = readFileSync(join(root, 'src', 'asr', f), 'utf8')
      expect(src, `src/asr/${f} must not import TTS/agent`).not.toMatch(forbiddenAsr)
    }
    for (const f of ttsFiles) {
      const src = readFileSync(join(root, 'src', 'tts', f), 'utf8')
      expect(src, `src/tts/${f} must not import ASR/agent`).not.toMatch(forbiddenTts)
    }
  })

  it('AsrService finalises a transcript on its own without any TTS instance', async () => {
    const cfg = makeConfig()
    const events: string[] = []
    const finals: AsrFinalResult[] = []
    const fakeManager = {
      prepareLocal: async () => undefined,
      refreshRules: () => undefined,
      createLocalSession: async () => { throw new Error('local session should not be used in cloud mode') },
      transcribeCloud: async () => 'hello world',
      closeLocal: async () => undefined,
    }
    const asr = new AsrService({
      projectDir: root,
      modelCacheDir: join(root, 'models'),
      getConfig: () => cfg,
      manager: fakeManager as unknown as AsrServiceOptions['manager'],
      events: {
        onListeningChanged: active => events.push(`listening:${active}`),
        onNotice: msg => events.push(`notice:${msg}`),
        onSpeechActivity: () => events.push('speech'),
        onFinal: result => finals.push(result),
      },
    })
    const owner = Symbol('ws')
    await asr.startListening(owner, 'once')
    const samples = new Float32Array(4800).fill(0.05)
    asr.handleAudio(owner, new Uint8Array(samples.buffer))
    await asr.stopListening()

    expect(finals).toHaveLength(1)
    expect(finals[0]).toMatchObject({ text: 'hello world', mode: 'once', reason: 'mic_stop', lang: 'en' })
    expect(events).toContain('speech')
    expect(events).toContain('listening:true')
    expect(events[events.length - 1]).toBe('listening:false')
    expect(asr.isListening()).toBe(false)
    await asr.close()
  })

  it('TtsService streams sentences, emits idle and cancels without any ASR instance', async () => {
    const cfg = makeConfig()
    const engine: TtsEngine = {
      mime: 'audio/mpeg',
      synthesize: async text => Buffer.from(`audio:${text}`),
      interrupt: () => undefined,
      close: async () => undefined,
    }
    const audio: string[] = []
    const idles: string[] = []
    const cancelled: string[] = []
    const busyStates: boolean[] = []
    const tts = new TtsService({
      getConfig: () => cfg.tts,
      createEngine: () => engine,
      events: {
        onAudio: frame => audio.push(frame.text),
        onIdle: turnId => idles.push(turnId),
        onCancelled: info => cancelled.push(info.reason),
        onStateChanged: busy => busyStates.push(busy),
      },
    })

    expect(tts.beginTurn('t1')).toBe(true)
    tts.appendDelta('t1', '你好。世界！')
    tts.appendDelta('t1', '尾巴')
    tts.finishTurn('t1')
    for (let i = 0; i < 40 && idles.length === 0; i++) await sleep(10)
    expect(audio).toEqual(['你好。', '世界！', '尾巴'])
    expect(idles).toEqual(['t1'])
    expect(tts.isBusy()).toBe(false)
    expect(busyStates).toContain(true)

    tts.beginTurn('t2')
    tts.appendDelta('t2', '会被取消。')
    tts.cancel('manual')
    await sleep(30)
    expect(cancelled).toEqual(['manual'])
    expect(tts.getActiveTurnId()).toBeNull()

    cfg.tts.enabled = false
    expect(tts.beginTurn('t3')).toBe(false)
    tts.appendDelta('t3', '不应合成。')
    await sleep(20)
    expect(audio).toEqual(['你好。', '世界！', '尾巴'])
    await tts.close()
  })
})

describe('VoiceController non-interference', () => {
  it('starting/barging-in ASR or stopping TTS never cancels the other subsystem', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'asr-harness-decouple-'))
    const cfg = makeConfig()
    const config = { get: () => cfg } as unknown as ConfigManager
    const messages: Array<Record<string, unknown>> = []
    const controller = new VoiceController(dir, config, {
      broadcast: msg => messages.push(msg),
      sendToOwner: () => undefined,
    })
    const cancelTtsSpy = vi.spyOn(controller.tts, 'cancel')
    const stopAsrSpy = vi.spyOn(controller.asr, 'stopListening')
    const owner = Symbol('ws')
    try {
      await controller.startListening(owner, 'toggle')
      expect(controller.asr.isListening()).toBe(true)
      expect(cancelTtsSpy).not.toHaveBeenCalled()
      expect(messages.some(m => m.type === 'tts_cancelled')).toBe(false)


      controller.handleBargeIn(owner)
      expect(controller.asr.isListening()).toBe(true)
      expect(cancelTtsSpy).not.toHaveBeenCalled()


      controller.stopTts()
      expect(cancelTtsSpy).toHaveBeenCalledWith('manual')
      expect(stopAsrSpy).not.toHaveBeenCalled()
      expect(controller.asr.isListening()).toBe(true)


      cancelTtsSpy.mockClear()
      controller.stopCurrentTurn()
      expect(cancelTtsSpy).toHaveBeenCalledWith('turn_stopped')
      expect(controller.asr.isListening()).toBe(true)

      await controller.stopListening()
      expect(stopAsrSpy).toHaveBeenCalledTimes(1)
      expect(controller.asr.isListening()).toBe(false)
    } finally {
      await controller.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
