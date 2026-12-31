import type { z } from 'zod'
import type { OpenAiToolSpec } from '../llm-client.js'

export interface ToolContext {
  signal: AbortSignal
  workspaceRoot: string
  memoryPath: string
}

export interface ToolDef {
  name: string
  description: string
  schema: z.ZodTypeAny
  /** Returns a reason string if this specific call requires human confirmation; null otherwise. */
  confirmReason?: (args: Record<string, unknown>) => string | null
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>
}

function defOf(schema: z.ZodTypeAny): Record<string, unknown> & { innerType?: z.ZodTypeAny } {
  return schema._def as unknown as Record<string, unknown> & { innerType?: z.ZodTypeAny }
}

/** Convert a small subset of Zod schemas to JSON Schema for OpenAI tools. */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = defOf(schema)
  const typeName = (def.typeName as string) || schema.constructor?.name || ''
  const description = schema.description ? { description: schema.description } : {}

  if (typeName === 'ZodObject') {
    const shapeFn = def.shape as () => Record<string, z.ZodTypeAny>
    const shape = shapeFn()
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const [key, value] of Object.entries(shape)) {
      properties[key] = zodToJsonSchema(value)
      // Optional or default fields are not required.
      let inner: z.ZodTypeAny = value
      const t = (inner._def as { typeName?: string }).typeName
      if (t !== 'ZodOptional' && t !== 'ZodDefault') required.push(key)
    }
    return { type: 'object', properties, required, additionalProperties: false, ...description }
  }
  if (typeName === 'ZodOptional' || typeName === 'ZodNullable' || typeName === 'ZodDefault') {
    return { ...zodToJsonSchema(def.innerType!), ...description }
  }
  if (typeName === 'ZodString') {
    const checks = (def.checks as Array<{ kind: string; value?: number }>) || []
    const out: Record<string, unknown> = { type: 'string', ...description }
    for (const c of checks) {
      if (c.kind === 'min' && c.value !== undefined) out.minLength = c.value
      if (c.kind === 'max' && c.value !== undefined) out.maxLength = c.value
    }
    return out
  }
  if (typeName === 'ZodNumber') {
    const checks = (def.checks as Array<{ kind: string; value?: number }>) || []
    const out: Record<string, unknown> = { type: 'number', ...description }
    for (const c of checks) {
      if (c.kind === 'int') out.type = 'integer'
      if (c.kind === 'min' && c.value !== undefined) out.minimum = c.value
      if (c.kind === 'max' && c.value !== undefined) out.maximum = c.value
    }
    return out
  }
  if (typeName === 'ZodBoolean') return { type: 'boolean', ...description }
  if (typeName === 'ZodArray') {
    return { type: 'array', items: zodToJsonSchema(def.type as z.ZodTypeAny), ...description }
  }
  if (typeName === 'ZodEnum') {
    const values = (def.values as string[]) || (def.values as { values?: string[] })?.values
    return { type: 'string', enum: values ?? [], ...description }
  }
  return { ...description }
}

export function toOpenAiTools(tools: readonly ToolDef[]): OpenAiToolSpec[] {
  return tools.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: zodToJsonSchema(t.schema),
    },
  }))
}

export function truncateToolOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.7)
  const tail = maxChars - head - 120
  return `${text.slice(0, head)}\n\n...[中间省略 ${text.length - head - tail} 字]...\n\n${text.slice(-tail)}`
}
