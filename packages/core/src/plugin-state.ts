/**
 * Per-conversation persisted slots for plugins (ADR 0024). Stored inside
 * `SessionSnapshot.plugins` so plugins inherit the same storage, encryption,
 * TTL, consent (`persistence`), `storage.before`, `tab-sync`, and lifecycle
 * (`restore` / `reset`) as `messages`.
 */

export type PluginSlotReason = 'set' | 'clear' | 'restored' | 'reset'

export type PluginStates = Readonly<Record<string, unknown>>

export type PluginSlot<T = unknown> = {
  readonly key: string
  /** Current value (reference-stable until this slot changes). */
  get(): T | undefined
  /** Replaces the slot value. Passing `undefined` clears it. Validates JSON-serializability and persists. */
  set(value: T | undefined): void
  /** Removes the slot from the conversation and persists. */
  clear(): void
  /** Notified when this slot changes (`set`, `clear`, `restored`, `reset`). Returns unsubscribe. */
  subscribe(listener: (value: T | undefined, reason: PluginSlotReason) => void): () => void
}

export type PluginSlotOptions = {
  /**
   * What `h4b.reset()` does to the slot: `'clear'` (default) removes it with
   * the messages; `'keep'` carries it into the new conversation, for choices
   * that outlive one conversation (a profile or lens the person picked). A
   * kept slot is still stored with the conversation, so it still goes when
   * the storage key or TTL expires and when `persistence` is revoked.
   */
  reset?: 'clear' | 'keep'
}

/** At most this many plugin slots per conversation. */
export const MAX_PLUGIN_SLOTS = 64
/** Maximum nesting depth of a plugin slot's JSON value. */
export const MAX_PLUGIN_STATE_DEPTH = 32

const SLOT_KEY = /^[a-z][a-z0-9_.:-]{0,63}$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const EMPTY_PLUGIN_STATES: PluginStates = Object.freeze({})

export function isPluginSlotKey(key: unknown): key is string {
  return typeof key === 'string' && !FORBIDDEN_KEYS.has(key) && SLOT_KEY.test(key)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * True when `value` is a JSON-serializable plain structure (primitives, arrays,
 * plain objects without prototype-pollution keys, cycles, or depth beyond `maxDepth`).
 */
export function isJsonValue(value: unknown, maxDepth = MAX_PLUGIN_STATE_DEPTH): boolean {
  const seen = new Set<object>()

  const check = (current: unknown, depth: number): boolean => {
    if (current === null) return true
    const type = typeof current
    if (type === 'boolean' || type === 'string') return true
    if (type === 'number') return Number.isFinite(current)
    if (type !== 'object') return false
    if (depth > maxDepth) return false

    const obj = current as object
    if (seen.has(obj)) return false
    seen.add(obj)

    try {
      if (Array.isArray(current)) {
        for (let i = 0; i < current.length; i++) {
          if (!(i in current) || !check(current[i], depth + 1)) return false
        }
        return true
      }
      if (!isPlainObject(current)) return false
      for (const key of Object.keys(current)) {
        if (FORBIDDEN_KEYS.has(key)) return false
        const val = current[key]
        if (val === undefined) continue
        if (!check(val, depth + 1)) return false
      }
      return true
    } finally {
      seen.delete(obj)
    }
  }

  return check(value, 0)
}

/**
 * Keeps only valid plugin slots from an untrusted record (e.g. storage or
 * tab-sync), listing dropped keys in `rejected`.
 */
export function cleanPluginStates(input: Record<string, unknown>): { plugins: PluginStates; rejected: string[] } {
  const next: Record<string, unknown> = {}
  const rejected: string[] = []
  let count = 0
  for (const key of Object.keys(input)) {
    const value = input[key]
    if (value === undefined) continue
    if (!isPluginSlotKey(key) || !isJsonValue(value) || count >= MAX_PLUGIN_SLOTS) {
      rejected.push(key)
      continue
    }
    next[key] = value
    count++
  }
  return { plugins: count === 0 ? EMPTY_PLUGIN_STATES : Object.freeze(next), rejected }
}
