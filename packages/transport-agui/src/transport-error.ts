const ERROR_CODE = /^[A-Za-z][\w.:-]{0,63}$/

export function stimulusErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return ERROR_CODE.test(trimmed) ? trimmed : undefined
}

export type TransportThrownError = Error & { status?: number; detail?: string; retryAfterMs?: number }

export function transportRouteError(message: string, status: number, detail?: string, retryAfterMs?: number): TransportThrownError {
  const error = new Error(message) as TransportThrownError
  error.status = status
  if (detail) error.detail = detail.slice(0, 200)
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs
  return error
}

/** What an error said about trying again: `retryable` only as a boolean, the wait as a finite number of ms, zero or more. */
export function retryHints(retryable: unknown, retryAfterMs: unknown): { retryable?: boolean; retryAfterMs?: number } {
  return {
    ...(typeof retryable === 'boolean' ? { retryable } : {}),
    ...(typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}),
  }
}

/** The `Retry-After` header in ms: seconds or an HTTP date (RFC 9110). */
export function retryAfterOf(headers: { get(name: string): string | null } | undefined, now = Date.now()): number | undefined {
  const value = headers?.get('retry-after')?.trim()
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Number(value) * 1000
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : Math.max(0, at - now)
}