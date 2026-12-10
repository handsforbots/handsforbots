function randomHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function uuidFromBytes(bytes: Uint8Array): string {
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = randomHex(bytes)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

let customSource: (() => string) | undefined

/**
 * Replaces, for the whole process, what generates the random part of ids
 * (`createId`, used by the kernel and by plugins). For runtimes without
 * `crypto.randomUUID` or `crypto.getRandomValues`, such as React Native
 * without a polyfill. The source must be cryptographically secure: ids are
 * keys in the backend. Call it without arguments to go back to `crypto`.
 */
export function setIdSource(source?: () => string): void {
  customSource = source
}

function secureRandom(): string {
  if (customSource) {
    const value = customSource()
    if (typeof value !== 'string' || !value) throw new Error('[h4b] the id source returned no string')
    return value
  }
  const cryptoRef = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (cryptoRef && 'randomUUID' in cryptoRef && typeof cryptoRef.randomUUID === 'function') {
    return cryptoRef.randomUUID()
  }
  if (cryptoRef && typeof cryptoRef.getRandomValues === 'function') {
    return uuidFromBytes(cryptoRef.getRandomValues(new Uint8Array(16)))
  }
  throw new Error(
    '[h4b] cryptographically secure random values are not available: install a crypto.getRandomValues polyfill (e.g. react-native-get-random-values) or call setIdSource()',
  )
}

export function createId(prefix = ''): string {
  const random = secureRandom()
  return prefix ? `${prefix}_${random}` : random
}