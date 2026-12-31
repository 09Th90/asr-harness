/**
 * Post-ASR replacement dictionary (e.g. correcting proper nouns / homophone errors).
 * Equivalent behavior to dsh-voice-mode's asrReplacements rules:
 * case-insensitive Latin matching, whitespace-tolerant between tokens.
 */
export interface AsrReplacementRule {
  from: string[]
  to: string
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function compileReplacementPattern(from: string): RegExp | null {
  const trimmed = from.trim()
  if (!trimmed) return null
  // Split into CJK chars or Latin/digit runs so spaces between Latin words are optional.
  const tokens = trimmed.match(/[A-Za-z0-9_]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_\u4e00-\u9fff]/g)
  if (!tokens || tokens.length === 0) return null
  const body = tokens.map(escapeRegExp).join('\\s*')
  const pureLatin = /^[A-Za-z0-9_\s.-]+$/.test(trimmed) && tokens.some(t => /[A-Za-z]/.test(t))
  // Add word boundaries for pure Latin words so short fragments don't corrupt larger words.
  const pattern = pureLatin ? `\\b${body}\\b` : body
  return new RegExp(pattern, 'gi')
}

export function applyReplacements(text: string, rules: readonly AsrReplacementRule[]): string {
  let out = text
  for (const rule of rules) {
    if (!rule.to && rule.to !== '') continue
    for (const variant of rule.from ?? []) {
      const re = compileReplacementPattern(variant)
      if (re) out = out.replace(re, rule.to)
    }
  }
  return out
}
