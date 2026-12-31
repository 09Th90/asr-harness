/**
 * Streaming sentence segmentation and Markdown-to-speech cleanup.
 * Standalone implementation for this project (same design goals as dsh-voice-mode's
 * `sanitizeForTts` and sentence splitter: never read code blocks or long URLs aloud).
 */

const EMOTION_TAG_RE = /<\/?(?:laugh|sigh|cry|pause|breath|chuckle|emotion)[^>]*>/gi
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu

/** Remove code blocks, URLs and Markdown syntax so speech sounds natural. */
export function sanitizeForSpeech(input: string): string {
  let text = String(input ?? '')
  text = text.replace(/```[\s\S]*?```/g, ' 代码片段略过。 ')
  text = text.replace(/~~~[\s\S]*?~~~/g, ' ')
  text = text.replace(/~~~[\s\S]*$/g, ' ')
  text = text.replace(/`([^`\n]+)`/g, (_m, body: string) => (body.trim().length <= 32 ? body.trim() : ' 代码片段 '))
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/https?:\/\/[^\s，。！？、）)\]]+/gi, '链接')
  text = text.replace(/www\.[^\s，。！？、]+/gi, '链接')
  text = text.replace(EMOTION_TAG_RE, '')
  text = text.replace(EMOJI_RE, ' ')
  text = text.replace(/^\s*>\s?/gm, '')
  text = text.replace(/^\s*#{1,6}\s*/gm, '')
  text = text.replace(/^\s*\|.*\|\s*$/gm, ' ')
  text = text.replace(/^\s*[-*+]\s+/gm, '')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/__([^_]+)__/g, '$1')
  text = text.replace(/\*([^*\s][^*]*)\*/g, '$1')
  text = text.replace(/~~([^~]+)~~/g, '$1')
  text = text.replace(/[*_`#]/g, '')
  text = text.replace(/[\u3000\t ]+/g, ' ')
  text = text.replace(/\n{3,}/g, '\n\n')
  return text.trim()
}

/** Strip XML tags and trim before sending text to the TTS engine. */
export function cleanForSynthesis(text: string): string {
  return text.replace(/<[^>]{1,30}>/g, '').replace(/\s+/g, ' ').trim()
}

export interface SentenceSegmenterOptions {
  minLength?: number
  maxLength?: number
}

const CJK_CUT_RE = /[。！？!?；;\n]|[…]{2,}|…/g

export class SentenceSegmenter {
  private buf = ''
  private readonly minLength: number
  private readonly maxLength: number

  constructor(options: SentenceSegmenterOptions = {}) {
    this.minLength = options.minLength ?? 2
    this.maxLength = options.maxLength ?? 140
  }

  push(delta: string): string[] {
    this.buf += delta
    const out: string[] = []
    while (true) {
      const idx = this.findCut()
      if (idx < 0) break
      const piece = this.buf.slice(0, idx + 1).trim()
      this.buf = this.buf.slice(idx + 1)
      if (piece) out.push(piece)
    }
    return out
  }

  flush(): string[] {
    const tail = this.buf.trim()
    this.buf = ''
    return tail ? [tail] : []
  }

  private findCut(): number {
    CJK_CUT_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = CJK_CUT_RE.exec(this.buf)) !== null) {
      const endIdx = match.index + match[0].length - 1
      if (this.buf.slice(0, endIdx + 1).trim().length >= this.minLength) return endIdx
    }
    for (let i = 1; i < this.buf.length; i++) {
      if (this.buf[i] === '.') {
        const prev = this.buf[i - 1]
        const next = this.buf[i + 1]
        if (!/\d/.test(prev) && (i === this.buf.length - 1 || !/\d/.test(next))) {
          if (i === this.buf.length - 1 || next === ' ' || next === '\n') {
            if (this.buf.slice(0, i + 1).trim().length >= 3) return i
          }
        }
      }
    }
    if (this.buf.length >= this.maxLength) {
      const window = this.buf.slice(0, this.maxLength)
      const comma = Math.max(window.lastIndexOf('，'), window.lastIndexOf(','), window.lastIndexOf(' '), window.lastIndexOf('、'))
      if (comma > this.maxLength * 0.4) return comma
      return this.maxLength - 1
    }
    return -1
  }
}

export function splitSentences(text: string): string[] {
  const seg = new SentenceSegmenter()
  return [...seg.push(text), ...seg.flush()].map(s => s.trim()).filter(Boolean)
}
