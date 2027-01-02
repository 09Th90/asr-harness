import { describe, it, expect } from 'vitest'
import { transcribeOpenAICompatible } from '../src/asr/providers.js'
import { transcribeDashScopeAsr, dashscopeRequestBody, extractDashScopeTranscript, defaultDashScopeEndpoint } from '../src/asr/providers.js'
import { transcribeMimoAsr, mimoEndpoint, mimoRequestBody, extractMimoTranscript } from '../src/asr/providers.js'
import { transcribeDeepgramAsr, deepgramListenUrl, extractDeepgramTranscript } from '../src/asr/providers.js'
import { transcribeTencentCloudRecording, tencentApi3Signature, tencentRecordingRequestBody } from '../src/asr/providers.js'
import { transcribeVolcengineRecording, volcengineAuthHeaders, volcengineRecordingRequestBody } from '../src/asr/providers.js'
import { applyReplacements, compileReplacementPattern } from '../src/config.js'
import { parseReplacementText } from '../src/config.js'
import { cleanChildEnv } from '../src/asr/local.js'
import { isFatalWasmError } from '../src/asr/local.js'
import { redirectHostAllowed, validateModelHost } from '../src/models.js'
import { encodeWavPcm16 } from '../src/asr/audio.js'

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

  it('Deepgram listen URL, token auth and transcript/error parsing', async () => {
    const autoUrl = deepgramListenUrl({ model: 'nova-3', language: 'auto' })
    expect(autoUrl).toContain('detect_language=true')
    expect(autoUrl).not.toContain('&language=')
    expect(deepgramListenUrl({ language: 'ja' })).toContain('language=ja')
    expect(() => deepgramListenUrl({ endpoint: 'http://api.deepgram.com/v1/listen' })).toThrow(/HTTPS/)

    let seenAuth = ''
    const fetchOk = (async (_url: string, init: RequestInit) => {
      seenAuth = String((init.headers as Record<string, string>).Authorization)
      return new Response(JSON.stringify({
        results: { channels: [{ alternatives: [{ transcript: 'Deepgram text' }] }] },
      }), { status: 200 })
    }) as unknown as typeof fetch
    const text = await transcribeDeepgramAsr({
      audio: wav, mimeType: 'audio/wav', language: 'en',
      endpoint: 'https://api.deepgram.com/v1/listen', model: 'nova-3', credential: 'dg-key', signal, fetchImpl: fetchOk,
    })
    expect(text).toBe('Deepgram text')
    expect(seenAuth).toBe('Token dg-key')
    expect(extractDeepgramTranscript({})).toBe('')

    const fetchErr = (async () => new Response(JSON.stringify({ err_msg: 'bad token' }), { status: 401 })) as unknown as typeof fetch
    await expect(transcribeDeepgramAsr({
      audio: wav, mimeType: 'audio/wav', language: 'en',
      endpoint: 'https://api.deepgram.com/v1/listen', model: 'nova-3', credential: 'bad', signal, fetchImpl: fetchErr,
    })).rejects.toThrow(/bad token/)
  })

  it('Tencent Cloud recording request, TC3 signature and polling flow', async () => {
    const body = tencentRecordingRequestBody(wav, '16k_zh') as { EngineModelType: string; DataLen: number }
    expect(body.EngineModelType).toBe('16k_zh')
    expect(body.DataLen).toBe(wav.byteLength)
    const sig = tencentApi3Signature({ body: '{}', secretId: 'AKIDtest', secretKey: 'secret', timestamp: 1700000000 })
    expect(sig).toMatch(/^TC3-HMAC-SHA256 Credential=AKIDtest\/2023-11-14\/asr\/tc3_request/)
    expect(sig).toContain('SignedHeaders=content-type;host')

    const actions: string[] = []
    let call = 0
    const fetchMock = (async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>
      actions.push(headers['X-TC-Action'])
      call += 1
      if (call === 1) return new Response(JSON.stringify({ Response: { Data: { TaskId: 42 } } }), { status: 200 })
      return new Response(JSON.stringify({
        Response: { Data: { Status: 2, ResultDetail: [{ FinalSentence: '腾讯' }, { FinalSentence: '识别' }] } },
      }), { status: 200 })
    }) as unknown as typeof fetch
    const text = await transcribeTencentCloudRecording({
      audio: wav, engineType: '16k_zh', appId: 'app', secretId: 'AKIDtest', secretKey: 'secret', signal, fetchImpl: fetchMock,
    })
    expect(text).toBe('腾讯识别')
    expect(actions).toEqual(['CreateRecTask', 'DescribeTaskStatus'])

    await expect(transcribeTencentCloudRecording({
      audio: wav, engineType: '16k_zh', appId: '', secretId: '', secretKey: '', signal, fetchImpl: fetchMock,
    })).rejects.toThrow(/AppId/)
  })

  it('Volcengine recording submit/query headers and result parsing', async () => {
    const rb = volcengineRecordingRequestBody(wav, 'ja') as { audio: { language?: string }; request: { result_type: string } }
    expect(rb.audio.language).toBe('ja')
    expect(rb.request.result_type).toBe('full')
    const headers = volcengineAuthHeaders('vk', 'res-id', 'req-1')
    expect(headers['X-Api-Key']).toBe('vk')
    expect(headers['X-Api-Resource-Id']).toBe('res-id')

    let call = 0
    const fetchMock = (async () => {
      call += 1
      if (call === 1) return new Response('', { status: 200, headers: { 'X-Api-Status-Code': '20000000' } })
      return new Response(JSON.stringify({ result: { text: '火山识别' } }), { status: 200, headers: { 'X-Api-Status-Code': '20000000' } })
    }) as unknown as typeof fetch
    const text = await transcribeVolcengineRecording({
      audio: wav, language: 'zh', resourceId: 'volc.seedasr.auc', credential: 'vk', signal, fetchImpl: fetchMock,
    })
    expect(text).toBe('火山识别')
    expect(call).toBe(2)
    await expect(transcribeVolcengineRecording({
      audio: wav, language: 'zh', resourceId: 'r', credential: '', signal, fetchImpl: fetchMock,
    })).rejects.toThrow(/API key/)
  })
})

describe('ASR replacement dictionary & child env hygiene', () => {
  it('applies case-insensitive Latin and whitespace-tolerant replacements with word boundaries', () => {
    const rules = parseReplacementText('warframe | 沃夫雷姆 => Warframe\n# 注释行跳过\nphigros => Phigros')
    const out = applyReplacements('I played warframe and WAR FRAME, plus phigros, not warframes.', rules)
    expect(out).toContain('I played Warframe')
    expect(out).toContain('Warframe')
    expect(out).toContain('Phigros')
    expect(out).toContain('warframes')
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
