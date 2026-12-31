import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { resolveInsideRoot, createFsTools } from '../src/agent/tools/fs.js'
import { classifyCommandRisk, createShellTool } from '../src/agent/tools/shell.js'
import { AgentSessionRunner } from '../src/agent/loop.js'
import { ConfigManager } from '../src/config.js'

let root: string
let outside: string

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'asr-ws-root-'))
  outside = mkdtempSync(path.join(tmpdir(), 'asr-ws-out-'))
  mkdirSync(path.join(root, 'sub'), { recursive: true })
  writeFileSync(path.join(root, 'a.txt'), 'inside\n', 'utf8')
  writeFileSync(path.join(outside, 'secret.txt'), 'outside secret\n', 'utf8')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
})

describe('workspace path containment', () => {
  it('allows paths inside workspace and rejects ../ traversal or outside absolute paths', () => {
    expect(resolveInsideRoot(root, 'sub/../a.txt').ok).toBe(true)
    expect(resolveInsideRoot(root, '../outside/secret.txt').ok).toBe(false)
    expect(resolveInsideRoot(root, '..').ok).toBe(false)
    expect(resolveInsideRoot(root, path.join(outside, 'secret.txt')).ok).toBe(false)
    // Absolute path of workspace itself is allowed by path.resolve semantics.
    expect(resolveInsideRoot(root, path.join(root, 'a.txt')).ok).toBe(true)
  })

  it('blocks symlink escape to directories outside workspace', () => {
    const linkPath = path.join(root, 'escape-link')
    symlinkSync(outside, linkPath, 'junction')
    expect(resolveInsideRoot(root, 'escape-link/secret.txt').ok).toBe(false)
    const tools = createFsTools()
    const writeTool = tools.find(t => t.name === 'write_file')!
    const ctx = { signal: new AbortController().signal, workspaceRoot: root, memoryPath: path.join(root, 'mem.json') }
    return writeTool.run({ path: 'escape-link/pwned.txt', content: 'bad' }, ctx).then(res => {
      expect(res).toMatch(/^Error:/)
      expect(existsSync(path.join(outside, 'pwned.txt'))).toBe(false)
    })
  })
})

describe('command risk classification and confirmation guard', () => {
  it('classifies read-only commands as safe and destructive commands as dangerous', () => {
    for (const safe of ['Get-ChildItem -Force', 'dir', 'git status', 'Get-Content a.txt', 'node --version']) {
      expect(classifyCommandRisk(safe).dangerous).toBe(false)
    }
    for (const risky of [
      'Remove-Item -Recurse C:\\temp\\demo',
      'del /f important.txt',
      'rm -rf ./build',
      'git reset --hard HEAD~1',
      'git clean -fd',
      'format C:',
      'reg delete HKCU\\Software\\Test',
      'Stop-Process -Name explorer',
      'shutdown /s',
    ]) {
      const r = classifyCommandRisk(risky)
      expect(r.dangerous, `MISSED risky command sample (len=${risky.length}): ${risky}`).toBe(true)
      expect(r.reason.length).toBeGreaterThan(0)
    }
  })

  it('createShellTool confirmReason triggers for dangerous calls only', () => {
    const tool = createShellTool(30_000)
    expect(tool.confirmReason?.({ command: 'Get-ChildItem' })).toBeNull()
    expect(tool.confirmReason?.({ command: 'Remove-Item a.txt' })).toMatch(/删除/)
  })

  it('Agent loop waits for confirmation and never executes rejected dangerous commands', async () => {
    const cfgMgr = new ConfigManager(root)
    await cfgMgr.update({
      agent: { workspaceRoot: root, confirmDangerous: true },
      llm: { baseUrl: 'https://mock.local/v1', model: 'mock', apiKey: '', maxSteps: 5 },
    })
    // ConfigManager keeps secrets separate; inject via env or update secrets file is unnecessary:
    // streamChatCompletion is called through opts.fetchImpl so apiKey string itself is not checked.
    const runner = new AgentSessionRunner({
      projectDir: root,
      getConfig: () => cfgMgr.get(),
      confirmTimeoutMs: 5000,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}'))
        const hasToolReply = (body.messages as Array<{ role: string }>).some(m => m.role === 'tool')
        const sse = (objs: unknown[]): Response => new Response(objs.map(o => `data: ${JSON.stringify(o)}\n\n`).join('') + 'data: [DONE]\n\n', {
          status: 200, headers: { 'Content-Type': 'text/event-stream' },
        })
        if (!hasToolReply) {
          return sse([
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_rm', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'Remove-Item -Force ./a.txt' }) } }] }, finish_reason: 'tool_calls' }] },
          ])
        }
        return sse([{ choices: [{ delta: { content: '好的，已放弃删除。' }, finish_reason: 'stop' }] }])
      }) as unknown as typeof fetch,
    })

    const confirmSeen: string[] = []
    const result = await runner.runTurn('删掉 a.txt', {
      onDelta: () => undefined,
      onConfirmRequired: (req) => {
        confirmSeen.push(req.reason)
        setTimeout(() => runner.respondConfirm(req.callId, false), 20)
      },
    })
    expect(confirmSeen.length).toBe(1)
    expect(confirmSeen[0]).toContain('Remove-Item')
    expect(result.aborted).toBe(false)
    expect(result.text).toBe('好的，已放弃删除。')
    expect(existsSync(path.join(root, 'a.txt'))).toBe(true)
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('inside\n')
  })
})
