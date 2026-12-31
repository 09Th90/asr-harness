const SECRET_KEY_PATTERN = /(api[_-]?key|secret[_-]?key|secret[_-]?id|authorization|access[_-]?token|password|credential)\s*[:=]\s*['"]?([^\s'",;}]{4,})['"]?/gi
const BEARER_PATTERN = /\bBearer\s+([A-Za-z0-9._\-~+/]{8,})\b/g

export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let out = String(text)
  out = out.replace(BEARER_PATTERN, 'Bearer ***')
  out = out.replace(SECRET_KEY_PATTERN, (_m, k: string) => `${k}=***`)
  for (const secret of extraSecrets) {
    const s = secret?.trim()
    if (s && s.length >= 4) out = out.split(s).join('***')
  }
  return out
}
