import { describe, it, expect } from 'vitest'
import {
  normalizeLanguageTag,
  isSenseVoiceRequiredLanguage,
  normalizeAsrText,
  splitAsrSentences,
  joinVoiceText,
} from '../src/asr/sentences.js'
import { splitPcmAtPauses } from '../src/asr/chunks.js'
import { mimoLanguage } from '../src/asr/mimo.js'

describe('ASR language tags and text normalisation', () => {
  it('normalises language tags and flags SenseVoice-required languages', () => {
    expect(normalizeLanguageTag('zh-CN')).toBe('zh')
    expect(normalizeLanguageTag('en-US')).toBe('en')
    expect(normalizeLanguageTag('ja-JP')).toBe('ja')
    expect(normalizeLanguageTag('JP')).toBe('ja')
    expect(normalizeLanguageTag('ko_KR')).toBe('ko')
    expect(normalizeLanguageTag('unknown')).toBe('zh')
    expect(isSenseVoiceRequiredLanguage('ja')).toBe(true)
    expect(isSenseVoiceRequiredLanguage('ko')).toBe(true)
    expect(isSenseVoiceRequiredLanguage('zh')).toBe(false)
    expect(isSenseVoiceRequiredLanguage('en')).toBe(false)
    // Cloud MiMo language hint accepts ja / ko as well.
    expect(mimoLanguage('zh-CN')).toBe('zh')
    expect(mimoLanguage('ja-JP')).toBe('ja')
    expect(mimoLanguage('ko')).toBe('ko')
    expect(mimoLanguage('fr-FR')).toBe('auto')
  })

  it('strips special tokens / event tags, removes spurious CJK spaces and tidies punctuation', () => {
    expect(normalizeAsrText('<|zh|><|NEUTRAL|>你好 世界 [laughter]', 'zh')).toBe('你好世界')
    expect(normalizeAsrText('こんにちは 世界 さん', 'ja')).toBe('こんにちは世界さん')
    expect(normalizeAsrText('Hello   world ,  ok', 'en')).toBe('Hello world, ok')
    expect(normalizeAsrText('ＡＢＣ１２３テスト', 'ja')).toBe('ABC123テスト')
    expect(normalizeAsrText('你好，，世界。。', 'zh')).toBe('你好，世界。')
    // Korean keeps spaces between eojeol but re-attaches split particles / verb endings.
    expect(normalizeAsrText('안녕하세요  세계', 'ko')).toBe('안녕하세요 세계')
    expect(normalizeAsrText('안녕 하 세요 이것 은 한국어 음성 인식 테스트 입니다.', 'ko')).toBe(
      '안녕하세요 이것은 한국어 음성 인식 테스트입니다.',
    )
    expect(normalizeAsrText('단백질은 챙겨 먹 어야 되고 좋 았다', 'ko')).toBe('단백질은 챙겨 먹어야 되고 좋았다')
    // Bare punctuation (SenseVoice breath / laughter noise) carries no speech content.
    expect(normalizeAsrText('!', 'ko')).toBe('')
    expect(normalizeAsrText(' . ', 'ko')).toBe('')
    // Chunk-stitching duplicate endings are dropped instead of being attached twice.
    expect(normalizeAsrText('방식으로 으로 그 실에', 'ko')).toBe('방식으로 그 실에')
    expect(normalizeAsrText('하지 않고 고 먼저', 'ko')).toBe('하지 않고 먼저')
    // Mixed-language audio: Chinese clips inside a Korean transcript lose stitching spaces.
    expect(normalizeAsrText('我们知道 。 即 可 研究', 'ko')).toBe('我们知道。即可研究')
  })
})

describe('context-aware sentence segmentation (zh / en / ja / ko)', () => {
  it('splits Japanese sentences while keeping closing quotes attached', () => {
    const text = '「今日はいい天気ですね。」と言いました。明日も晴れるでしょうか？'
    const segs = splitAsrSentences(text, 'ja')
    expect(segs).toEqual(['「今日はいい天気ですね。」', 'と言いました。', '明日も晴れるでしょうか？'])
  })

  it('splits long unpunctuated Japanese run-on at particles / connectives without cutting mid-token', () => {
    const text = '今日は朝から雨が降っていたので家で本を読んでいたのですが午後から急に晴れてきたので友達と公園へ行ってみることにしました'
    const segs = splitAsrSentences(text, 'ja')
    expect(segs.length).toBeGreaterThanOrEqual(3)
    for (const s of segs) expect(s.length).toBeLessThanOrEqual(Math.round(26 * 1.3))
    expect(segs.join('')).toBe(text)
  })

  it('segments a real long Japanese ASR transcript into short caption lines', () => {
    const text = '今日は朝から雨が降っていたので、家で本を読んでいたのですが。午後から急に晴れてきたので、友達と公園へ行ってみることにしました。公園ではたくさんの人が散歩していて、とても気持ちが良かったです。'
    const segs = splitAsrSentences(text, 'ja')
    expect(segs.length).toBeGreaterThanOrEqual(4)
    for (const s of segs) expect(s.length).toBeLessThanOrEqual(Math.round(26 * 1.3))
    expect(segs.join('')).toBe(text)
    for (const s of segs) expect(s).not.toMatch(/^[、。，,]/)
  })

  it('prefers clause commas for long Chinese sentences and keeps each line within max length', () => {
    const text = '今天下午我们去了公园，看到很多人在放风筝，然后又在湖边散了步，最后一起去吃了晚饭，感觉非常开心。'
    const segs = splitAsrSentences(text, 'zh')
    expect(segs.length).toBe(2)
    for (const s of segs) expect(s.length).toBeLessThanOrEqual(28)
    expect(segs.join('')).toBe(text)
  })

  it('splits long Korean sentences at word boundaries (never inside a word)', () => {
    const text = '오늘 날씨가 정말 좋아서 친구들과 함께 공원에 산책하러 갔는데 사람이 많아서 조금 놀랐지만 그래도 기분이 좋았어요'
    const segs = splitAsrSentences(text, 'ko')
    expect(segs.length).toBeGreaterThanOrEqual(2)
    for (const s of segs) expect(s.length).toBeLessThanOrEqual(Math.round(44 * 1.3))
    expect(segs.join(' ')).toBe(text)
  })

  it('does not split English abbreviations or decimals but splits real sentence boundaries', () => {
    const text = 'Mr. Smith went home. He said the price is 3.14 dollars, and then he left.'
    const segs = splitAsrSentences(text, 'en')
    expect(segs).toEqual(['Mr. Smith went home.', 'He said the price is 3.14 dollars, and then he left.'])
  })

  it('splits an over-long English sentence at word boundaries near conjunctions', () => {
    const text = 'We walked through the old town in the morning and then we stopped at a small cafe near the river because the weather was getting colder and we wanted something warm to drink before heading back to the hotel.'
    const segs = splitAsrSentences(text, 'en')
    expect(segs.length).toBeGreaterThanOrEqual(2)
    for (const s of segs) expect(s.length).toBeLessThanOrEqual(Math.round(90 * 1.3))
    expect(segs.join(' ')).toBe(text)
    for (const s of segs) expect(s).not.toMatch(/^\s|\s$/)
  })

  it('folds tiny trailing SenseVoice fragments ("I.", "La.") into the previous caption line', () => {
    expect(splitAsrSentences('I could just watch this, bro. I.', 'en')).toEqual(['I could just watch this, bro. I.'])
    expect(splitAsrSentences('we go back to the slower section. La.', 'en')).toEqual([
      'we go back to the slower section. La.',
    ])
    expect(splitAsrSentences('we go back to the slower section. 너.', 'ko')).toEqual([
      'we go back to the slower section. 너.',
    ])
  })

  it('drops punctuation-only utterances and splits mixed Chinese clauses inside a ko transcript without stray spaces', () => {
    expect(splitAsrSentences('!', 'ko')).toEqual([])
    const zh = '在接下来的版本中，我们仍然将保持每次版本更新都推出新地图的节奏，带大家一步步揭开新地区的全貌，体会当地的风土人情和自然风貌。'
    const segs = splitAsrSentences(zh, 'ko')
    expect(segs.length).toBeGreaterThanOrEqual(2)
    expect(segs.join('')).toBe(zh)
    for (const s of segs) {
      expect(s.startsWith('，')).toBe(false)
      expect(s.length).toBeLessThanOrEqual(Math.round(44 * 1.3))
    }
  })

  it('joins consecutive utterances naturally per language', () => {
    expect(joinVoiceText('今日はいい天気ですね', '明日は雨でしょう', 'ja')).toBe('今日はいい天気ですね。明日は雨でしょう')
    expect(joinVoiceText('你好', '在吗', 'zh')).toBe('你好，在吗')
    expect(joinVoiceText('hello', 'world', 'en')).toBe('hello. world')
    expect(joinVoiceText('안녕하세요', '반갑습니다', 'ko')).toBe('안녕하세요 반갑습니다')
    expect(joinVoiceText('你好。', '在吗', 'zh')).toBe('你好。在吗')
  })
})

describe('pause-aligned audio chunking for long SenseVoice decodes', () => {
  const sr = 16_000
  function buildSpeech(durationSec: number, silences: Array<[number, number]>): Float32Array {
    const pcm = new Float32Array(Math.round(durationSec * sr))
    for (let i = 0; i < pcm.length; i++) {
      const t = i / sr
      if (silences.some(([a, b]) => t >= a && t < b)) { pcm[i] = 0; continue }
      pcm[i] = 0.4 * Math.sin(2 * Math.PI * 220 * t)
    }
    return pcm
  }

  it('returns a single chunk for short audio', () => {
    const pcm = buildSpeech(3, [])
    const chunks = splitPcmAtPauses(pcm, { maxChunkSec: 8, minChunkSec: 3 })
    expect(chunks.length).toBe(1)
    expect(chunks[0]).toBe(pcm)
  })

  it('cuts long audio inside the quietest pause within the search window', () => {
    const pcm = buildSpeech(18, [[5.2, 5.8], [11.5, 12.0]])
    const chunks = splitPcmAtPauses(pcm, { sampleRate: sr, maxChunkSec: 8, minChunkSec: 3 })
    expect(chunks.length).toBe(3)
    let total = 0
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(8 * sr)
      total += c.length
    }
    expect(total).toBe(pcm.length)
    const cut1 = chunks[0].length
    const cut2 = cut1 + chunks[1].length
    expect(cut1).toBeGreaterThanOrEqual(Math.floor(5.2 * sr))
    expect(cut1).toBeLessThanOrEqual(Math.ceil(5.8 * sr))
    expect(cut2).toBeGreaterThanOrEqual(Math.floor(11.5 * sr))
    expect(cut2).toBeLessThanOrEqual(Math.ceil(12.0 * sr))
  })

  it('handles empty audio and continuous speech without pauses', () => {
    expect(splitPcmAtPauses(new Float32Array(0))).toEqual([])
    const pcm = buildSpeech(17, [])
    const chunks = splitPcmAtPauses(pcm, { sampleRate: sr, maxChunkSec: 8, minChunkSec: 3 })
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    expect(chunks.reduce((n, c) => n + c.length, 0)).toBe(pcm.length)
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(8 * sr)
  })
})
