#!/usr/bin/env node
/**
 * Build deliverables from utterances.jsonl produced by scripts/transcribe-video.mjs:
 *   - transcript.srt  (one cue per context-segmented caption line, timestamps proportional inside each utterance)
 *   - transcript.txt  (segmented lines, blank line between utterances)
 *   - segmentation-report.md (context segmentation test: length bounds, invariants, cut-boundary checks, samples)
 *
 * Segments are recomputed with the current dist/asr/sentences.mjs so fixing the splitter only needs
 * `pnpm run build` + re-running this report (no re-transcription).
 *
 * Usage: node scripts/report-segmentation.mjs --out-dir <dir> [--lang ko] [--top 8]
 */
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { normalizeAsrText, splitAsrSentences } from '../dist/asr/sentences.mjs'

const argv = process.argv.slice(2)
function arg(name, def = '') {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def
}
const outDirArg = arg('out-dir')
if (!outDirArg) {
  console.error('Missing --out-dir <dir>')
  process.exit(2)
}
const outDir = resolve(outDirArg)
const recordsPath = join(outDir, 'utterances.jsonl')
if (!existsSync(recordsPath)) {
  console.error('utterances.jsonl not found in', outDir)
  process.exit(2)
}
const meta = existsSync(join(outDir, 'meta.json')) ? JSON.parse(await readFile(join(outDir, 'meta.json'), 'utf8')) : {}
const lang = arg('lang', meta.lang || 'ko')
const topN = Math.max(1, Number(arg('top', '8')) || 8)

const LIMITS = { zh: { soft: 28, hard: 36, min: 6 }, ja: { soft: 26, hard: 34, min: 5 }, ko: { soft: 44, hard: 57, min: 10 }, en: { soft: 90, hard: 117, min: 16 } }
const lim = LIMITS[lang] ?? LIMITS.ko
const isSpaceLang = lang === 'ko' || lang === 'en'

const KO_CONJUNCTIONS = ['그래서', '하지만', '그러나', '그리고', '그런데', '그러면', '그러니까', '또는', '및', '그래도', '왜냐하면', '즉', '사실', '예를 들어', '또']
const KO_ENDINGS = ['요', '죠', '니다', '니까', '네요', '군요', '는데', '지만', '면서', '거나', '도록', '잖아요', '잖아', '어요', '아요', '해요', '할까', '까', '지', '고', '면', '서', '며', '게', '데']

// ---------- load records (dedupe by startSample keeping last, sort) ----------
const rawLines = (await readFile(recordsPath, 'utf8')).split('\n').filter(Boolean)
const byStart = new Map()
let brokenLines = 0
for (const line of rawLines) {
  try {
    const rec = JSON.parse(line)
    byStart.set(rec.startSample, rec)
  } catch { brokenLines += 1 }
}
const records = [...byStart.values()].sort((a, b) => a.startSample - b.startSample)
for (const rec of records) {
  // Re-normalise from rawText so fixes to normalizeAsrText apply without re-transcribing.
  const source = typeof rec.rawText === 'string' && rec.rawText.trim() ? rec.rawText : String(rec.text || '')
  const normalized = normalizeAsrText(source, lang)
  rec.norm = normalized
  rec.seg = normalized ? splitAsrSentences(normalized, lang) : []
}
const withText = records.filter(r => r.seg.length > 0)
const emptyRecords = records.length - withText.length

// ---------- stats ----------
const charLen = s => Array.from(s).length
const allLines = withText.flatMap(r => r.seg)
const lineLens = allLines.map(charLen).sort((a, b) => a - b)
const sum = arr => arr.reduce((n, v) => n + v, 0)
const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor((arr.length - 1) * p))] : 0)
const median = pct(lineLens, 0.5)
const mean = lineLens.length ? sum(lineLens) / lineLens.length : 0
const p95 = pct(lineLens, 0.95)
const maxLen = lineLens.length ? lineLens[lineLens.length - 1] : 0
const minLen = lineLens.length ? lineLens[0] : 0

const overSoft = allLines.filter(s => charLen(s) > lim.soft)
const overHard = allLines.filter(s => charLen(s) > lim.hard)
const shortLines = allLines.filter(s => charLen(s) < lim.min)
const shortFromSplit = withText.reduce((n, r) => n + (r.seg.length > 1 ? r.seg.filter(s => charLen(s) < lim.min).length : 0), 0)
const shortStandalone = shortLines.length - shortFromSplit
const linesPerUtt = withText.map(r => r.seg.length)
const hist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
for (const n of linesPerUtt) hist[Math.min(5, n)] = (hist[Math.min(5, n)] || 0) + 1
const splitUtts = linesPerUtt.filter(n => n >= 2).length

// invariant: content preserved (ignore whitespace) and exact single-space join
let contentOk = 0
let exactOk = 0
let startPunct = 0
let emptySegText = 0
const startPunctExamples = []
const joinMismatchExamples = []
const midWordCuts = []
let boundaryCount = 0
let mappedBoundaries = 0
let unmappedSegments = 0

const PUNCT_END = /[。、，,．.!！?？;；:：…)\]）」』】”"']$/
const START_PUNCT = /^[。、，,．.!！?？;；:：…)\]）」』】]/

for (const rec of withText) {
  const expected = rec.norm
  const sep = isSpaceLang ? ' ' : ''
  const joined = rec.seg.join(sep)
  if (joined.replace(/\s+/g, '') === expected.replace(/\s+/g, '')) contentOk += 1
  else if (joinMismatchExamples.length < 5) joinMismatchExamples.push({ start: rec.start, expected: expected.slice(0, 120), joined: joined.slice(0, 120) })
  if (joined === expected) exactOk += 1
  for (let i = 0; i < rec.seg.length; i++) {
    const s = rec.seg[i]
    if (!s.trim()) emptySegText += 1
    if (START_PUNCT.test(s)) {
      startPunct += 1
      if (startPunctExamples.length < 5) startPunctExamples.push({ start: rec.start, line: s.slice(0, 60) })
    }
  }
  if (isSpaceLang && rec.seg.length > 1) {
    // Map each segment back onto the utterance text to verify cuts only land on spaces / after punctuation.
    let cursor = 0
    for (let i = 0; i < rec.seg.length; i++) {
      const s = rec.seg[i]
      const idx = expected.indexOf(s, cursor)
      if (idx < 0) { unmappedSegments += 1; continue }
      cursor = idx + s.length
      if (i === rec.seg.length - 1) continue
      boundaryCount += 1
      const before = expected[cursor - 1] ?? ''
      const after = expected[cursor] ?? ''
      const legit = after === ' ' || after === '\n' || PUNCT_END.test(before)
      if (after === ' ') mappedBoundaries += 1
      else if (PUNCT_END.test(before)) mappedBoundaries += 1
      else {
        midWordCuts.push({ start: rec.start, prev: rec.seg[i].slice(-25), next: rec.seg[i + 1].slice(0, 25), ctx: expected.slice(Math.max(0, cursor - 15), cursor + 15) })
      }
      void legit
    }
  }
}

// Korean re-attachment stats (raw chunk join before normalize vs normalized text)
let normChanged = 0
let rawTokens = 0
let normTokens = 0
const normExamples = []
if (lang === 'ko') {
  for (const rec of records) {
    const raw = String(rec.rawText || '').trim()
    const text = rec.norm || ''
    if (!raw && !text) continue
    const rt = raw ? raw.split(/\s+/).filter(Boolean).length : 0
    const nt = text ? text.split(/\s+/).filter(Boolean).length : 0
    rawTokens += rt
    normTokens += nt
    if (raw !== text) {
      normChanged += 1
      if (normExamples.length < 6) normExamples.push({ start: rec.start, raw, text })
    }
  }
}

// longest-line excerpts
const longestLines = [...allLines].sort((a, b) => charLen(b) - charLen(a)).slice(0, 5)

// before/after samples: longest utterance texts
const samples = [...withText].sort((a, b) => charLen(b.norm) - charLen(a.norm)).slice(0, topN)

function boundaryReason(cur, next) {
  if (PUNCT_END.test(cur)) return /[。！？!?…；;.]$/.test(cur) ? '句末标点' : '子句标点'
  if (lang === 'ko') {
    if (KO_CONJUNCTIONS.some(c => next.startsWith(c))) return '接续词前'
    const lastWord = cur.split(' ').pop() || ''
    if (KO_ENDINGS.some(e => lastWord.endsWith(e))) return '词尾后'
    return '空格边界（超软上限）'
  }
  if (lang === 'en') {
    if (/^(and|but|so|because|although|though|while|when|if|then|that|which|who|where|or|yet|however|therefore|also|plus)\b/i.test(next)) return '连词前'
    return '空格边界（超软上限）'
  }
  return '超软上限切分'
}

// ---------- transcript.srt ----------
function srtTime(ms) {
  const h = Math.floor(ms / 3600000)
  const m = Math.floor((ms % 3600000) / 60000)
  const s = Math.floor((ms % 60000) / 1000)
  const r = Math.max(0, Math.round(ms % 1000))
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`
}
const srtBlocks = []
const txtBlocks = []
let cue = 0
for (const rec of withText) {
  const segs = rec.seg
  const weights = segs.map(s => Math.max(1, charLen(s)))
  const totalW = sum(weights)
  const durMs = Math.max(80, Math.round((rec.end - rec.start) * 1000))
  let cum = 0
  for (let i = 0; i < segs.length; i++) {
    const s0 = rec.start * 1000 + (durMs * cum) / totalW
    cum += weights[i]
    const s1 = rec.start * 1000 + (durMs * cum) / totalW
    let a = Math.round(s0)
    let b = Math.round(s1)
    if (i === 0) a = Math.round(rec.start * 1000)
    if (i === segs.length - 1) b = Math.round(rec.end * 1000)
    if (b <= a) b = a + 100
    cue += 1
    srtBlocks.push(`${cue}\r\n${srtTime(a)} --> ${srtTime(b)}\r\n${segs[i]}\r\n`)
  }
  txtBlocks.push(segs.join('\n'))
}
await writeFile(join(outDir, 'transcript.srt'), srtBlocks.join('\r\n'), 'utf8')
await writeFile(join(outDir, 'transcript.txt'), txtBlocks.join('\n\n') + '\n', 'utf8')

// ---------- segmentation-report.md ----------
const md = []
const totalAudioSec = Number(meta.audioSec || 0)
const speechSec = Number(meta.speechSec || 0)
const coverage = totalAudioSec > 0 ? (speechSec / totalAudioSec) * 100 : 0
// Script mix of a mixed-language video (e.g. Korean commentary + Chinese programme clips).
const scriptChars = { hangul: 0, han: 0, kana: 0, latin: 0 }
let hanUtts = 0
let hangulUtts = 0
for (const rec of withText) {
  let hasHan = false
  let hasHangul = false
  for (const ch of rec.norm) {
    if (/[\uAC00-\uD7A3]/.test(ch)) { scriptChars.hangul += 1; hasHangul = true }
    else if (/[\u4E00-\u9FFF]/.test(ch)) { scriptChars.han += 1; hasHan = true }
    else if (/[\u3040-\u30FF]/.test(ch)) scriptChars.kana += 1
    else if (/[A-Za-z]/.test(ch)) scriptChars.latin += 1
  }
  if (hasHan) hanUtts += 1
  if (hasHangul) hangulUtts += 1
}
md.push('# 上下文断句测试报告')
md.push('')
md.push(`- 生成时间：${new Date().toISOString()}`)
md.push(`- 视频：\`${meta.video || 'unknown'}\``)
if (meta.limitSec) md.push(`- 转录范围：前 ${meta.limitSec}s（冒烟）`)
md.push(`- 语言参数：\`--lang ${lang}\`（SenseVoice 本地模型 \`${meta.model || 'model.int8.onnx'}\`，ITN 开）；断句阈值按 \`${lang}\`：软上限 ${lim.soft} 字符 / 硬上限 ${lim.hard} 字符（合并上限 ${Math.round(lim.soft * 1.3)}）/ 最短行 ${lim.min} 字符`)
md.push(`- 实际语种分布（按字符）：韩文 ${scriptChars.hangul} / 汉字 ${scriptChars.han} / 假名 ${scriptChars.kana} / 拉丁字母 ${scriptChars.latin}；含汉字段 ${hanUtts}，含韩文字段 ${hangulUtts}（混合语种音频走同一条断句管线）`)
md.push(`- 音频时长：${totalAudioSec.toFixed(1)}s；VAD 话语段：${records.length} 段（有文本 ${withText.length} 段，空 ${emptyRecords} 段）；语音覆盖 ${speechSec.toFixed(1)}s（${coverage.toFixed(1)}%）`)
md.push(`- VAD 参数：silence-gap ${meta.silenceGapSec ?? '-'}s，单段上限 ${meta.maxUttSec ?? '-'}s`)
md.push('')
md.push('## 1. 行数与行长分布')
md.push('')
md.push('| 指标 | 值 |')
md.push('|---|---|')
md.push(`| 断句后总行数 | ${allLines.length} |`)
md.push(`| 平均每话段行数 | ${(linesPerUtt.length ? sum(linesPerUtt) / linesPerUtt.length : 0).toFixed(2)}（最大 ${Math.max(0, ...linesPerUtt)}） |`)
md.push(`| 被拆成 ≥2 行的话段 | ${splitUtts} / ${withText.length}（${withText.length ? (splitUtts / withText.length * 100).toFixed(1) : 0}%） |`)
md.push(`| 每段行数分布 | 1 行 ${hist[1]}；2 行 ${hist[2]}；3 行 ${hist[3]}；4 行 ${hist[4]}；≥5 行 ${hist[5]} |`)
md.push(`| 行字符数 min / median / mean / p95 / max | ${minLen} / ${median} / ${mean.toFixed(1)} / ${p95} / ${maxLen} |`)
md.push(`| 超过软上限（>${lim.soft}）的行 | ${overSoft.length}${overSoft.length ? `（占 ${(overSoft.length / Math.max(1, allLines.length) * 100).toFixed(2)}%）` : ''} |`)
md.push(`| 超过硬上限（>${lim.hard}）的行 | ${overHard.length}${overHard.length ? ' ⚠️' : ' ✅'} |`)
md.push(`| 过短行（<${lim.min} 字符） | ${shortLines.length}（独立短话段整段即短 ${shortStandalone}；话段内切分产生 ${shortFromSplit}） |`)
md.push(`| 解析失败的 jsonl 行 | ${brokenLines} |`)
md.push('')
if (overHard.length) {
  md.push('**超硬上限行（需修复）**：')
  for (const s of overHard.slice(0, 10)) md.push(`- (${charLen(s)}) ${s}`)
  md.push('')
} else if (overSoft.length) {
  md.push('**超过软上限但未超硬上限的行（碎尾合并允许至 1.3× 软上限）**：')
  for (const s of [...overSoft].sort((a, b) => charLen(b) - charLen(a)).slice(0, 10)) md.push(`- (${charLen(s)}) ${s}`)
  md.push('')
}
md.push('**最长 5 行**：')
for (const s of longestLines) md.push(`- (${charLen(s)}) ${s}`)
md.push('')
md.push('## 2. 不变量校验')
md.push('')
md.push('| 检查项 | 结果 |')
md.push('|---|---|')
md.push(`| 内容一致（各段拼接去掉空白后 == 原文） | ${contentOk} / ${withText.length} ${contentOk === withText.length ? '✅' : '⚠️'} |`)
md.push(`| 精确单空格拼接一致 | ${exactOk} / ${withText.length} |`)
md.push(`| 行首出现标点 | ${startPunct} ${startPunct === 0 ? '✅' : '⚠️'} |`)
md.push(`| 空行/空白段 | ${emptySegText} ${emptySegText === 0 ? '✅' : '⚠️'} |`)
if (isSpaceLang) {
  md.push(`| 话段内切点检查（应只在空格或标点后切） | 映射边界 ${mappedBoundaries}/${boundaryCount}，未映射段 ${unmappedSegments}，词中切分嫌疑 ${midWordCuts.length} ${midWordCuts.length === 0 ? '✅' : '⚠️'} |`)
}
md.push('')
if (startPunctExamples.length) {
  md.push('行首标点样例：')
  for (const e of startPunctExamples) md.push(`- @${e.start}s: ${e.line}`)
  md.push('')
}
if (midWordCuts.length) {
  md.push('词中切分嫌疑样例：')
  for (const e of midWordCuts.slice(0, 10)) md.push(`- @${e.start}s: \`${e.prev}\` | \`${e.next}\` → 上下文 \`${e.ctx}\``)
  md.push('')
}
if (joinMismatchExamples.length) {
  md.push('内容不一致样例：')
  for (const e of joinMismatchExamples) md.push(`- @${e.start}s: 原 \`${e.expected}\` → 拼 \`${e.joined}\``)
  md.push('')
}
if (lang === 'ko') {
  md.push('## 3. 韩语规范化（词尾重附着 / 空格修正）')
  md.push('')
  md.push(`- 原始 chunk 拼接后经 \`normalizeAsrText\` 发生变化的段：${normChanged} / ${records.length}`)
  md.push(`- 空格分词 token 数：规范化前 ${rawTokens} → 规范化后 ${normTokens}（净并回 ${rawTokens - normTokens} 个）`)
  md.push('')
  if (normExamples.length) {
    md.push('修正样例（rawText → text）：')
    for (const e of normExamples) md.push(`- @${e.start}s: \`${e.raw.slice(0, 90)}\` → \`${e.text.slice(0, 90)}\``)
    md.push('')
  }
}
md.push('## 4. 断句前后对比样例（最长话段 Top ' + samples.length + '）')
md.push('')
let sampleNo = 0
for (const rec of samples) {
  sampleNo += 1
  md.push(`### 样例 ${sampleNo}：${rec.start.toFixed(1)}s–${rec.end.toFixed(1)}s（原 ${charLen(rec.norm)} 字符 → ${rec.seg.length} 行）`)
  md.push('')
  md.push(`原始整段：\`${rec.norm}\``)
  md.push('')
  md.push('断句：')
  for (let i = 0; i < rec.seg.length; i++) {
    const cur = rec.seg[i]
    const next = rec.seg[i + 1] ?? ''
    const why = i === rec.seg.length - 1 ? '行尾' : boundaryReason(cur, next)
    md.push(`${i + 1}. (${charLen(cur)} 字符 · ${why}) ${cur}`)
  }
  md.push('')
}
md.push('## 5. 复现命令')
md.push('')
md.push('```powershell')
md.push(`node scripts/transcribe-video.mjs --video "${meta.video || '<video>'}" --lang ${lang} --out-dir "${outDir}" --resume`)
md.push(`node scripts/report-segmentation.mjs --out-dir "${outDir}"`)
md.push('```')
md.push('')
await writeFile(join(outDir, 'segmentation-report.md'), md.join('\n'), 'utf8')

console.log(`records=${records.length} withText=${withText.length} lines=${allLines.length} maxLen=${maxLen} overSoft=${overSoft.length} overHard=${overHard.length} midWordCuts=${midWordCuts.length}`)
console.log(`wrote: ${join(outDir, 'transcript.srt')}`)
console.log(`wrote: ${join(outDir, 'transcript.txt')}`)
console.log(`wrote: ${join(outDir, 'segmentation-report.md')}`)
