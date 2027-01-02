import { describe, it, expect } from 'vitest'
import { splitSentences, sanitizeForSpeech, SentenceSegmenter, cleanForSynthesis, splitEmotionBreaks } from '../src/tts/queue.js'
import { resolveTtsOpenAiPreset, vitsSid, kokoroSid } from '../src/tts/engines.js'
import { TtsQueue } from '../src/tts/queue.js'
import type { TtsEngine } from '../src/tts/queue.js'

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

describe('TTS sentence segmentation and speech cleanup', () => {
  it('splits Chinese/English sentences without breaking version numbers', () => {
    const out = splitSentences('版本 1.2.3 已经发布。第二个问题处理好了！Is it ready? Yes.')
    expect(out).toEqual(['版本 1.2.3 已经发布。', '第二个问题处理好了！', 'Is it ready?', 'Yes.'])
  })

  it('handles streaming chunks and flush tail', () => {
    const seg = new SentenceSegmenter({ minLength: 2 })
    expect(seg.push('你好')).toEqual([])
    expect(seg.push('，世界。下一句')).toEqual(['你好，世界。'])
    expect(seg.push('还没结束')).toEqual([])
    expect(seg.flush()).toEqual(['下一句还没结束'])
  })

  it('sanitizeForSpeech strips code blocks, inline code, URLs and markdown', () => {
    const text = '这是 **重点**，参考 https://example.com/very/long/path 文档。\n```js\nconsole.log(1)\n```\n运行 `pnpm build` 即可。'
    const clean = sanitizeForSpeech(text)
    expect(clean).not.toContain('console.log')
    expect(clean).not.toContain('https://')
    expect(clean).not.toContain('**')
    expect(clean).toContain('重点')
    expect(cleanForSynthesis('<laugh>你好</laugh>')).toBe('你好')
    expect(sanitizeForSpeech('你好<break time="500ms"/>世界')).toContain('<break')
  })

  it('splits break tags into timed pause pieces and resolves voice catalogs', () => {
    expect(splitEmotionBreaks('你好<break time="500ms"/>世界<break time="1s">结尾')).toEqual([
      { text: '你好', pauseAfterMs: 500 },
      { text: '世界', pauseAfterMs: 1000 },
      { text: '结尾', pauseAfterMs: 0 },
    ])
    expect(splitEmotionBreaks('前<break 200ms>后')).toEqual([
      { text: '前', pauseAfterMs: 200 },
      { text: '后', pauseAfterMs: 0 },
    ])
    expect(vitsSid('gunian')).toBe(1)
    expect(vitsSid('unknown')).toBe(0)
    expect(kokoroSid('zf_xiaoxiao')).toBe(50)
    expect(kokoroSid('62')).toBe(62)
    expect(kokoroSid('999')).toBe(0)
    expect(resolveTtsOpenAiPreset('siliconflow')?.requiresKey).toBe(true)
    expect(resolveTtsOpenAiPreset('selfhosted-vllm')?.baseUrl).toContain('127.0.0.1')
  })
})

describe('TtsQueue epoch interruption', () => {
  it('discards in-flight and queued audio from cancelled epoch, keeping only new turn audio', async () => {
    const synthesized: string[] = []
    const delivered: Array<{ turnId: string; text: string }> = []
    const fakeEngine: TtsEngine = {
      mime: 'audio/mpeg',
      synthesize: async (text) => {
        synthesized.push(text)
        await sleep(40)
        return Buffer.from(`audio:${text}`)
      },
      interrupt: () => undefined,
      close: async () => undefined,
    }
    const queue = new TtsQueue(fakeEngine, {
      onAudio: (frame) => { delivered.push({ turnId: frame.turnId, text: frame.text }) },
    }, { maxRetries: 0 })

    queue.beginTurn('turn-1')
    queue.enqueue('第一句会被取消')
    queue.enqueue('第二句不该再合成')
    await sleep(10)
    queue.beginTurn('turn-2')
    queue.enqueue('新一轮的回答')
    queue.finishTurn('turn-2')
    await queue.whenIdle('turn-2')
    await sleep(80)

    expect(delivered).toEqual([{ turnId: 'turn-2', text: '新一轮的回答' }])
    expect(synthesized).not.toContain('第二句不该再合成')
    await queue.close()
  })

  it('calls engine.interrupt on cancel and supports retry on transient failure', async () => {
    let interruptCalled = 0
    let attempts = 0
    const audioTexts: string[] = []
    const fakeEngine: TtsEngine = {
      mime: 'audio/mpeg',
      synthesize: async (text) => {
        attempts++
        if (attempts === 1) throw new Error('transient network error')
        return Buffer.from('ok')
      },
      interrupt: () => { interruptCalled += 1 },
      close: async () => undefined,
    }
    const queue = new TtsQueue(fakeEngine, {
      onAudio: (f) => { audioTexts.push(f.text) },
      onError: (e) => { throw new Error('unexpected onError: ' + e.message) },
    }, { maxRetries: 1, retryDelayMs: 10 })
    queue.beginTurn('t1')
    queue.enqueue('重试这句')
    await queue.whenIdle('t1')
    queue.cancel()
    expect(interruptCalled).toBeGreaterThanOrEqual(2)
    expect(audioTexts).toEqual(['重试这句'])
    expect(attempts).toBe(2)
    await queue.close()
  })
})
