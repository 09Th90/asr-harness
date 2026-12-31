import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { AppError } from '../../errors.js'
import { linkedAbort, readBoundedText } from '../../asr/transport.js'
import type { ToolDef } from './registry.js'

const webFetchTool: ToolDef = {
  name: 'web_fetch',
  description: '抓取一个 HTTP/HTTPS 网页并返回纯文本摘要（会去掉 HTML 标签），超时15秒。',
  schema: z.object({
    url: z.string().describe('要读取的网页 URL（http/https）'),
  }),
  run: async (args, ctx) => {
    let url: URL
    try { url = new URL(String(args.url ?? '').trim()) } catch {
      return 'Error: invalid URL'
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Error: only http/https URLs allowed'
    const host = url.hostname.toLowerCase()
    if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
      return 'Error: local or link-local metadata addresses are blocked'
    }
    const { signal, cleanup } = linkedAbort(ctx.signal, 15_000, 'web_fetch timeout')
    try {
      const res = await fetch(url.toString(), {
        headers: { 'user-agent': 'asr-harness/0.1 (+local agent)', 'accept': 'text/html,text/plain;q=0.9,*/*;q=0.5' },
        redirect: 'follow',
        signal,
      })
      const raw = await readBoundedText(res, 2 * 1024 * 1024, signal)
      if (!res.ok) return `Error: HTTP ${res.status}`
      const plain = raw
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim()
      return `HTTP ${res.status} ${url.toString()}\n${plain.slice(0, 12000)}${plain.length > 12000 ? '\n...[正文已截断]' : ''}`
    } catch (err) {
      if (ctx.signal.aborted) return 'Aborted by user'
      return `Error: ${err instanceof Error ? err.message : String(err)}`
    } finally {
      cleanup()
    }
  },
}

export function createWebTools(): ToolDef[] {
  return [webFetchTool]
}

interface MemoryFile { items: Array<{ key: string; value: string; updatedAt: string }> }

export function createMiscTools(): ToolDef[] {
  return [
    {
      name: 'get_time',
      description: '获取当前日期、星期和本地时间。',
      schema: z.object({}),
      run: async () => {
        const now = new Date()
        const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']
        return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${weekdays[now.getDay()]} ${now.toTimeString().slice(0, 8)} (时区偏移 ${-now.getTimezoneOffset() / 60}h)`
      },
    },
    {
      name: 'memory_save',
      description: '将用户明确要求记住的事实、偏好或信息保存到本地记忆文件（键值形式，同名覆盖）。',
      schema: z.object({
        key: z.string().min(1).max(80).describe('记忆条目的简短名称'),
        value: z.string().min(1).max(2000).describe('要记住的内容'),
      }),
      run: async (args, ctx) => {
        const key = String(args.key).trim()
        const value = String(args.value).trim()
        const data = await loadMemory(ctx.memoryPath)
        const existing = data.items.findIndex(i => i.key === key)
        const entry = { key, value, updatedAt: new Date().toISOString() }
        if (existing >= 0) data.items[existing] = entry
        else data.items.push(entry)
        await saveMemory(ctx.memoryPath, data)
        return `Saved memory: ${key}`
      },
    },
    {
      name: 'memory_recall',
      description: '查询之前保存的记忆内容；不传关键词时列出所有记忆。',
      schema: z.object({
        query: z.string().optional().describe('按关键词匹配记忆名称或内容（可选）'),
      }),
      run: async (args, ctx) => {
        const data = await loadMemory(ctx.memoryPath)
        const q = String(args.query ?? '').trim().toLowerCase()
        const matched = q ? data.items.filter(i => `${i.key} ${i.value}`.toLowerCase().includes(q)) : data.items
        if (matched.length === 0) return q ? `没有找到包含 "${args.query}" 的记忆。` : '（目前没有保存的记忆）'
        return matched.slice(0, 50).map(i => `- ${i.key}: ${i.value}`).join('\n')
      },
    },
  ]
}

async function loadMemory(file: string): Promise<MemoryFile> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as MemoryFile
    return Array.isArray(parsed.items) ? parsed : { items: [] }
  } catch {
    return { items: [] }
  }
}

async function saveMemory(file: string, data: MemoryFile): Promise<void> {
  const { mkdir, writeFile, rename } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
  await rename(tmp, file)
}
