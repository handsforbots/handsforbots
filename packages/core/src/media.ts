import { safeHttpUrl, type SafeSourceUrlOptions } from './citations.js'
import type { MediaPart, MediaSource, Message, Part } from './types.js'

const MEDIA_TYPES = new Set<MediaPart['type']>(['image', 'audio', 'video', 'file'])

/** Whether a part is a `MediaPart` (`image`, `audio`, `video` or `file`). */
export function isMediaPart(part: Part): part is MediaPart {
  return part.type === 'image' || part.type === 'audio' || part.type === 'video' || part.type === 'file'
}

const partsOf = (source: Message | Part[]): Part[] => (Array.isArray(source) ? source : 'parts' in source ? source.parts : [])

/** The media parts (`image`, `audio`, `video`, `file`) of a message, in arrival order. */
export function mediaOf(source: Message | Part[]): MediaPart[] {
  return partsOf(source).filter(isMediaPart)
}

function toMediaSource(value: unknown): MediaSource | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const s = value as Record<string, unknown>
  if (s.kind === 'url' && typeof s.url === 'string' && s.url.trim()) return { kind: 'url', url: s.url }
  if (s.kind === 'base64' && typeof s.data === 'string' && s.data) return { kind: 'base64', data: s.data }
  if (s.kind === 'blob' && typeof Blob !== 'undefined' && s.blob instanceof Blob) return { kind: 'blob', blob: s.blob }
  return undefined
}

const positiveNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

/**
 * Reads a media part that came over the wire: keeps only the fields of
 * `MediaPart` with the right types; `undefined` without a valid `type`,
 * `mimeType` or `source`. For transports.
 */
export function toMediaPart(value: unknown): MediaPart | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = value as Record<string, unknown>
  if (typeof v.type !== 'string' || !MEDIA_TYPES.has(v.type as MediaPart['type'])) return undefined
  if (typeof v.mimeType !== 'string' || !v.mimeType) return undefined
  const source = toMediaSource(v.source)
  if (!source) return undefined
  const width = positiveNumber(v.width)
  const height = positiveNumber(v.height)
  return {
    type: v.type as MediaPart['type'],
    mimeType: v.mimeType,
    source,
    ...(typeof v.id === 'string' && v.id ? { id: v.id } : {}),
    ...(typeof v.name === 'string' ? { name: v.name } : {}),
    ...(typeof v.alt === 'string' ? { alt: v.alt } : {}),
    ...(typeof v.caption === 'string' ? { caption: v.caption } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

/* -------------------------------------------------------------------------- */
/* URLs                                                                       */
/* -------------------------------------------------------------------------- */

export type SafeMediaUrlOptions = SafeSourceUrlOptions

/**
 * The URL of a media part if it is safe to put in a page: an absolute `http:`
 * or `https:` URL without credentials (and on an allowed host, if `hosts` is
 * given). Unlike `safeSourceUrl`, same-page `#anchors` are rejected, along
 * with relative paths, other schemes, or runtimes whose `URL` throws on
 * reading its parts.
 */
export function safeMediaUrl(url: string | undefined, options: SafeMediaUrlOptions = {}): string | undefined {
  return safeHttpUrl(url, options)
}

/* -------------------------------------------------------------------------- */
/* Inline markers (for backends and transports)                               */
/* -------------------------------------------------------------------------- */

export type InlineMediaOptions = {
  /**
   * Media ids allowed in this turn. Markers whose id is in `known` are
   * removed from the text and emitted in `mediaIds`. Markers that match
   * `pattern` but are not in `known` are still stripped so raw markers never
   * leak to the UI, and are omitted from `mediaIds`.
   * Without `known`, every marker matching `pattern` is accepted.
   */
  known?: Iterable<string> | ((id: string) => boolean)
  /**
   * Shape of a media marker id, used to strip unknown or hallucinated markers
   * (such as `[m99]`) without touching ordinary brackets, citations (`[c1]`)
   * or Markdown links (`[label](url)`). Default `/^m\d+$/`.
   */
  pattern?: RegExp
  /** Opening and closing of a marker. Default `['[', ']']`, as in `[m1]`. */
  delimiters?: [open: string, close: string]
  /** Characters an id may have while scanning. Default letters, digits, `_`, `-`, `.`, `:`. */
  id?: RegExp
  /** Longest id. Default 64. */
  maxIdLength?: number
}

export type InlineMediaChunk = { text: string; mediaIds: string[] }

const stateless = (re: RegExp): RegExp => (re.global || re.sticky ? new RegExp(re.source, re.flags.replace(/[gy]/g, '')) : re)

/**
 * Removes media markers such as `[m1]` from streamed text and returns the
 * validated media ids referenced in the turn (ADR 0030). For backends and
 * transports whose model writes media markers in the text: the client then
 * receives clean text, so Markdown, voice and renderers never see raw markers.
 *
 * `push(delta)` returns the text safe to send now (a marker split across
 * deltas is held until it closes; spaces right before a marker are held so
 * they can be dropped) and any newly referenced allowed ids, in order of first
 * mention. `end()` flushes.
 *
 * When combining with `inlineCitations()`, run `inlineMedia()` first so
 * citation positions are counted on the text without media markers.
 */
export function inlineMedia(options: InlineMediaOptions = {}) {
  const [open, close] = options.delimiters ?? ['[', ']']
  const idChar = stateless(options.id ?? /[A-Za-z0-9_.:-]/)
  const pattern = stateless(options.pattern ?? /^m\d+$/)
  const maxId = options.maxIdLength ?? 64
  const known = options.known
  const hasKnown = known !== undefined
  const accepts =
    typeof known === 'function' ? known : known ? ((ids) => (id: string) => ids.has(id))(new Set(known)) : () => false
  const seen = new Set<string>()
  let pending = ''
  /** Trailing horizontal spaces not sent yet: a marker may follow and drop them. */
  let held = ''
  /** True at the start of the text or right after a newline, before any non-space output. */
  let atLineStart = true
  /** Drops horizontal spaces immediately after a marker that was removed at line start. */
  let skipLeadingSpaces = false

  /** Index in `s` where a marker starting at `i` ends (exclusive), or -1, or -2 if `s` ends inside a possible marker. */
  const markerAt = (s: string, i: number): { end: number; id: string; allowed: boolean } | -1 | -2 => {
    if (!s.startsWith(open, i)) {
      return open.startsWith(s.slice(i)) && s.length - i < open.length ? -2 : -1
    }
    let j = i + open.length
    while (j < s.length && j - i - open.length < maxId && idChar.test(s[j]!)) j++
    const id = s.slice(i + open.length, j)
    if (s.startsWith(close, j)) {
      if (!id) return -1
      if (hasKnown) {
        if (accepts(id)) return { end: j + close.length, id, allowed: true }
        if (pattern.test(id)) return { end: j + close.length, id, allowed: false }
        return -1
      }
      return pattern.test(id) ? { end: j + close.length, id, allowed: true } : -1
    }
    if (j === s.length || (close.startsWith(s.slice(j)) && s.length - j < close.length)) {
      return j - i - open.length < maxId ? -2 : -1
    }
    return -1
  }

  const run = (final: boolean): InlineMediaChunk => {
    let out = ''
    const mediaIds: string[] = []
    let i = 0
    const s = pending
    while (i < s.length) {
      const found = s[i] === open[0] ? markerAt(s, i) : -1
      if (found === -2 && !final) break
      if (typeof found === 'object') {
        held = ''
        if (atLineStart) skipLeadingSpaces = true
        if (found.allowed && !seen.has(found.id)) {
          seen.add(found.id)
          mediaIds.push(found.id)
        }
        i = found.end
        continue
      }
      const c = s.charCodeAt(i)
      if (c === 0x20 || c === 0x09) {
        if (!skipLeadingSpaces) held += s[i]
      } else {
        skipLeadingSpaces = false
        if (held) {
          out += held
          held = ''
        }
        out += s[i]
        atLineStart = c === 0x0a || c === 0x0d
      }
      i++
    }
    pending = s.slice(i)
    if (final) {
      out += held
      held = ''
      skipLeadingSpaces = false
    }
    return { text: out, mediaIds }
  }

  return {
    push(delta: string): InlineMediaChunk {
      pending += delta
      return run(false)
    },
    end(): InlineMediaChunk {
      return run(true)
    },
  }
}

/** `inlineMedia` over a whole text at once. */
export function stripInlineMedia(text: string, options?: InlineMediaOptions): InlineMediaChunk {
  const stream = inlineMedia(options)
  const a = stream.push(text)
  const b = stream.end()
  return { text: a.text + b.text, mediaIds: [...a.mediaIds, ...b.mediaIds] }
}
