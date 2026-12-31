import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppConfig } from '../config.js'
import { AppError, errorMessageOf } from '../errors.js'
import { compactHistory, groupTurns } from './context.js'
import { parseToolArguments, streamChatCompletion } from './llm-client.js'
import { buildSystemPrompt } from './prompts.js'
import type { ChatMessage, ToolCall } from './types.js'
import { createFsTools } from './tools/fs.js'
import { createShellTool } from './tools/shell.js'
import { createMiscTools, createWebTools } from './tools/web.js'
import { toOpenAiTools, truncateToolOutput, type ToolDef } from './tools/registry.js'

export interface ConfirmRequest {
  callId: string
  name: string
  reason: string
  argsPreview: Record<string, unknown>
}

export interface AgentRunCallbacks {
  onDelta: (text: string) => void
  onStepBoundary?: (info: { step: number }) => void
  onToolStart?: (info: { callId: string; name: string; argsPreview: Record<string, unknown> }) => void
  onToolEnd?: (info: { callId: string; name: string; ok: boolean; outputPreview: string; durationMs: number }) => void
  /** Notification hook to show the confirmation dialog in the UI. Loop resolves via respondConfirm(). */
  onConfirmRequired?: (req: ConfirmRequest) => void | Promise<void>
  onConfirmResolved?: (callId: string, approved: boolean) => void
}

export interface AgentRunResult {
  text: string
  aborted: boolean
  steps: number
  usageTokens: number
}

export interface AgentSessionOptions {
  getConfig: () => AppConfig
  projectDir: string
  fetchImpl?: typeof fetch
  confirmTimeoutMs?: number
}

export class AgentSessionRunner {
  private history: ChatMessage[] = []
  private active: { turnId: string; ac: AbortController } | null = null
  private readonly pendingConfirms = new Map<string, (approved: boolean) => void>()

  constructor(private readonly opts: AgentSessionOptions) {}

  get isRunning(): boolean {
    return this.active !== null
  }

  get activeTurnId(): string | null {
    return this.active?.turnId ?? null
  }

  clearHistory(): void {
    this.history = []
  }

  interrupt(): void {
    if (this.active) this.active.ac.abort(new Error('user interrupt'))
    this.resolveAllConfirms(false)
  }

  respondConfirm(callId: string, approved: boolean): boolean {
    const resolver = this.pendingConfirms.get(callId)
    if (!resolver) return false
    this.pendingConfirms.delete(callId)
    resolver(approved)
    return true
  }

  private resolveAllConfirms(approved: boolean): void {
    for (const [, resolver] of this.pendingConfirms) resolver(approved)
    this.pendingConfirms.clear()
  }

  private waitForConfirm(req: ConfirmRequest, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.pendingConfirms.delete(req.callId)
        resolve(ok)
      }
      const onAbort = (): void => finish(false)
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      signal.addEventListener('abort', onAbort, { once: true })
      this.pendingConfirms.set(req.callId, finish)
    })
  }

  private buildSystem(): string {
    const cfg = this.opts.getConfig()
    const dir = cfg.agent.workspaceRoot
    let identity = ''
    let user = ''
    if (cfg.llm.loadProfile && dir) {
      const idp = join(dir, 'IDENTITY.md')
      const udp = join(dir, 'USER.md')
      if (existsSync(idp)) identity = readFileSync(idp, 'utf8')
      if (existsSync(udp)) user = readFileSync(udp, 'utf8')
    }
    return buildSystemPrompt({
      workspaceRoot: dir,
      extra: cfg.llm.systemPromptExtra,
      profileIdentity: identity,
      profileUser: user,
    })
  }

  private buildTools(): ToolDef[] {
    const cfg = this.opts.getConfig()
    return [...createFsTools(), createShellTool(cfg.agent.commandTimeoutMs), ...createWebTools(), ...createMiscTools()]
  }

  private persistTurnMessages(turnMessages: ChatMessage[]): void {
    this.history.push(...turnMessages)
    const groups = groupTurns(this.history)
    if (groups.length > 60) this.history = groups.slice(-60).flat()
  }

  async runTurn(userText: string, callbacks: AgentRunCallbacks, turnId?: string): Promise<AgentRunResult> {
    if (this.active) throw new AppError('agent_busy', 'A turn is already running')
    const cfg = this.opts.getConfig()
    const turn = turnId || `turn-${Date.now().toString(36)}`
    const ac = new AbortController()
    this.active = { turnId: turn, ac }
    const signal = ac.signal
    const turnMessages: ChatMessage[] = [{ role: 'user', content: userText }]
    const tools = this.buildTools()
    const toolMap = new Map(tools.map(t => [t.name, t]))
    const openAiTools = toOpenAiTools(tools)
    let totalTokens = 0
    let lastText = ''

    try {
      for (let step = 0; step < cfg.llm.maxSteps; step++) {
        if (signal.aborted) return { text: lastText, aborted: true, steps: step, usageTokens: totalTokens }

        const candidateFull: ChatMessage[] = [{ role: 'system', content: this.buildSystem() }, ...this.history, ...turnMessages]
        const { messages } = compactHistory(candidateFull, cfg.llm.contextBudgetTokens)
        if (step > 0) callbacks.onStepBoundary?.({ step })

        const result = await streamChatCompletion({
          baseUrl: cfg.llm.baseUrl,
          model: cfg.llm.model,
          apiKey: cfg.llm.apiKey,
          messages,
          tools: openAiTools,
          temperature: cfg.llm.temperature,
          maxTokens: cfg.llm.maxTokens,
          signal,
          onContentDelta: d => callbacks.onDelta(d),
          fetchImpl: this.opts.fetchImpl,
        })

        if (result.usage?.total_tokens) totalTokens += result.usage.total_tokens
        const assistantMsg: ChatMessage = {
          role: 'assistant',
          content: result.content || null,
          ...(result.toolCalls.length > 0 ? { tool_calls: result.toolCalls } : {}),
        }
        if (signal.aborted) {
          if (result.content) {
            turnMessages.push(assistantMsg)
            this.persistTurnMessages(turnMessages)
          }
          return { text: result.content || lastText, aborted: true, steps: step + 1, usageTokens: totalTokens }
        }
        turnMessages.push(assistantMsg)
        if (result.content) lastText = result.content

        if (result.toolCalls.length === 0) {
          this.persistTurnMessages(turnMessages)
          return { text: result.content || '', aborted: false, steps: step + 1, usageTokens: totalTokens }
        }

        for (let i = 0; i < result.toolCalls.length; i++) {
          const call: ToolCall = result.toolCalls[i]
          const previewArgs = parseToolArguments(call.function.arguments)
          const previewValue = previewArgs.ok && previewArgs.value && typeof previewArgs.value === 'object'
            ? (previewArgs.value as Record<string, unknown>)
            : { raw: String(call.function.arguments).slice(0, 200) }

          if (signal.aborted) {
            for (let j = i; j < result.toolCalls.length; j++) {
              const remaining = result.toolCalls[j]
              turnMessages.push({ role: 'tool', tool_call_id: remaining.id, name: remaining.function.name, content: 'Cancelled by user before execution.' })
            }
            this.persistTurnMessages(turnMessages)
            return { text: lastText, aborted: true, steps: step + 1, usageTokens: totalTokens }
          }

          callbacks.onToolStart?.({ callId: call.id, name: call.function.name, argsPreview: previewValue })
          const tool = toolMap.get(call.function.name)
          const t0 = Date.now()

          const finishInvalid = (msg: string): void => {
            turnMessages.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: msg })
            callbacks.onToolEnd?.({ callId: call.id, name: call.function.name, ok: false, outputPreview: msg, durationMs: 0 })
          }

          if (!previewArgs.ok) {
            finishInvalid(`Error: ${previewArgs.error}. Please retry with valid JSON.`)
            continue
          }
          if (!tool) {
            finishInvalid(`Error: unknown tool "${call.function.name}".`)
            continue
          }

          const parsed = tool.schema.safeParse(previewArgs.value)
          if (!parsed.success) {
            const msg = `Error: invalid arguments: ${parsed.error.issues.slice(0, 4).map(iss => `${iss.path.join('.')}: ${iss.message}`).join('; ')}`
            finishInvalid(msg)
            continue
          }

          const reason = tool.confirmReason ? tool.confirmReason(parsed.data as Record<string, unknown>) : null
          if (reason && (tool.name !== 'run_command' || cfg.agent.confirmDangerous)) {
            let approved = false
            try {
              if (callbacks.onConfirmRequired) await callbacks.onConfirmRequired({ callId: call.id, name: tool.name, reason, argsPreview: previewValue })
              approved = await this.waitForConfirm({ callId: call.id, name: tool.name, reason, argsPreview: previewValue }, signal, this.opts.confirmTimeoutMs ?? 300_000)
            } finally {
              this.pendingConfirms.delete(call.id)
            }
            callbacks.onConfirmResolved?.(call.id, approved)
            if (!approved) {
              const msg = signal.aborted ? 'Cancelled: user interrupted the turn.' : 'Rejected: user did not approve this operation.'
              turnMessages.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: msg })
              callbacks.onToolEnd?.({ callId: call.id, name: call.function.name, ok: false, outputPreview: msg, durationMs: Date.now() - t0 })
              continue
            }
          }

          let output = ''
          let ok = true
          try {
            output = await tool.run(parsed.data as Record<string, unknown>, {
              signal,
              workspaceRoot: cfg.agent.workspaceRoot,
              memoryPath: join(this.opts.projectDir, 'data', 'memory.json'),
            })
          } catch (err) {
            ok = false
            output = `Error: ${errorMessageOf(err)}`
          }
          const trimmed = truncateToolOutput(output, cfg.agent.maxToolOutputChars)
          turnMessages.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: trimmed })
          callbacks.onToolEnd?.({ callId: call.id, name: call.function.name, ok, outputPreview: trimmed.slice(0, 1200), durationMs: Date.now() - t0 })
        }
      }

      if (signal.aborted) return { text: lastText, aborted: true, steps: cfg.llm.maxSteps, usageTokens: totalTokens }
      const compacted = compactHistory([...this.history, ...turnMessages], cfg.llm.contextBudgetTokens).messages
      const finalMsgs: ChatMessage[] = [{ role: 'system', content: this.buildSystem() }, ...compacted, { role: 'user', content: '请基于以上工具执行结果，直接用简短口语回答用户的问题，不要再调用工具。' }]
      try {
        const finalRes = await streamChatCompletion({
          baseUrl: cfg.llm.baseUrl,
          model: cfg.llm.model,
          apiKey: cfg.llm.apiKey,
          messages: finalMsgs,
          temperature: cfg.llm.temperature,
          maxTokens: cfg.llm.maxTokens,
          signal,
          onContentDelta: d => callbacks.onDelta(d),
          fetchImpl: this.opts.fetchImpl,
        })
        const text = finalRes.content || '已连续调用工具达到步数上限，请查看上方工具结果。'
        turnMessages.push({ role: 'assistant', content: text })
        this.persistTurnMessages(turnMessages)
        return { text, aborted: false, steps: cfg.llm.maxSteps + 1, usageTokens: totalTokens }
      } catch {
        const fallback = '已达到单轮最大工具步数，请查看上方工具执行结果。'
        this.persistTurnMessages(turnMessages)
        return { text: fallback, aborted: false, steps: cfg.llm.maxSteps, usageTokens: totalTokens }
      }
    } catch (err) {
      this.persistTurnMessages(turnMessages)
      if (signal.aborted) return { text: lastText, aborted: true, steps: 0, usageTokens: totalTokens }
      throw err
    } finally {
      this.resolveAllConfirms(false)
      if (this.active?.turnId === turn) this.active = null
    }
  }
}
