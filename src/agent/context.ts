import type { ChatMessage } from './types.js'

/** Rough token estimate: CJK characters ~1.2 tokens, ASCII/other ~0.3 tokens. */
export function estimateTextTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text || '') {
    const code = ch.codePointAt(0) ?? 0
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk * 1.2 + other * 0.3)
}

export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let sum = 0
  for (const m of messages) {
    sum += estimateTextTokens(m.content ?? '') + 4
    if (m.tool_calls) {
      for (const tc of m.tool_calls) sum += estimateTextTokens(tc.function.name) + estimateTextTokens(tc.function.arguments) + 6
    }
  }
  return sum
}

/** Group contiguous non-system messages into turns starting at each user message. */
export function groupTurns(nonSystem: readonly ChatMessage[]): ChatMessage[][] {
  const groups: ChatMessage[][] = []
  let cur: ChatMessage[] = []
  for (const m of nonSystem) {
    if (m.role === 'user' && cur.length > 0) {
      groups.push(cur)
      cur = [m]
    } else {
      cur.push(m)
    }
  }
  if (cur.length > 0) groups.push(cur)
  return groups
}

/**
 * Keep the system prompt and newest turns within token budget. Older turns are
 * replaced by a single synthetic user/assistant summary pair so no orphaned tool
 * messages or unpaired assistant tool_calls ever remain in the history.
 */
export function compactHistory(messages: readonly ChatMessage[], budgetTokens: number): { messages: ChatMessage[]; compacted: boolean; droppedTurns: number } {
  if (estimateMessagesTokens(messages) <= budgetTokens) {
    return { messages: messages.map(m => ({ ...m })), compacted: false, droppedTurns: 0 }
  }
  const system = messages.filter(m => m.role === 'system')
  const nonSystem = messages.filter(m => m.role !== 'system')
  const groups = groupTurns(nonSystem)
  const systemTokens = estimateMessagesTokens(system)
  const perTurn = groups.map(g => estimateMessagesTokens(g))

  // Keep newest turns while they fit inside ~75% of budget, always keeping at least the latest turn.
  const target = Math.max(1000, Math.floor((budgetTokens - systemTokens) * 0.85))
  const kept: ChatMessage[][] = []
  let keptTokens = 0
  for (let i = groups.length - 1; i >= 0; i--) {
    if (kept.length > 0 && keptTokens + perTurn[i] > target) break
    kept.unshift(groups[i])
    keptTokens += perTurn[i]
  }

  const droppedCount = groups.length - kept.length
  const dropped = groups.slice(0, droppedCount)
  const flat = kept.flat()
  if (droppedCount === 0) {
    // Single turn larger than budget: truncate oldest oversized tool outputs inside it.
    const trimmed = trimToolOutputs(flat, Math.max(1000, budgetTokens - systemTokens))
    return { messages: [...system, ...trimmed], compacted: true, droppedTurns: 0 }
  }

  const summaryLines: string[] = [`[历史对话摘要（早期 ${droppedCount} 轮已压缩为摘要）]`]
  for (const g of dropped.slice(-12)) {
    for (const m of g) {
      if (m.role === 'user' && m.content) summaryLines.push(`用户: ${m.content.slice(0, 160)}`)
      else if (m.role === 'assistant' && m.content) summaryLines.push(`助手: ${m.content.slice(0, 180)}`)
    }
  }
  const summaryText = summaryLines.slice(0, 16).join('\n').slice(0, 2400)
  const summaryMsgs: ChatMessage[] = [
    { role: 'user', content: summaryText },
    { role: 'assistant', content: '好的，我已记住之前的对话背景，继续处理当前请求。' },
  ]
  const combined = [...system, ...summaryMsgs, ...flat]
  return { messages: combined, compacted: true, droppedTurns: droppedCount }
}

function trimToolOutputs(messages: ChatMessage[], budgetTokens: number): ChatMessage[] {
  const out = messages.map(m => ({ ...m }))
  let total = estimateMessagesTokens(out)
  for (const m of out) {
    if (total <= budgetTokens) break
    if (m.role === 'tool' && m.content && m.content.length > 300) {
      const excess = m.content.length - 300
      m.content = m.content.slice(0, 300) + '\n[工具输出已截断以节省上下文]'
      total -= estimateTextTokens(String(excess))
    }
  }
  return out
}
