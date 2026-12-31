import { describe, it, expect } from 'vitest'
import { compactHistory, groupTurns } from '../src/agent/context.js'
import type { ChatMessage } from '../src/agent/types.js'

function assertNoOrphanToolMessages(messages: readonly ChatMessage[]): void {
  const knownToolIds = new Set<string>()
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'assistant' && m.tool_calls) {
      for (const tc of m.tool_calls) knownToolIds.add(tc.id)
    } else if (m.role === 'tool') {
      expect(m.tool_call_id).toBeTruthy()
      expect(knownToolIds.has(String(m.tool_call_id))).toBe(true)
    }
  }
  // Every assistant tool_call must have a matching tool response before next user message.
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const ids = new Set(m.tool_calls.map(tc => tc.id))
      let j = i + 1
      while (j < messages.length && messages[j].role === 'tool') {
        expect(ids.has(String(messages[j].tool_call_id))).toBe(true)
        j++
      }
      expect(ids.size).toBe(m.tool_calls.length)
    }
  }
}

describe('compactHistory', () => {
  it('compresses old rounds without leaving orphaned tool messages', () => {
    const history: ChatMessage[] = [{ role: 'system', content: '你是语音助手。' }]
    for (let r = 0; r < 15; r++) {
      history.push({ role: 'user', content: `第 ${r} 轮用户问题：请查看目录。` + '内容'.repeat(60) })
      history.push({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: `tc_${r}_a`, type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }],
      })
      history.push({ role: 'tool', tool_call_id: `tc_${r}_a`, name: 'list_dir', content: '输出'.repeat(150) })
      history.push({
        role: 'assistant',
        content: `第 ${r} 轮回答完毕。` + '说明'.repeat(40),
      })
    }
    const out = compactHistory(history, 3000)
    expect(out.compacted).toBe(true)
    expect(out.droppedTurns).toBeGreaterThan(0)
    expect(out.messages[0].role).toBe('system')
    assertNoOrphanToolMessages(out.messages)
    // Latest user intent must be preserved verbatim in the kept tail.
    expect(out.messages.some(m => m.role === 'user' && m.content?.startsWith('第 14 轮用户问题'))).toBe(true)
  })

  it('single oversized turn with tool outputs still keeps tool pairing intact', () => {
    const history: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '跑工具' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 't1', type: 'function', function: { name: 'run_command', arguments: '{}' } },
          { id: 't2', type: 'function', function: { name: 'run_command', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 't1', name: 'run_command', content: 'x'.repeat(8000) },
      { role: 'tool', tool_call_id: 't2', name: 'run_command', content: 'y'.repeat(8000) },
    ]
    const out = compactHistory(history, 2500)
    expect(out.compacted).toBe(true)
    assertNoOrphanToolMessages(out.messages)
  })

  it('groupTurns splits cleanly at each user boundary', () => {
    const groups = groupTurns([
      { role: 'assistant', content: '先导语' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ])
    expect(groups.length).toBe(3)
    expect(groups[1][0].content).toBe('u1')
    expect(groups[2][0].content).toBe('u2')
  })
})
