import { spawn, execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { ToolDef } from './registry.js'

interface RiskRule {
  re: RegExp
  reason: string
}

const RISK_RULES: RiskRule[] = [
  { re: /(^|[\s;|&(])(remove-item|del|erase|rd|rmdir)\b/i, reason: '删除文件或目录' },
  { re: /(^|[\s;|&])rm\s+/i, reason: '删除文件（rm）' },
  { re: /\b(shutdown|restart-computer|stop-computer)\b/i, reason: '关机或重启系统' },
  { re: /\b(format-volume|diskpart|clear-disk|initialize-disk)\b|\bformat\s+[a-z]:/i, reason: '磁盘格式化或分区操作' },
  { re: /\breg(\.exe)?\s+(add|delete|import)\b/i, reason: '修改或删除注册表' },
  { re: /\b(takeown|icacls\s+.*\/reset)\b/i, reason: '更改文件所有权或权限' },
  { re: /git\s+reset\s+--hard/i, reason: 'git reset --hard（丢弃未提交修改）' },
  { re: /git\s+clean\s+.*-[a-z]*f/i, reason: 'git clean（删除未跟踪文件）' },
  { re: /git\s+push\b.*--force/i, reason: '强制推送到远程仓库（git push --force）' },
  { re: /\b(stop-process|taskkill)\b/i, reason: '强制结束进程' },
  { re: /\b(bcdedit|sfc\s+\/scannow|dism\s+\/online.*\/restorehealth)\b/i, reason: '修改系统引导或系统级修复' },
]

export function classifyCommandRisk(command: string): { dangerous: boolean; reason: string } {
  const cmd = String(command || '')
  for (const rule of RISK_RULES) {
    if (rule.re.test(cmd)) return { dangerous: true, reason: rule.reason }
  }
  return { dangerous: false, reason: '' }
}

export interface ShellRunResult {
  exitCode: number
  timedOut: boolean
  aborted: boolean
  output: string
}

function resolvePowerShell(): string {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows'
  const full = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(full) ? full : 'powershell.exe'
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined)
  } else {
    try { process.kill(-pid, 'SIGKILL') } catch { /* ignore */ }
  }
}

export function runShellCommand(
  command: string,
  options: { cwd: string; timeoutMs: number; signal: AbortSignal; maxBufferBytes?: number },
): Promise<ShellRunResult> {
  return new Promise(resolve => {
    const exe = process.platform === 'win32' ? resolvePowerShell() : 'bash'
    const script = process.platform === 'win32'
      ? `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`
      : command
    const args = process.platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]
      : ['-lc', script]

    const child = spawn(exe, args, {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    const maxBytes = options.maxBufferBytes ?? 512 * 1024
    const chunks: Buffer[] = []
    let bytes = 0
    let truncated = false
    const pushChunk = (buf: Buffer): void => {
      if (truncated) return
      bytes += buf.length
      if (bytes <= maxBytes) chunks.push(buf)
      else {
        truncated = true
        chunks.push(buf.subarray(0, Math.max(0, maxBytes - (bytes - buf.length))))
      }
    }
    child.stdout.on('data', pushChunk)
    child.stderr.on('data', pushChunk)

    let timedOut = false
    let aborted = false
    let settled = false
    const finish = (code: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      const body = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n')
      resolve({
        exitCode: code,
        timedOut,
        aborted,
        output: body + (truncated ? '\n[stdout/stderr 超出 512KB，尾部已截断]' : ''),
      })
    }
    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child.pid)
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      setTimeout(() => finish(124), 800).unref?.()
    }, options.timeoutMs)
    timer.unref?.()

    const onAbort = (): void => {
      aborted = true
      killProcessTree(child.pid)
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      setTimeout(() => finish(130), 500).unref?.()
    }
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', (err) => {
      chunks.push(Buffer.from(`\n[spawn error] ${err.message}`))
      finish(1)
    })
    child.on('close', code => finish(code ?? (timedOut ? 124 : 1)))
  })
}

export function createShellTool(commandTimeoutMs: number): ToolDef {
  return {
    name: 'run_command',
    description: '在工作区目录中执行 PowerShell 命令（非交互式，默认30秒超时）。只读查询直接执行；删除、结束进程等高危命令会先请求用户确认。返回退出码与输出。',
    schema: z.object({
      command: z.string().describe('要执行的 PowerShell 命令（例如 Get-ChildItem）'),
      timeoutSeconds: z.number().int().min(1).max(120).optional().describe('超时秒数（默认30，最大120）'),
    }),
    confirmReason: (args) => {
      const risk = classifyCommandRisk(String(args.command ?? ''))
      return risk.dangerous ? `危险命令（${risk.reason}）：${String(args.command ?? '').slice(0, 300)}` : null
    },
    run: async (args, ctx) => {
      const cmd = String(args.command ?? '').trim()
      if (!cmd) return 'Error: command is empty'
      const timeoutSeconds = Math.min(120, Math.max(1, Number(args.timeoutSeconds ?? commandTimeoutMs / 1000)))
      const result = await runShellCommand(cmd, {
        cwd: ctx.workspaceRoot,
        timeoutMs: timeoutSeconds * 1000,
        signal: ctx.signal,
      })
      const status = result.timedOut ? 'TIMEOUT (124)' : result.aborted ? 'ABORTED (130)' : `exit=${result.exitCode}`
      return `[${status}]\n${result.output || '(no output)'}`
    },
  }
}
