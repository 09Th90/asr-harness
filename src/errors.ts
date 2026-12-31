export class AppError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AppError'
    this.code = code
  }
}

/** Convert arbitrary thrown values into a safe, user-readable error string. */
export function errorMessageOf(err: unknown): string {
  if (err instanceof AppError) return `${err.code}: ${err.message}`
  if (err instanceof Error) return err.message || err.name
  return String(err ?? 'unknown error')
}
