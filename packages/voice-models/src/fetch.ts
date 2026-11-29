import type { LoadProgress } from '@handsforbots/voice'

/** A file on the Hugging Face Hub (`https://huggingface.co/<repo>/resolve/<revision>/<file>`). */
export type HuggingFaceFile = {
  huggingFace: string
  file: string
  /** Branch, tag or commit. Pin a commit in production. Default 'main'. */
  revision?: string
  /** A mirror of the Hub. Default 'https://huggingface.co'. */
  endpoint?: string
  /** Ordered mirror endpoints to probe and fall back across. */
  endpoints?: string[]
  /** Expected exact byte length. When set, bytes from the network and cache are verified before SHA-256. */
  bytes?: number
  /** Expected SHA-256 digest (lowercase hex). When set, bytes from the network and cache are verified. */
  sha256?: string
}

/** A model file at a URL, optionally pinned by its byte length and SHA-256 digest. */
export type ModelUrl = {
  url: string
  /** Fallback mirror URLs to probe and fall back across. */
  mirrors?: string[]
  /** Expected exact byte length. When set, bytes from the network and cache are verified before SHA-256. */
  bytes?: number
  /** Expected SHA-256 digest (lowercase hex). When set, bytes from the network and cache are verified. */
  sha256?: string
}

const HF_REPO = /^[\w.-]+\/[\w.-]+$/
const UNSAFE_PATH = /(?:^|\/)\.\.(?:\/|$)|(?:^|\/)\.(?:\/|$)|\\|%2e%2e/i

export function assertSafeModelPath(path: string, label: string): void {
  if (UNSAFE_PATH.test(path) || path.includes('..') || path.includes('\\') || path.includes('%')) {
    throw new TypeError(`Unsafe ${label}: "${path}"`)
  }
}

export function assertHuggingFaceRepo(repo: string): void {
  assertSafeModelPath(repo, 'Hugging Face repo')
  if (!HF_REPO.test(repo)) throw new TypeError(`Invalid Hugging Face repo: "${repo}"`)
}

function encodePathSegments(path: string): string {
  assertSafeModelPath(path, 'model path')
  return path.split('/').map(encodeURIComponent).join('/')
}

function expectedSha256(source: ModelSource, options?: FetchModelOptions): string | undefined {
  if (options?.sha256) return options.sha256.toLowerCase()
  if (typeof source === 'object' && source !== null && 'sha256' in source && source.sha256) {
    return source.sha256.toLowerCase()
  }
  return undefined
}

function expectedBytes(source: ModelSource, options?: FetchModelOptions): number | undefined {
  if (options?.bytes !== undefined) return options.bytes
  if (typeof source === 'object' && source !== null && 'bytes' in source && typeof source.bytes === 'number') {
    return source.bytes
  }
  return undefined
}

function verifyBytes(bytes: Uint8Array, expected: number | undefined, where: string): void {
  if (expected === undefined) return
  if (bytes.length !== expected) {
    throw new Error(`${where}: size mismatch (expected ${expected} bytes, got ${bytes.length})`)
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function verifyDigest(bytes: Uint8Array, expected: string | undefined, where: string): Promise<void> {
  if (!expected) return
  const actual = await sha256Hex(bytes)
  if (actual !== expected) throw new Error(`${where}: SHA-256 mismatch (expected ${expected}, got ${actual})`)
}

const HTML_PREFIX = /^(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>]|<meta[\s>]|<script[\s>]|<\?xml[\s?])/i

function isHtmlContentType(response: Response): boolean {
  const type = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase()
  return type === 'text/html' || type === 'application/xhtml+xml'
}

/** True when `bytes` begins like an HTML or XML document (e.g. an SPA 200 fallback). */
function looksLikeHtml(bytes: Uint8Array): boolean {
  let start = 0
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3
  const sample = new TextDecoder().decode(bytes.subarray(start, start + 1024))
  const stripped = sample.replace(/^(?:\s|<!--[\s\S]*?-->)*/, '')
  return HTML_PREFIX.test(stripped)
}

function assertValidBody(bytes: Uint8Array, where: string): void {
  if (bytes.length === 0) throw new Error(`${where}: empty response body`)
  if (looksLikeHtml(bytes)) throw new Error(`${where}: expected a model file, got HTML`)
}

/**
 * Where a model file comes from: a URL (absolute, or relative to the page:
 * a folder your server serves), a `{ url, sha256 }` descriptor, a Hugging Face
 * file, bytes the app already has (a file the user picked, one kept in OPFS),
 * or a function returning any of those.
 */
export type ModelSource =
  | string
  | ModelUrl
  | HuggingFaceFile
  | Blob
  | ArrayBuffer
  | Uint8Array
  | (() => Promise<ArrayBuffer | Uint8Array | Blob | Response>)

export const huggingFace = (
  repo: string,
  file: string,
  options: { revision?: string; endpoint?: string; endpoints?: string[]; sha256?: string; bytes?: number } = {},
): HuggingFaceFile => {
  assertHuggingFaceRepo(repo)
  assertSafeModelPath(file, 'Hugging Face file')
  return {
    huggingFace: repo,
    file,
    ...options,
    sha256: options.sha256?.toLowerCase(),
  }
}

/** All candidate URLs a source can download from, in preference order. */
export function sourceUrls(source: ModelSource): string[] {
  if (typeof source === 'string') return [source]
  if (typeof source === 'object' && source !== null) {
    if ('url' in source) return [...new Set([source.url, ...(source.mirrors ?? [])])]
    if ('huggingFace' in source) {
      assertHuggingFaceRepo(source.huggingFace)
      assertSafeModelPath(source.file, 'Hugging Face file')
      const revision = source.revision ?? 'main'
      assertSafeModelPath(revision, 'Hugging Face revision')
      const rawEndpoints = [
        ...(source.endpoint ? [source.endpoint] : []),
        ...(source.endpoints ?? []),
      ]
      const endpoints = rawEndpoints.length ? rawEndpoints : ['https://huggingface.co']
      const encodedRevision = encodeURIComponent(revision)
      const encodedFile = encodePathSegments(source.file)
      return [
        ...new Set(
          endpoints.map((ep) => `${ep.replace(/\/$/, '')}/${source.huggingFace}/resolve/${encodedRevision}/${encodedFile}`),
        ),
      ]
    }
  }
  return []
}

/** The URL a source downloads from, if it is downloaded at all. */
export function sourceUrl(source: ModelSource): string | undefined {
  return sourceUrls(source)[0]
}

/**
 * Probes candidate mirror URLs concurrently with `HEAD` and places the first
 * URL that answers with an OK response at the front, preserving the remaining
 * URLs as ordered fallbacks.
 */
export async function orderModelSources(
  urls: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal; fetch?: typeof fetch } = {},
): Promise<string[]> {
  const unique = [...new Set(urls)]
  if (unique.length <= 1) return unique
  if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')

  const timeoutMs = options.timeoutMs ?? 3000
  const fetchFn = options.fetch ?? fetch
  const probeController = new AbortController()

  return new Promise<string[]>((resolve, reject) => {
    let settled = false
    let remaining = unique.length
    let timer: ReturnType<typeof setTimeout> | undefined

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      options.signal?.removeEventListener('abort', onAbort)
    }

    const finish = (ordered: string[]) => {
      if (settled) return
      settled = true
      cleanup()
      probeController.abort()
      resolve(ordered)
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      probeController.abort()
      reject(new DOMException('Aborted', 'AbortError'))
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => finish(unique), timeoutMs)
    }

    for (const url of unique) {
      Promise.resolve()
        .then(() => fetchFn(url, { method: 'HEAD', signal: probeController.signal }))
        .then(
          (response) => {
            void response.body?.cancel?.().catch(() => {})
            if (response.ok) {
              finish([url, ...unique.filter((candidate) => candidate !== url)])
              return
            }
            if (--remaining === 0) finish(unique)
          },
          () => {
            if (--remaining === 0) finish(unique)
          },
        )
    }
  })
}

/** Where downloaded files are kept between visits. */
export type ModelCache = {
  match(url: string): Promise<Response | undefined>
  put(url: string, response: Response): Promise<void>
  delete?(url: string): Promise<void>
}

/** The browser's Cache Storage (what transformers.js also uses). Default name 'h4b-voice-models'. */
export function cacheStorage(name = 'h4b-voice-models'): ModelCache {
  const open = () => caches.open(name)
  return {
    match: async (url) => (await open()).match(url),
    put: async (url, response) => (await open()).put(url, response),
    delete: async (url) => void (await (await open()).delete(url)),
  }
}

/** Erases every model kept by `cacheStorage(name)`. */
export const clearModelCache = (name = 'h4b-voice-models') =>
  typeof caches === 'undefined' ? Promise.resolve(false) : caches.delete(name)

export type FetchModelOptions = {
  onProgress?: (progress: LoadProgress) => void
  signal?: AbortSignal
  /** `undefined`: Cache Storage when the browser has it. `false`: no cache. */
  cache?: ModelCache | false
  fetch?: typeof fetch
  /** Expected exact byte length. Overrides any `bytes` on the source. */
  bytes?: number
  /** Expected SHA-256 digest (lowercase hex). Overrides any digest on the source. */
  sha256?: string
  /** Timeout (ms) for probing mirror URLs with `HEAD`. Default 3000. */
  probeTimeoutMs?: number
  /**
   * Validates the bytes before they are returned or stored in the cache.
   * Throw to reject a bad response (and evict a poisoned cache entry).
   */
  validate?: (bytes: Uint8Array) => void | Promise<void>
}

export const defaultCache = (cache: ModelCache | false | undefined): ModelCache | undefined =>
  cache === false ? undefined : (cache ?? (typeof caches !== 'undefined' ? cacheStorage() : undefined))

async function readBody(response: Response, file: string, options: FetchModelOptions): Promise<Uint8Array> {
  const length = Number(response.headers.get('Content-Length')) || undefined
  // A compressed transfer reports the compressed size while the body arrives decompressed.
  let total = response.headers.get('Content-Encoding') ? undefined : length
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    options.onProgress?.({ loaded: bytes.length, total: bytes.length, file })
    return bytes
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  for (;;) {
    if (options.signal?.aborted) {
      await reader.cancel()
      throw new DOMException('Aborted', 'AbortError')
    }
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.length
    if (total !== undefined && loaded > total) total = undefined
    options.onProgress?.({ loaded, total, file })
  }
  const bytes = new Uint8Array(loaded)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  options.onProgress?.({ loaded, total: loaded, file })
  return bytes
}

const toBytes = async (value: ArrayBuffer | Uint8Array | Blob): Promise<Uint8Array> =>
  value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(await value.arrayBuffer())

/** Downloads a model file with progress, from the cache when it is there. */
export async function fetchModel(source: ModelSource, options: FetchModelOptions = {}): Promise<Uint8Array> {
  const byteLength = expectedBytes(source, options)
  const digest = expectedSha256(source, options)
  const urls = sourceUrls(source)
  const primaryUrl = urls[0]
  if (primaryUrl === undefined) {
    const value = typeof source === 'function' ? await source() : (source as ArrayBuffer | Uint8Array | Blob)
    if (value instanceof Response) {
      if (!value.ok) throw new Error(`model: HTTP ${value.status}`)
      if (isHtmlContentType(value)) throw new Error(`model: expected a model file, got ${value.headers.get('Content-Type')}`)
    }
    const bytes = value instanceof Response ? await readBody(value, 'file', options) : await toBytes(value)
    assertValidBody(bytes, 'model')
    verifyBytes(bytes, byteLength, 'model')
    await verifyDigest(bytes, digest, 'model')
    await options.validate?.(bytes)
    options.onProgress?.({ loaded: bytes.length, total: bytes.length, file: 'file' })
    return bytes
  }
  const file = decodeURIComponent(primaryUrl.split('/').pop() ?? primaryUrl)
  const cache = defaultCache(options.cache)
  const cached = await cache?.match(primaryUrl).catch(() => undefined)
  if (cached) {
    if (isHtmlContentType(cached)) {
      await cache?.delete?.(primaryUrl).catch(() => {})
    } else {
      const bytes = await readBody(cached, file, options)
      try {
        assertValidBody(bytes, primaryUrl)
        verifyBytes(bytes, byteLength, primaryUrl)
        await verifyDigest(bytes, digest, primaryUrl)
        await options.validate?.(bytes)
        return bytes
      } catch (error) {
        if (options.signal?.aborted) throw error
        await cache?.delete?.(primaryUrl).catch(() => {})
      }
    }
  }
  const candidates =
    urls.length > 1
      ? await orderModelSources(urls, {
          timeoutMs: options.probeTimeoutMs,
          signal: options.signal,
          fetch: options.fetch,
        })
      : urls
  const fetchFn = options.fetch ?? fetch
  let lastError: unknown
  for (const url of candidates) {
    try {
      const response = await fetchFn(url, { signal: options.signal })
      if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
      if (isHtmlContentType(response)) throw new Error(`${url}: expected a model file, got ${response.headers.get('Content-Type')}`)
      const bytes = await readBody(response, file, options)
      assertValidBody(bytes, url)
      verifyBytes(bytes, byteLength, url)
      await verifyDigest(bytes, digest, url)
      await options.validate?.(bytes)
      if (cache) {
        const headers = { 'Content-Type': response.headers.get('Content-Type') ?? 'application/octet-stream', 'Content-Length': String(bytes.length) }
        await cache.put(primaryUrl, new Response(bytes as BodyInit, { headers })).catch(() => {})
      }
      return bytes
    } catch (error) {
      if (options.signal?.aborted) throw error
      lastError = error
    }
  }
  throw lastError
}

export async function fetchJson<T>(source: ModelSource, options: FetchModelOptions = {}): Promise<T> {
  let parsed: T | undefined
  await fetchModel(source, {
    ...options,
    validate: async (bytes) => {
      parsed = JSON.parse(new TextDecoder().decode(bytes)) as T
      await options.validate?.(bytes)
    },
  })
  return parsed as T
}

/**
 * Progress of several files as one: `loaded` adds up, `total` is the given
 * size or the sum of the sizes known so far.
 */
export function progressOf(onProgress: (progress: LoadProgress) => void, size?: number) {
  const files = new Map<string, LoadProgress>()
  return (key: string) => (progress: LoadProgress) => {
    files.set(key, progress)
    let loaded = 0
    let known = 0
    for (const p of files.values()) {
      loaded += p.loaded
      known += p.total ?? p.loaded
    }
    onProgress({ loaded, total: size ?? known, file: progress.file })
  }
}
