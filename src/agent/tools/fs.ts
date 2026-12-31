import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { ToolDef } from './registry.js'

export function resolveInsideRoot(root: string, target: string): { ok: true; absPath: string } | { ok: false; error: string } {
  const rootAbs = path.resolve(root)
  const trimmed = (target || '.').trim()
  const absPath = path.resolve(rootAbs, trimmed)
  const rel = path.relative(rootAbs, absPath)
  if (rel !== '' && (rel.startsWith('..') || path.isAbsolute(rel))) {
    return { ok: false, error: `Path "${target}" is outside workspace root (${rootAbs})` }
  }
  // Symlink containment: nearest existing ancestor's real path must also be inside root's real path.
  try {
    const rootReal = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs
    let probe = absPath
    while (probe !== rootAbs && !existsSync(probe)) {
      const parent = path.dirname(probe)
      if (parent === probe) break
      probe = parent
    }
    if (existsSync(probe)) {
      const probeReal = realpathSync(probe)
      const realRel = path.relative(rootReal, probeReal)
      if (realRel !== '' && (realRel.startsWith('..') || path.isAbsolute(realRel))) {
        return { ok: false, error: `Symlink escape blocked for "${target}"` }
      }
    }
  } catch (err) {
    return { ok: false, error: `Cannot verify path safety: ${err instanceof Error ? err.message : String(err)}` }
  }
  return { ok: true, absPath }
}

const readFileTool: ToolDef = {
  name: 'read_file',
  description: '读取工作区内的文本文件内容（带行号）。支持指定起始行和读取行数。',
  schema: z.object({
    path: z.string().describe('相对工作区根目录的文件路径'),
    offset: z.number().int().min(0).optional().describe('起始行偏移（从0开始，默认0）'),
    limit: z.number().int().min(1).max(2000).optional().describe('最多读取行数（默认400）'),
  }),
  run: async (args, ctx) => {
    const target = resolveInsideRoot(ctx.workspaceRoot, String(args.path ?? '.'))
    if (!target.ok) return `Error: ${target.error}`
    const st = await stat(target.absPath).catch(() => null)
    if (!st || !st.isFile()) return `Error: file not found: ${args.path}`
    if (st.size > 2 * 1024 * 1024) return `Error: file exceeds 2 MB limit (${st.size} bytes)`
    const content = await readFile(target.absPath, 'utf8')
    const lines = content.split(/\r?\n/)
    const offset = Number(args.offset ?? 0)
    const limit = Number(args.limit ?? 400)
    const slice = lines.slice(offset, offset + limit)
    const numbered = slice.map((line, i) => `${offset + i + 1}: ${line}`).join('\n')
    return `File: ${args.path} (total ${lines.length} lines)\n${numbered}${offset + limit < lines.length ? `\n...[还有 ${lines.length - offset - limit} 行未显示]` : ''}`
  },
}

const writeFileTool: ToolDef = {
  name: 'write_file',
  description: '在工作区内创建或覆盖文本文件（自动创建父目录），仅限工作区目录内部。',
  schema: z.object({
    path: z.string().describe('相对工作区根目录的文件路径'),
    content: z.string().describe('要写入的完整文本内容'),
  }),
  run: async (args, ctx) => {
    const target = resolveInsideRoot(ctx.workspaceRoot, String(args.path ?? ''))
    if (!target.ok) return `Error: ${target.error}`
    await mkdir(path.dirname(target.absPath), { recursive: true })
    await writeFile(target.absPath, String(args.content ?? ''), 'utf8')
    const bytes = Buffer.byteLength(String(args.content ?? ''), 'utf8')
    return `Wrote ${bytes} bytes to ${args.path}`
  },
}

const listDirTool: ToolDef = {
  name: 'list_dir',
  description: '列出工作区内指定目录的文件和子目录。',
  schema: z.object({
    path: z.string().optional().describe('相对工作区根目录的目录路径（默认 "."）'),
  }),
  run: async (args, ctx) => {
    const target = resolveInsideRoot(ctx.workspaceRoot, String(args.path ?? '.'))
    if (!target.ok) return `Error: ${target.error}`
    const st = await stat(target.absPath).catch(() => null)
    if (!st || !st.isDirectory()) return `Error: directory not found: ${args.path}`
    const entries = await readdir(target.absPath, { withFileTypes: true })
    const lines: string[] = []
    for (const entry of entries.slice(0, 300)) {
      const full = path.join(target.absPath, entry.name)
      let size = ''
      if (entry.isFile()) {
        try { size = ` (${(await stat(full)).size} B)` } catch { /* ignore */ }
      }
      lines.push(`${entry.isDirectory() ? '[dir]' : '[file]'} ${entry.name}${size}`)
    }
    if (entries.length > 300) lines.push(`...[共 ${entries.length} 项，仅显示前 300 项]`)
    return `Directory ${args.path || '.'}:\n${lines.join('\n') || '(empty)'}`
  },
}

export function createFsTools(): ToolDef[] {
  return [readFileTool, listDirTool, writeFileTool]
}
