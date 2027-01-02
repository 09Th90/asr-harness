/**
 * Multilingual ASR text normalisation + context-aware sentence segmentation.
 *
 * Design goals:
 *  - zh / en / ja / ko share one deterministic segmenter that never relies on an LLM.
 *  - Japanese / Chinese have no spaces: split at terminal punctuation first, then at
 *    clause punctuation, and finally at context cues (particles, connective suffixes,
 *    conjunctions) before falling back to a length cut.
 *  - English / Korean split at word boundaries (never inside a word), preferring
 *    conjunctions and clause punctuation.
 *  - Every produced caption line is bounded (soft max length) so one long spoken
 *    utterance never collapses into a single oversized subtitle segment.
 */

export type AsrLanguage = 'zh' | 'en' | 'ja' | 'ko'

export const ASR_LANGUAGES: readonly AsrLanguage[] = ['zh', 'en', 'ja', 'ko']

/** Normalise a language tag ("ja-JP", "JP", "ko_KR"...) to one of the four supported codes. */
export function normalizeLanguageTag(raw: unknown): AsrLanguage {
  const code = String(raw ?? '').trim().toLowerCase().split(/[-_]/, 1)[0]
  if (code === 'en' || code === 'english') return 'en'
  if (code === 'ja' || code === 'jp' || code === 'japanese') return 'ja'
  if (code === 'ko' || code === 'kr' || code === 'korean') return 'ko'
  return 'zh'
}

/** Japanese / Korean have no local streaming zipformer: they rely on SenseVoice. */
export function isSenseVoiceRequiredLanguage(lang: AsrLanguage): boolean {
  return lang === 'ja' || lang === 'ko'
}

const SPECIAL_TOKEN_RE = /<\|[^|>]*\|>/g
const EVENT_TOKEN_RE =
  /\[(?:laughter|breath|applause|music|sigh|laugh|noise|cough|sneeze|sob|babbling|background noise|static noise|moan|yawn|gasp|clapping|dance music|sad|happy|angry|neutral|speech)\]/gi

const CJK_CHAR = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー々〻'

/**
 * SenseVoice Korean output tends to split particles and verb endings into separate space-separated
 * tokens ("안녕 하 세요 이것 은 테스트 입니다."). Re-attach those known followers to the preceding
 * Hangul token so words stay whole (and Korean sentence splitting never cuts inside a word).
 */
const KO_ATTACH_FOLLOWERS = new Set([
  // particles
  '은', '는', '이', '가', '을', '를', '에', '의', '로', '으로', '와', '과', '도', '만', '께', '서',
  '에서', '에게', '한테', '까지', '부터', '마다', '처럼', '보다', '하고', '이나', '나', '이랑', '랑',
  '이며', '며', '이고', '고', '이지만', '지만', '인데', '는데', '이면', '면',
  // copula / verb endings / auxiliaries
  '이다', '입니다', '입니까', '이에요', '예요', '야', '이야', '아니다', '아니에요', '아니고', '아니라',
  '니다', '니까', '습니다', '습니까', '세요', '시요', '지요', '죠', '군요', '네요', '데요',
  '어요', '아요', '여요', '해요', '했어요', '했습니다', '합니다', '합시다', '봅시다', '주세요', '드세요',
  '할게요', '할까요', '볼게요', '거예요', '건가요', '걸요', '텐데', '테니까', '잖아', '잖아요',
  '더라고요', '더라구요', '거든요', '거든', '면서', '거나', '도록', '게요', '겠어요', '겠습니다', '겠죠',
  // connective / conjugated endings SenseVoice often detaches ("먹 어야", "좋 았다", "될 거야")
  '어야', '아야', '여야', '어서', '아서', '여서', '으면', '으니', '으며', '으러', '으려', '어도', '아도',
  '었', '았', '겠', '을게', '을게요', '을까', 'ㄹ까', '을래', 'ㄹ래', '구', '하구', 'ㄴ데', '은데',
  '었다', '았다', '였다', '했다', '갔다', '왔다', '봤다', '줬다', '냈다', '됐다', '었다는', '았다는',
  // 하다 verb forms (often split off from the preceding noun / stem, e.g. "안녕 하 세요")
  '하', '해', '했', '하세요', '합니다', '해서', '하면', '하니까', '했습니다', '하게', '하지', '하며',
  '하겠어요', '하겠습니다', '해라', '해봐', '했다',
  '있다', '있고', '있습니다', '없어요', '없습니다', '않아요', '않습니다', '같아요', '같습니다', '싶어요', '싶습니다',
])

function normalizeKoreanSpacing(text: string): string {
  const tokens = text.split(' ')
  const out: string[] = []
  for (const tok of tokens) {
    if (!tok) continue
    const match = /^([가-힣]+)([.,!?。！？]*)$/.exec(tok)
    const prev = out[out.length - 1]
    if (match && prev && /[가-힣]$/.test(prev)) {
      // Chunk stitching repeats an ending ("방식으로 으로", "않고 고"): drop the duplicate.
      if (prev.endsWith(match[1])) {
        out[out.length - 1] = prev + match[2]
        continue
      }
      if (KO_ATTACH_FOLLOWERS.has(match[1])) {
        out[out.length - 1] = prev + match[1] + match[2]
        continue
      }
    }
    out.push(tok)
  }
  return out.join(' ')
}

function toHalfwidthAlnum(text: string): string {
  return text.replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, ch =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  )
}

/**
 * Clean raw recogniser output:
 *  - strip SenseVoice special/event tokens (<|zh|>, [laughter], ...)
 *  - normalise full-width alphanumerics and whitespace
 *  - zh/ja: remove spurious spaces between CJK / kana characters
 *  - tidy punctuation spacing and duplicated commas / full stops
 */
export function normalizeAsrText(input: string, language: AsrLanguage): string {
  let text = String(input ?? '')
  if (!text) return ''
  text = text.replace(SPECIAL_TOKEN_RE, ' ')
  text = text.replace(EVENT_TOKEN_RE, ' ')
  text = toHalfwidthAlnum(text)
  text = text.replace(/\r\n?/g, '\n').replace(/[\t\u00A0\u3000]+/g, ' ')

  if (language === 'zh' || language === 'ja') {
    const cjkGap = new RegExp(`([${CJK_CHAR}])[ ]+(?=[${CJK_CHAR}])`, 'gu')
    for (let i = 0; i < 4; i++) text = text.replace(cjkGap, '$1')
  } else {
    // Mixed-language audio (e.g. Korean commentary + Chinese programme clips): drop spaces
    // between Han characters even when the primary language is ko / en.
    const hanGap = /(\p{Script=Han})[ ]+(?=\p{Script=Han})/gu
    for (let i = 0; i < 4; i++) text = text.replace(hanGap, '$1')
  }

  // No space before closing punctuation or after opening brackets.
  text = text.replace(/\s+([。、，．,.!！?？;；:：)）」』】》〉”’])/g, '$1')
  text = text.replace(/([（(「『【《〈“‘])\s+/g, '$1')
  // Chinese / Japanese punctuation does not need a following space before CJK text
  // (chunk stitching joins with a space in space-delimited languages).
  text = text.replace(/([。、，！？；：])[ ]+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, '$1')
  if (language === 'ko') text = normalizeKoreanSpacing(text)
  // Collapse duplicated list / sentence punctuation.
  text = text.replace(/、{2,}/g, '、').replace(/，{2,}/g, '，').replace(/。{2,}/g, '。')
  text = text.replace(/ {2,}/g, ' ')
  text = text.replace(/ *\n+ */g, '\n')
  text = text.trim()
  // SenseVoice sometimes emits a bare "!" / "." for breath or laughter: not speech content.
  if (!/[\p{L}\p{N}]/u.test(text)) return ''
  return text
}

const DEFAULT_MAX_LENGTH: Record<AsrLanguage, number> = { zh: 28, ja: 26, ko: 44, en: 90 }
const DEFAULT_MIN_LENGTH: Record<AsrLanguage, number> = { zh: 6, ja: 5, ko: 10, en: 16 }

const TERMINAL_CHARS = new Set(['。', '！', '？', '!', '?', '…', '‥', '；', ';'])
const CLOSER_CHARS = new Set(['」', '』', '）', ')', '】', '》', '〉', '”', '’', '"', "'", '］', ']', '〕', '】'])
const CLAUSE_PUNCT_RE = /[、，,：:]/

const EN_ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'eg', 'e.g', 'i.e', 'no',
  'fig', 'ave', 'blvd', 'inc', 'ltd', 'co', 'a.m', 'p.m',
])

/** Single-char particles after which a Japanese / Chinese clause can be cut. */
const JA_PARTICLES = new Set([...'てでがしにをはもとへかのねよなわぞぜさ'])
const ZH_PARTICLES = new Set([...'的了着过吗呢吧啊呀哦嘛和与及而但却并或'])

const JA_CONNECTIVE_SUFFIXES = [
  'から', 'まで', 'より', 'ので', 'のに', 'けど', 'けれど', 'ながら', 'たり', 'たら',
  'なら', 'って', 'ば', 'つつ', 'でも', 'とか', 'など', 'くらい', 'ぐらい', 'だけ', 'ばかり',
]
const ZH_CONNECTIVE_SUFFIXES = ['的话', '之后', '之前', '以后', '以前', '的时候']

const JA_CONJUNCTIONS = [
  'でも', 'しかし', 'だから', 'それで', 'ところが', 'また', 'そして', 'すると', 'つまり',
  'ただし', 'なお', 'なぜなら', 'ゆえに', 'けれど', 'それに', 'さらに', 'ただ', 'あるいは',
  'または', 'および', 'それから', 'ところで', '実は', '一方',
]
const ZH_CONJUNCTIONS = [
  '但是', '不过', '所以', '因为', '如果', '虽然', '而且', '并且', '然后', '于是', '接着',
  '另外', '此外', '其实', '只是', '可是', '然而', '因此', '同时', '至于', '比如', '例如',
  '首先', '其次', '最后', '总之', '还有', '结果', '后来', '这时',
]

const KO_ENDINGS = [
  '요', '죠', '니다', '니까', '네요', '군요', '는데', '지만', '면서', '거나', '도록',
  '잖아요', '잖아', '어요', '아요', '해요', '할까', '까', '지', '고', '면', '서', '며', '게', '데',
]
const KO_CONJUNCTIONS = [
  '그래서', '하지만', '그러나', '그리고', '그런데', '그러면', '그러니까', '또는', '및',
  '그래도', '왜냐하면', '즉', '사실', '예를 들어', '또',
]
const EN_CONJUNCTIONS = new Set([
  'and', 'but', 'so', 'because', 'although', 'though', 'while', 'when', 'if', 'then', 'that',
  'which', 'who', 'where', 'or', 'yet', 'however', 'therefore', 'also', 'plus',
])

/** Whether text[i] === '.' terminates an English sentence. */
function isEnglishPeriodBoundary(text: string, i: number): boolean {
  const prev = i > 0 ? text[i - 1] : ''
  const next = i + 1 < text.length ? text[i + 1] : ''
  // Decimal, version number, domain, file name: 3.14 / 1.2.3 / a.com
  if (prev && /[0-9A-Za-z]/.test(prev) && next && /[0-9A-Za-z]/.test(next)) return false
  if (next && !/[\s"'”’」』）)\]】]/.test(next)) return false
  let start = i - 1
  while (start >= 0 && /[A-Za-z.]/.test(text[start])) start--
  const rawWord = text.slice(start + 1, i)
  const word = rawWord.toLowerCase()
  if (!word) return true
  if (EN_ABBREVIATIONS.has(word)) return false
  // Initials / dotted acronyms: "J. K." or "U.S."
  if (/^(?:[a-z]\.)*[a-z]$/i.test(rawWord)) {
    if (rawWord.length === 1) return rawWord !== rawWord.toUpperCase() ? true : false
    if (/^(?:[a-z]\.)+[a-z]$/i.test(word)) return false
  }
  return true
}

/** First pass: split at real sentence terminators, keeping closing quotes/brackets attached. */
function hardSplitSentences(text: string): string[] {
  const out: string[] = []
  let segStart = 0
  let i = 0
  const pushSeg = (end: number): void => {
    const piece = text.slice(segStart, end).trim()
    if (piece) out.push(piece)
    segStart = end
  }
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\n') {
      pushSeg(i)
      i += 1
      segStart = i
      continue
    }
    const isPeriod = ch === '.' && (i + 1 >= text.length || !/\d/.test(text[i + 1] ?? '')) && isEnglishPeriodBoundary(text, i)
    if (TERMINAL_CHARS.has(ch) || isPeriod) {
      let j = i + 1
      while (j < text.length && (TERMINAL_CHARS.has(text[j]) || text[j] === '…')) j++
      while (j < text.length && CLOSER_CHARS.has(text[j])) j++
      pushSeg(j)
      i = j
      continue
    }
    i += 1
  }
  pushSeg(text.length)
  return out
}

function joinLinePieces(left: string, right: string, lang: AsrLanguage): string {
  if (!left) return right
  if (!right) return left
  if (lang === 'en' || lang === 'ko') {
    // Mixed-language transcripts: Chinese / Japanese clauses inside a ko/en transcript are
    // joined without an ASCII space after CJK punctuation.
    if (/[。、，！？；：]$/.test(left)) return left + right
    return `${left} ${right}`
  }
  return left + right
}

/** Split a clause at list/clause punctuation (、 ， , ： :) without breaking numeric commas. */
function splitByClausePunctuation(sentence: string): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < sentence.length; i++) {
    const ch = sentence[i]
    if (!CLAUSE_PUNCT_RE.test(ch)) continue
    if (ch === ',' && /\d/.test(sentence[i - 1] ?? '') && /\d/.test(sentence[i + 1] ?? '')) continue
    if (ch === ':') {
      // keep timestamps / URLs intact (e.g. 12:30)
      if (/\d/.test(sentence[i - 1] ?? '') && /\d/.test(sentence[i + 1] ?? '')) continue
    }
    let end = i + 1
    while (end < sentence.length && CLAUSE_PUNCT_RE.test(sentence[end])) end++
    const piece = sentence.slice(start, end).trim()
    if (piece) out.push(piece)
    start = end
    i = end - 1
  }
  const tail = sentence.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

interface CutCandidate { index: number; score: number }

/** Candidate cut positions measured as the number of characters kept in the left piece. */
function findCutCandidates(clause: string, lang: AsrLanguage): CutCandidate[] {
  const out: CutCandidate[] = []
  const n = clause.length
  if (lang === 'en' || lang === 'ko') {
    for (let i = 1; i < n - 1; i++) {
      if (clause[i - 1] !== ' ' || clause[i] === ' ') continue
      let score = 1
      const nextWord = (/^[\p{L}]+/u.exec(clause.slice(i))?.[0] ?? '').toLowerCase()
      if (lang === 'en' && EN_CONJUNCTIONS.has(nextWord)) score = 3
      if (lang === 'ko' && KO_CONJUNCTIONS.some(c => clause.startsWith(c, i))) score = 3
      const before = clause.slice(0, i).trimEnd()
      const prevWord = /([\p{L}]+)$/u.exec(before)?.[1] ?? ''
      if (lang === 'ko' && KO_ENDINGS.some(e => prevWord.endsWith(e))) score = Math.max(score, 2)
      if (lang === 'en' && /,$/.test(before)) score = 3
      out.push({ index: i, score })
    }
    return out
  }
  const particles = lang === 'ja' ? JA_PARTICLES : ZH_PARTICLES
  const suffixes = lang === 'ja' ? JA_CONNECTIVE_SUFFIXES : ZH_CONNECTIVE_SUFFIXES
  const conjunctions = lang === 'ja' ? JA_CONJUNCTIONS : ZH_CONJUNCTIONS
  for (let i = 1; i < n - 1; i++) {
    const nextCh = clause[i]
    if (/[、，。！？!?.,」』）)\]】]/.test(nextCh)) continue
    if (conjunctions.some(c => clause.startsWith(c, i))) out.push({ index: i, score: 3 })
  }
  for (let i = 1; i < n - 1; i++) {
    const nextCh = clause[i]
    if (/[、，。！？!?.,」』）)\]】]/.test(nextCh)) continue
    if (particles.has(clause[i - 1])) out.push({ index: i, score: 2 })
  }
  for (const suffix of suffixes) {
    let from = 0
    while (from < n) {
      const idx = clause.indexOf(suffix, from)
      if (idx < 0) break
      const end = idx + suffix.length
      if (end < n && !/[、，。！？!?.,」』）)\]】]/.test(clause[end])) out.push({ index: end, score: 3 })
      from = idx + 1
    }
  }
  return out
}

/** Do not cut in the middle of an ASCII word / number (e.g. "DeepSeek" or "3.14"). */
function avoidBreakingToken(text: string, cut: number): number {
  let c = Math.max(1, Math.min(cut, text.length - 1))
  const isTokenChar = (ch: string): boolean => /[A-Za-z0-9.'_/+@-]/.test(ch)
  if (isTokenChar(text[c - 1]) && isTokenChar(text[c])) {
    let left = c - 1
    while (left > 0 && isTokenChar(text[left - 1])) left--
    if (c - left > 1) return left
    // token is at the very start of the piece: fall back to cutting after the token
    let right = c
    while (right < text.length && isTokenChar(text[right])) right++
    if (right < text.length) return right
    return left
  }
  return c
}

function fallbackCut(text: string, maxLength: number, lang: AsrLanguage): number {
  const window = text.slice(0, maxLength)
  if (lang === 'en' || lang === 'ko') {
    const space = window.lastIndexOf(' ')
    if (space >= Math.floor(maxLength * 0.4)) return space
  }
  return Math.min(maxLength, text.length - 1)
}

/** Split an over-long clause using language-specific context cues, respecting maxLength. */
function splitClauseByContext(clause: string, lang: AsrLanguage, maxLength: number, minLength: number): string[] {
  const pieces: string[] = []
  let rest = clause.trim()
  const minCut = Math.max(2, Math.floor(minLength * 0.8))
  while (rest.length > maxLength) {
    const candidates = findCutCandidates(rest, lang).filter(c => c.index >= minCut && c.index <= maxLength)
    let best: CutCandidate | null = null
    let bestScore = -Infinity
    for (const c of candidates) {
      const score = c.score * 1000 - Math.abs(maxLength - c.index)
      if (score > bestScore) { best = c; bestScore = score }
    }
    let cut = best ? best.index : fallbackCut(rest, maxLength, lang)
    cut = avoidBreakingToken(rest, cut)
    if (cut <= 0 || cut >= rest.length) cut = Math.min(rest.length, maxLength)
    const piece = rest.slice(0, cut).trim()
    if (piece) pieces.push(piece)
    rest = rest.slice(cut).trim()
  }
  if (rest) pieces.push(rest)
  return pieces
}

/** Merge a too-short tail into the previous line when the combined line stays reasonable. */
function rebalanceLines(lines: string[], lang: AsrLanguage, maxLength: number, minLength: number): string[] {
  const out: string[] = []
  for (const line of lines) {
    if (!line) continue
    if (out.length > 0 && line.length < minLength) {
      const merged = joinLinePieces(out[out.length - 1], line, lang)
      if (merged.length <= Math.round(maxLength * 1.3)) {
        out[out.length - 1] = merged
        continue
      }
    }
    out.push(line)
  }
  return out
}

function splitLongSentence(sentence: string, lang: AsrLanguage, maxLength: number, minLength: number): string[] {
  if (sentence.length <= maxLength) return [sentence]
  const clauses = splitByClausePunctuation(sentence)
  const lines: string[] = []
  let buf = ''
  for (const clause of clauses) {
    if (clause.length > maxLength) {
      if (buf) { lines.push(buf); buf = '' }
      for (const piece of splitClauseByContext(clause, lang, maxLength, minLength)) lines.push(piece)
      continue
    }
    const combined = joinLinePieces(buf, clause, lang)
    if (buf && combined.length > maxLength) {
      lines.push(buf)
      buf = clause
    } else {
      buf = combined
    }
  }
  if (buf) lines.push(buf)
  return rebalanceLines(lines, lang, maxLength, minLength)
}

export interface SplitSentencesOptions {
  /** Soft maximum characters per subtitle line. */
  maxLength?: number
  /** Lines shorter than this may merge into the previous line when it still fits. */
  minLength?: number
}

/**
 * Context-aware sentence segmentation used for live captions, final segments and agent input.
 * The concatenation of all returned lines preserves the original characters (only whitespace trimmed).
 */
export function splitAsrSentences(input: string, language: AsrLanguage, options: SplitSentencesOptions = {}): string[] {
  const lang = language
  const maxLength = Math.max(8, options.maxLength ?? DEFAULT_MAX_LENGTH[lang])
  const minLength = Math.max(2, options.minLength ?? DEFAULT_MIN_LENGTH[lang])
  const normalized = normalizeAsrText(input, lang)
  if (!normalized) return []
  const out: string[] = []
  for (const raw of hardSplitSentences(normalized)) {
    const sentence = raw.trim()
    if (!sentence) continue
    out.push(...splitLongSentence(sentence, lang, maxLength, minLength))
  }
  return foldShortTrailingFragments(out, lang, maxLength, minLength)
}

/**
 * SenseVoice can append a tiny trailing fragment sentence ("I.", "La.", "네.") — either from
 * trailing silence or from a cut-off final syllable. Fold any line shorter than minLength into
 * the previous line when the merged line stays within the hard bound.
 */
function foldShortTrailingFragments(
  lines: string[],
  lang: AsrLanguage,
  maxLength: number,
  minLength: number,
): string[] {
  const out: string[] = []
  for (const line of lines) {
    if (!line) continue
    if (out.length > 0 && line.length < minLength) {
      const merged = joinLinePieces(out[out.length - 1], line, lang)
      if (merged.length <= Math.round(maxLength * 1.3)) {
        out[out.length - 1] = merged
        continue
      }
    }
    out.push(line)
  }
  return out
}

/** Join two consecutive recognised utterances (auto-submit merge window) in a language-natural way. */
export function joinVoiceText(left: string, right: string, language: AsrLanguage): string {
  const a = String(left ?? '').trim()
  const b = String(right ?? '').trim()
  if (!a) return b
  if (!b) return a
  const cjk = language === 'zh' || language === 'ja'
  const endsPunct = /[。、，．,.!！?？;；:：…]$/.test(a)
  const startsPunct = /^[。、，．,.!！?？;；:：…]/.test(b)
  if (startsPunct) return a + b
  if (endsPunct) return cjk ? a + b : `${a} ${b}`
  if (language === 'ja') return `${a}。${b}`
  if (language === 'zh') return `${a}，${b}`
  if (language === 'en') return `${a}. ${b}`
  return `${a} ${b}`
}
