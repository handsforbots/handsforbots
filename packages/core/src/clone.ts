/**
 * Deep copy of a JSON value: `structuredClone` when the runtime has it,
 * otherwise a JSON round trip (React Native without `structuredClone`).
 * Both give the same result for JSON values; anything else is not supported.
 */
export function cloneJson<T>(value: T): T {
  if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(value)
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}
