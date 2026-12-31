import { describe, it, expect } from 'vitest'
import { transcribeOpenAICompatible } from '../src/asr/openai-compat.js'
import { transcribeDashScopeAsr, dashscopeRequestBody, extractDashScopeTranscript, defaultDashScopeEndpoint } from '../src/asr/dashscope.js'
import { transcribeMimoAsr, mimoEndpoint, mimoRequestBody, extractMimoTranscript } from '../src/asr/mimo.js'
import { applyReplacements, compileReplacementPattern } from '../src/asr/replacements.js'
import { parseReplacementText } from '../src/config.js'
import { cleanChildEnv } from '../src/asr/local-client.js'
import { isFatalWasmError } from '../src/asr/local-protocol.js'
import { redirectHostAllowed, validateModelHost } from '../src/asr/model-download.js'
import { encodeWavPcm16 } from '../src/asr/wav.js'

const wav = encodeWavPcm16(new Float32Array(1600).fill(0.01), 16000)
const signal = new AbortController().signal

describe('cloud ASR adapters with mocked fetch', () => {
  it('OpenAI-compatible multipart request + transcript and HTTP error branch', async () => {
    let seenUrl = ''
    let seenAuth = ''
    let seenForm: FormData | null = null
    const fetchOk = (async (url: string, init: RequestInit) => {
      seenUrl = String(url)
      seenAuth = String((init.headers as Record<string, string>).Authorization)
      seenForm = init.body as FormData
      return new Response(JSON.stringify({ text: '你好世界' }), { status: 200 })
    }) as unknown as typeof fetch

    const text = await transcribeOpenAICompatible({
      audio: wav, mimeType: 'audio/wav', language: 'zh-CN',
      endpoint: 'https://api.siliconflow.cn/v1/audio/transcriptions',
      model: 'FunAudioLLM/SenseVoiceSmall', credential: 'sk-test', signal, fetchImpl: fetchOk,
    })
    expect(text).toBe('你好世界')
    expect(seenUrl).toBe('https://api.siliconflow.cn/v1/audio/transcriptions')
    expect(seenAuth).toBe('Bearer sk-test')
    expect(seenForm!.get('model')).toBe('FunAudioLLM/SenseVoiceSmall')
    expect(seenForm!.get('language')).toBe('zh')
    expect(seenForm!.get('file')).toBeInstanceOf(Blob)

    // Key on plain HTTP endpoint must be rejected to prevent key leakage.
    await expect(transcribeOpenAICompatible({
      audio: wav, mimeType: 'audio/wav', language: 'auto',
      endpoint: 'http://insecure.example.com/asr', model: 'm', credential: 'sk-test', signal, fetchImpl: fetchOk,
    })).rejects.toThrow(/HTTPS/)

    const fetchErr = (async () => new Response(JSON.stringify({ error: { message: 'bad model' } }), { status: 400 })) as unknown as typeof fetch
    await expect(transcribeOpenAICompatible({
      audio: wav, mimeType: 'audio/wav', language: 'auto',
      endpoint: 'https://api.openai.com/v1/audio/transcriptions', model: 'bad', credential: 'sk-test', signal, fetchImpl: fetchErr,
    })).rejects.toThrow()
  })

  it('DashScope sync ASR request body and response/error branches', async () => {
    const body = dashscopeRequestBody('qwen3-asr-flash', 'data:audio/wav;base64,AAAA', 'audio/wav', 'zh-CN') as Record<string, unknown>
    expect(body.model).toBe('qwen3-asr-flash')
    expect(body.parameters).toEqual({ asr_options: { language: 'zh' } })

    const endpoint = defaultDashScopeEndpoint()
    expect(endpoint).toContain('/api/v1/services/aigc/multimodal-generation/generation')

    const fetchOk = (async (_url: string, init: RequestInit) => {
      const parsedBody = JSON.parse(String(init.body))
      expect(parsedBody.model).toBeTruthy()
      return new Response(JSON.stringify({ output: { choices: [{ message: { content: [{ text: '百炼识别文本' }] } }] } }), { status: 200 })
    }) as unknown as typeof fetch
    const text = await transcribeDashScopeAsr({
      audio: wav, mimeType: 'audio/wav', language: 'zh',
      endpoint, model: 'qwen3-asr-flash', credential: 'sk-bailian', signal, fetchImpl: fetchOk,
    })
    expect(text).toBe('百炼识别文本')
    expect(extractDashScopeTranscript({ output: { text: '直接文本' } })).toBe('直接文本')

    const fetchErr = (async () => new Response(JSON.stringify({ code: 'InvalidApiKey', message: 'bad key' }), { status: 401 })) as unknown as typeof fetch
    await expect(transcribeDashScopeAsr({
      audio: wav, mimeType: 'audio/wav', language: 'zh',
      endpoint, model: 'qwen3-asr-flash', credential: 'wrong', signal, fetchImpl: fetchErr,
    })).rejects.toThrow(/InvalidApiKey/)
  })

  it('MiMo ASR endpoint selection, request body and error branches', async () => {
    expect(mimoEndpoint('token-plan', 'cn')).toBe('https://token-plan-cn.xiaomimimo.com/v1/chat/completions')
    expect(mimoEndpoint('token-plan', 'sgp')).toContain('sgp')
    const rb = mimoRequestBody('mimo-v2-omni', 'data:audio/wav;base64,AAA', 'audio/wav', 'zh') as { asr_options: { language: string } }
    expect(rb.asr_options.language).toBe('zh')

    const fetchOk = (async () => new Response(JSON.stringify({ choices: [{ message: { content: '小米识别成功' } }] }), { status: 200 })) as unknown as typeof fetch
    const text = await transcribeMimoAsr({
      audio: wav, mimeType: 'audio/wav', language: 'zh',
      endpoint: mimoEndpoint('token-plan', 'cn'), model: 'mimo-v2-omni', credential: 'key', signal, fetchImpl: fetchOk,
    })
    expect(text).toBe('小米识别成功')
    expect(() => extractMimoTranscript({ error: { message: 'denied' } })).toThrow('denied')
  })
})

describe('ASR replacement dictionary & child env hygiene', () => {
  it('applies case-insensitive Latin and whitespace-tolerant replacements with word boundaries', () => {
    const rules = parseReplacementText('warframe | 沃夫雷姆 => Warframe\n# 注释行跳过\nphigros => Phigros')
    const out = applyReplacements('I played warframe and WAR FRAME, plus phigros, not warframes.', rules)
    expect(out).toContain('I played Warframe')
    expect(out).toContain('Warframe') // WAR FRAME merged by optional space
    expect(out).toContain('Phigros')
    expect(out).toContain('warframes') // \b boundary keeps plural untouched
    expect(compileReplacementPattern('')).toBeNull()
  })

  it('child process env whitelist never passes API keys or tokens', () => {
    process.env.LEAK_TEST_API_KEY = 'sk-should-never-reach-child'
    process.env.LEAK_TEST_TOKEN = 'tok-should-never-reach-child'
    try {
      const env = cleanChildEnv()
      expect(env.LEAK_TEST_API_KEY).toBeUndefined()
      expect(env.LEAK_TEST_TOKEN).toBeUndefined()
      expect(Object.keys(env).every(k => !k.includes('API_KEY') && !k.includes('TOKEN'))).toBe(true)
    } finally {
      delete process.env.LEAK_TEST_API_KEY
      delete process.env.LEAK_TEST_TOKEN
    }
  })

  it('classifies fatal WASM traps separately from ordinary ASR errors', () => {
    expect(isFatalWasmError('memory access out of bounds')).toBe(true)
    expect(isFatalWasmError('RuntimeError: unreachable')).toBe(true)
    expect(isFatalWasmError('Aborted(OOM)')).toBe(true)
    expect(isFatalWasmError('102543672')).toBe(true)
    expect(isFatalWasmError('SenseVoice decode failed')).toBe(false)
    expect(isFatalWasmError('ASR not initialized')).toBe(false)
  })

  it('model download redirect/host whitelist rejects untrusted domains and non-https', () => {
    expect(redirectHostAllowed('https://huggingface.co/a/b')).toBe(true)
    expect(redirectHostAllowed('https://us.aws.cdn.hf.co/x/y')).toBe(true)
    expect(redirectHostAllowed('https://hf-mirror.com/repo')).toBe(true)
    expect(redirectHostAllowed('https://evil.example.com/repo')).toBe(false)
    expect(redirectHostAllowed('http://huggingface.co/repo')).toBe(false)
    expect(validateModelHost('ftp://huggingface.co', false)).toBeNull()
  })
})
