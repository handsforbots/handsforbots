/**
 * For the backend (Node, Deno, edge): reads what the AG-UI transport sends,
 * with no dependency on the browser, `@handsforbots/core` or `@ag-ui/*`.
 *
 * Everything here comes from the browser: use it as context, never as
 * authorization.
 */

export type ReadSignalsOptions = {
  /** Most characters of one value's JSON. Larger values are skipped. Default 65536. */
  maxChars?: number
  /** Most nesting depth of a value. Deeper values are skipped. Default 32. */
  maxDepth?: number
}

/** What `forwardedProps.h4b` carries: the turn, the request's idempotency key and, on a retry, the turn it repeats. */
export type AguiRequestKeys = { turnId: string; requestId: string; retryOf?: string }

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const KEY = /^[A-Za-z0-9_.:-]{1,128}$/

/**
 * Reads the `data` parts of H4B context signals from a `RunAgentInput.context`.
 * The transport writes each data part as a line `name: <json>`; this finds the
 * names you ask for, parses their JSON defensively and returns them by name:
 *
 *   const { 'app.focus': focus, 'cues.state': cues } = readAguiSignals(input.context, ['app.focus', 'cues.state'])
 *
 * Only the names asked for are read, so text in other signals can't pose as
 * one. A signal whose key is the name (`description` ending in `from <name>`)
 * wins over a line found elsewhere. Values over `maxChars`, deeper than
 * `maxDepth`, or not JSON are skipped; `__proto__`, `constructor` and
 * `prototype` keys are dropped. Never throws.
 */
export function readAguiSignals<N extends string>(
  context: unknown,
  names: readonly N[],
  options: ReadSignalsOptions = {},
): Partial<Record<N, unknown>> {
  const out = Object.create(null) as Partial<Record<N, unknown>>
  if (!Array.isArray(context)) return out
  const maxChars = options.maxChars ?? 65536
  const maxDepth = options.maxDepth ?? 32
  const wanted = names.filter((name) => typeof name === 'string' && name.length > 0 && name.length <= 128 && !FORBIDDEN_KEYS.has(name))
  const entries = context.filter(
    (entry): entry is { description?: unknown; value: string } => typeof entry === 'object' && entry !== null && typeof (entry as { value?: unknown }).value === 'string',
  )
  for (const name of wanted) {
    const own = entries.filter((e) => typeof e.description === 'string' && e.description.endsWith(` from ${name}`))
    for (const entry of [...own, ...entries.filter((e) => !own.includes(e))]) {
      const found = valueIn(entry.value, name, maxChars, maxDepth)
      if (found.ok) {
        out[name] = found.value
        break
      }
    }
  }
  return out
}

/** The turn id and idempotency key H4B puts in `forwardedProps.h4b`, if well formed. */
export function readAguiRequestKeys(forwardedProps: unknown): AguiRequestKeys | undefined {
  const h4b = isRecord(forwardedProps) ? forwardedProps.h4b : undefined
  if (!isRecord(h4b)) return undefined
  const { turnId, requestId, retryOf } = h4b
  if (typeof turnId !== 'string' || typeof requestId !== 'string' || !KEY.test(turnId) || !KEY.test(requestId)) return undefined
  // A malformed `retryOf` is left out: the keys still stand.
  return { turnId, requestId, ...(typeof retryOf === 'string' && KEY.test(retryOf) ? { retryOf } : {}) }
}

function valueIn(text: string, name: string, maxChars: number, maxDepth: number): { ok: true; value: unknown } | { ok: false } {
  const prefix = `${name}: `
  for (const line of text.split('\n')) {
    if (!line.startsWith(prefix)) continue
    const json = line.slice(prefix.length)
    if (json.length > maxChars) continue
    let value: unknown
    try {
      value = JSON.parse(json, (key, v) => (FORBIDDEN_KEYS.has(key) ? undefined : v))
    } catch {
      continue
    }
    if (depth(value, maxDepth) > maxDepth) continue
    return { ok: true, value }
  }
  return { ok: false }
}

function depth(value: unknown, limit: number, level = 0): number {
  if (typeof value !== 'object' || value === null || level > limit) return level
  let max = level
  for (const child of Object.values(value)) {
    max = Math.max(max, depth(child, limit, level + 1))
    if (max > limit) break
  }
  return max
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
