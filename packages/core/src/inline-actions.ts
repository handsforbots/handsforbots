import { inlineCitations, type InlineCitationsOptions } from './citations.js'
import { inlineMedia, type InlineMediaOptions } from './media.js'
import type { Citation } from './types.js'

const ACTION_NAME = /^[a-zA-Z0-9_.-]{1,64}$/
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const JSON_STRUCTURAL_CHARS = /^[\s{}[\]:,\-0-9.eE+truefalsn]+$/

export const DEFAULT_MAX_INLINE_ACTIONS = 20
export const DEFAULT_MAX_INLINE_MARKER_LENGTH = 1024
export const DEFAULT_MAX_INLINE_ARGS_DEPTH = 16

/**
 * A fire-and-forget action extracted from assistant text, positioned by its
 * UTF-16 offset in the clean text (ADR 0031).
 */
export type InlineAction = {
  /** UTF-16 code unit offset in the clean message text. */
  at: number
  /** Registered action name (`[a-zA-Z0-9_.-]{1,64}`). */
  name: string
  /** Parsed arguments (defaults to `{}` when omitted). */
  args: unknown
}

export type InlineActionRejectedReason = 'unknown' | 'malformed' | 'limit' | 'unsafe'

/** A marker that matched the delimiters and was stripped, but not accepted as an action. */
export type InlineActionRejected = {
  /** UTF-16 offset where the marker stood in the clean text. */
  at: number
  /** Raw marker content (including delimiters). */
  raw: string
  /** Action name, when one could be parsed. */
  name?: string
  reason: InlineActionRejectedReason
}

export type InlineActionsOptions = {
  /**
   * Action names allowed in this turn. Unknown markers matching the delimiters
   * are still stripped so raw markers never leak to the UI or speech, and are
   * reported in `rejected` with `reason: 'unknown'`.
   * Without `known`, every syntactically valid, safe marker is accepted.
   */
  known?: Iterable<string> | ((name: string) => boolean)
  /** Opening and closing delimiters. Default `['[@', ']']`. */
  delimiters?: [open: string, close: string]
  /**
   * Accept v1 JSON payloads (`{"action":"name","params":...}`) inside the
   * delimiters (e.g. with `delimiters: ['[•', '•]']`). Default `false`.
   */
  legacyV1?: boolean
  /** Max accepted actions per message. Further valid markers are stripped with `reason: 'limit'`. Default 20. */
  maxPerMessage?: number
  /** Max length of a marker (including delimiters) while scanning. Default 1024. */
  maxMarkerLength?: number
  /** Max nesting depth of JSON arguments. Default 16. */
  maxDepth?: number
}

export type InlineActionsChunk = {
  text: string
  actions: InlineAction[]
  rejected: InlineActionRejected[]
}

/* -------------------------------------------------------------------------- */
/* Validation & wire sanitization                                             */
/* -------------------------------------------------------------------------- */

/** Checks whether a parsed JSON value is free of prototype-pollution keys and within `maxDepth`. */
function isSafeJsonValue(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object') return false
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isSafeJsonValue(item, maxDepth, depth + 1)) return false
    }
    return true
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) return false
    if (!isSafeJsonValue((value as Record<string, unknown>)[key], maxDepth, depth + 1)) return false
  }
  return true
}

/** Parses JSON while rejecting prototype-pollution keys even before object construction finishes. */
function safeParseJson(raw: string, maxDepth: number): { ok: true; value: unknown } | { ok: false; reason: 'malformed' | 'unsafe' } {
  let hasDangerousKey = false
  let parsed: unknown
  try {
    parsed = JSON.parse(raw, (key, value) => {
      if (DANGEROUS_KEYS.has(key)) hasDangerousKey = true
      return value
    })
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (hasDangerousKey || !isSafeJsonValue(parsed, maxDepth)) {
    return { ok: false, reason: 'unsafe' }
  }
  return { ok: true, value: parsed }
}

/** Whether a value is a well-formed, safe `InlineAction`. */
export function isInlineAction(value: unknown, maxDepth = DEFAULT_MAX_INLINE_ARGS_DEPTH): value is InlineAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (!Number.isInteger(v.at) || (v.at as number) < 0) return false
  if (typeof v.name !== 'string' || !ACTION_NAME.test(v.name)) return false
  const args = v.args === undefined ? {} : v.args
  return isSafeJsonValue(args, maxDepth)
}

/**
 * Reads an inline action that came over the wire: keeps only `{ at, name, args }`
 * with valid types, safe JSON arguments and non-negative integer `at`.
 * Returns `undefined` when malformed or unsafe. For transports.
 */
export function toInlineAction(
  value: unknown,
  options: { maxDepth?: number } = {},
): InlineAction | undefined {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_INLINE_ARGS_DEPTH
  if (!isInlineAction(value, maxDepth)) return undefined
  const v = value as InlineAction
  return {
    at: v.at,
    name: v.name,
    args: v.args === undefined ? {} : v.args,
  }
}

/* -------------------------------------------------------------------------- */
/* Streaming extractor                                                        */
/* -------------------------------------------------------------------------- */

type FindCloseResult =
  | { kind: 'found'; end: number; bodyEnd: number }
  | { kind: 'need_more' }
  | { kind: 'abort' }

function hasValidNameAndRootJsonObject(body: string, maxDepth: number): boolean {
  const trimmed = body.trim()
  if (!trimmed || trimmed.startsWith('{')) return false
  let split = 0
  while (split < trimmed.length && !/\s/.test(trimmed[split]!)) split++
  const name = trimmed.slice(0, split)
  if (!ACTION_NAME.test(name)) return false
  const rest = trimmed.slice(split).trim()
  if (!rest.startsWith('{')) return false
  return safeParseJson(rest, maxDepth).ok
}

/**
 * Finds the closing delimiter for a marker starting at `i` in `s`, respecting
 * JSON string literals and `{}` / `[]` nesting depth so `close` inside strings
 * or nested JSON values does not end the marker early.
 *
 * Also prevents swallowing a subsequent `open` delimiter and, for the default
 * `['[@', ']']` delimiters, recovers when a model omits the closing `]` right
 * after a complete, safe root JSON object `{...}`.
 */
function findClose(
  s: string,
  i: number,
  open: string,
  close: string,
  maxLen: number,
  final: boolean,
  maxDepth: number,
): FindCloseResult {
  const isDefault = open === '[@' && close === ']'
  const openCanAppearInJson = JSON_STRUCTURAL_CHARS.test(open)
  let j = i + open.length
  const limit = Math.min(s.length, i + maxLen)
  let inString = false
  let escaped = false
  let braceDepth = 0
  let bracketDepth = 0

  while (j < limit) {
    const ch = s[j]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      j++
      continue
    }

    if (braceDepth === 0 && bracketDepth === 0) {
      if (s.startsWith(close, j)) {
        return j + close.length <= i + maxLen
          ? { kind: 'found', end: j + close.length, bodyEnd: j }
          : { kind: 'abort' }
      }
      // Partial close at the very end of the buffer: wait for more input if within maxLen.
      if (!final && j + close.length > s.length && close.startsWith(s.slice(j))) {
        return j + close.length <= i + maxLen ? { kind: 'need_more' } : { kind: 'abort' }
      }
    }

    // Never swallow a new opening delimiter outside a JSON string.
    if ((!openCanAppearInJson || (braceDepth === 0 && bracketDepth === 0)) && s.startsWith(open, j)) {
      return { kind: 'abort' }
    }

    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      braceDepth++
    } else if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth--
        if (
          isDefault &&
          braceDepth === 0 &&
          bracketDepth === 0 &&
          hasValidNameAndRootJsonObject(s.slice(i + open.length, j + 1), maxDepth)
        ) {
          const jsonEnd = j + 1
          let k = jsonEnd
          while (k < limit && (s.charCodeAt(k) === 0x20 || s.charCodeAt(k) === 0x09)) k++
          if (k < limit && s.startsWith(close, k) && k + close.length <= i + maxLen) {
            return { kind: 'found', end: k + close.length, bodyEnd: k }
          }
          if (k === s.length && !final && k + close.length <= i + maxLen) {
            return { kind: 'need_more' }
          }
          return { kind: 'found', end: jsonEnd, bodyEnd: jsonEnd }
        }
      }
    } else if (ch === '[') {
      bracketDepth++
    } else if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--
    }
    j++
  }

  return !final && s.length - i < maxLen ? { kind: 'need_more' } : { kind: 'abort' }
}

function parseBody(
  body: string,
  legacyV1: boolean,
  maxDepth: number,
):
  | { ok: true; name: string; args: unknown }
  | { ok: false; reason: 'malformed' | 'unsafe'; name?: string } {
  const trimmed = body.trim()
  if (!trimmed) return { ok: false, reason: 'malformed' }

  // Legacy v1 JSON payload: `{"action":"plugin.fn","params":...}`
  if (trimmed.startsWith('{')) {
    if (!legacyV1) return { ok: false, reason: 'malformed' }
    const parsed = safeParseJson(trimmed, maxDepth)
    if (!parsed.ok) return parsed
    if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      return { ok: false, reason: 'malformed' }
    }
    const obj = parsed.value as Record<string, unknown>
    if (typeof obj.action !== 'string' || !ACTION_NAME.test(obj.action)) {
      return { ok: false, reason: 'malformed' }
    }
    return {
      ok: true,
      name: obj.action,
      args: obj.params === undefined ? {} : obj.params,
    }
  }

  // Standard v2 syntax: `name` or `name <json>`
  let split = 0
  while (split < trimmed.length && !/\s/.test(trimmed[split]!)) split++
  const name = trimmed.slice(0, split)
  if (!ACTION_NAME.test(name)) return { ok: false, reason: 'malformed' }
  const rest = trimmed.slice(split).trim()
  if (!rest) return { ok: true, name, args: {} }

  const parsed = safeParseJson(rest, maxDepth)
  if (!parsed.ok) return { ok: false, reason: parsed.reason, name }
  return { ok: true, name, args: parsed.value }
}

/**
 * Removes inline action markers such as `[@wink]` or `[@open_gallery {"id":"a"}]`
 * from streamed text and returns positioned actions with exact UTF-16 offsets in
 * the clean text (ADR 0031).
 *
 * `push(delta)` returns the clean text safe to emit now (holding split markers
 * and immediately preceding horizontal spaces so removed markers leave no double
 * spaces), accepted `actions`, and `rejected` markers (still stripped so raw
 * markers never leak to the UI, captions or speech). `end()` flushes.
 */
export function inlineActions(options: InlineActionsOptions = {}) {
  const [open, close] = options.delimiters ?? ['[@', ']']
  if (!open || !close) throw new Error('[h4b] inlineActions: delimiters must be non-empty strings.')
  const legacyV1 = options.legacyV1 === true
  const maxPerMessage = options.maxPerMessage ?? DEFAULT_MAX_INLINE_ACTIONS
  const maxLen = Math.max(open.length + close.length + 1, options.maxMarkerLength ?? DEFAULT_MAX_INLINE_MARKER_LENGTH)
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_INLINE_ARGS_DEPTH
  const known = options.known
  const accepts =
    typeof known === 'function' ? known : known ? ((ids) => (id: string) => ids.has(id))(new Set(known)) : () => true

  let pending = ''
  /** Trailing horizontal spaces not emitted yet: a marker may follow and drop them. */
  let held = ''
  /** True at start of text or right after a newline, before any non-space output. */
  let atLineStart = true
  /** Drops horizontal spaces immediately after a marker removed at line start. */
  let skipLeadingSpaces = false
  let emitted = 0
  let acceptedCount = 0

  const run = (final: boolean): InlineActionsChunk => {
    let out = ''
    const actions: InlineAction[] = []
    const rejected: InlineActionRejected[] = []
    let i = 0
    const s = pending

    while (i < s.length) {
      if (s[i] === open[0]) {
        if (!s.startsWith(open, i)) {
          if (!final && open.startsWith(s.slice(i)) && s.length - i < open.length) break
        } else {
          const match = findClose(s, i, open, close, maxLen, final, maxDepth)
          if (match.kind === 'need_more' && !final) break
          if (match.kind === 'found') {
            held = ''
            if (atLineStart) skipLeadingSpaces = true
            const raw = s.slice(i, match.end)
            const body = s.slice(i + open.length, match.bodyEnd)
            const at = emitted + out.length
            const parsed = parseBody(body, legacyV1, maxDepth)
            if (!parsed.ok) {
              rejected.push({ at, raw, ...(parsed.name ? { name: parsed.name } : {}), reason: parsed.reason })
            } else if (!accepts(parsed.name)) {
              rejected.push({ at, raw, name: parsed.name, reason: 'unknown' })
            } else if (acceptedCount >= maxPerMessage) {
              rejected.push({ at, raw, name: parsed.name, reason: 'limit' })
            } else {
              acceptedCount++
              actions.push({ at, name: parsed.name, args: parsed.args })
            }
            i = match.end
            continue
          }
        }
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
    emitted += out.length
    return { text: out, actions, rejected }
  }

  return {
    push(delta: string): InlineActionsChunk {
      pending += delta
      return run(false)
    },
    end(): InlineActionsChunk {
      return run(true)
    },
  }
}

/** `inlineActions` over a whole text at once. */
export function stripInlineActions(text: string, options?: InlineActionsOptions): InlineActionsChunk {
  const stream = inlineActions(options)
  const a = stream.push(text)
  const b = stream.end()
  return {
    text: a.text + b.text,
    actions: [...a.actions, ...b.actions],
    rejected: [...a.rejected, ...b.rejected],
  }
}

/* -------------------------------------------------------------------------- */
/* Composing media + inline actions + citations with exact UTF-16 offsets     */
/* -------------------------------------------------------------------------- */

export type ComposeInlineOptions = {
  media?: InlineMediaOptions | boolean
  actions?: InlineActionsOptions | boolean
  citations?: InlineCitationsOptions | boolean
}

export type ComposeInlineChunk = {
  text: string
  mediaIds: string[]
  actions: InlineAction[]
  rejected: InlineActionRejected[]
  citations: Citation[]
}

/**
 * Composes `inlineMedia`, `inlineActions` and `inlineCitations` in one
 * streaming pipeline while keeping UTF-16 offsets exact for **both** inline
 * actions and citations against the final clean text (ADR 0031).
 */
export function composeInline(options: ComposeInlineOptions = {}) {
  const mediaStream = options.media ? inlineMedia(options.media === true ? {} : options.media) : undefined
  const actionsStream = options.actions ? inlineActions(options.actions === true ? {} : options.actions) : undefined
  const citationsStream = options.citations
    ? inlineCitations(options.citations === true ? {} : options.citations)
    : undefined

  let actionsEmitted = 0
  let finalEmitted = 0

  const feedCitations = (
    chunkText: string,
    chunkActions: InlineAction[],
    chunkRejected: InlineActionRejected[],
    isEnd: boolean,
  ): { text: string; actions: InlineAction[]; rejected: InlineActionRejected[]; citations: Citation[] } => {
    if (!citationsStream) {
      actionsEmitted += chunkText.length
      finalEmitted += chunkText.length
      return { text: chunkText, actions: chunkActions, rejected: chunkRejected, citations: [] }
    }

    const base = actionsEmitted
    actionsEmitted += chunkText.length

    // Collect every event point (actions + rejected) sorted by local offset in `chunkText`.
    type Mark = { local: number; kind: 'action'; item: InlineAction } | { local: number; kind: 'rejected'; item: InlineActionRejected }
    const marks: Mark[] = [
      ...chunkActions.map((item): Mark => ({ local: Math.max(0, Math.min(chunkText.length, item.at - base)), kind: 'action', item })),
      ...chunkRejected.map((item): Mark => ({ local: Math.max(0, Math.min(chunkText.length, item.at - base)), kind: 'rejected', item })),
    ].sort((a, b) => a.local - b.local)

    let out = ''
    const citations: Citation[] = []
    const actions: InlineAction[] = []
    const rejected: InlineActionRejected[] = []
    let cursor = 0

    for (const mark of marks) {
      if (mark.local > cursor) {
        const piece = chunkText.slice(cursor, mark.local)
        const c = citationsStream.push(piece)
        out += c.text
        finalEmitted += c.text.length
        citations.push(...c.citations)
        cursor = mark.local
      }
      const adjustedAt = finalEmitted
      if (mark.kind === 'action') actions.push({ ...mark.item, at: adjustedAt })
      else rejected.push({ ...mark.item, at: adjustedAt })
    }

    if (cursor < chunkText.length) {
      const rest = chunkText.slice(cursor)
      const c = citationsStream.push(rest)
      out += c.text
      finalEmitted += c.text.length
      citations.push(...c.citations)
    }

    if (isEnd) {
      const c = citationsStream.end()
      out += c.text
      finalEmitted += c.text.length
      citations.push(...c.citations)
    }

    return { text: out, actions, rejected, citations }
  }

  const process = (delta: string | null): ComposeInlineChunk => {
    const isEnd = delta === null
    let mediaIds: string[] = []
    let textAfterMedia: string

    if (mediaStream) {
      const m = isEnd ? mediaStream.end() : mediaStream.push(delta)
      mediaIds = m.mediaIds
      textAfterMedia = m.text
    } else {
      textAfterMedia = delta ?? ''
    }

    if (!actionsStream) {
      if (!citationsStream) {
        finalEmitted += textAfterMedia.length
        return { text: textAfterMedia, mediaIds, actions: [], rejected: [], citations: [] }
      }
      const c = isEnd ? citationsStream.end() : citationsStream.push(textAfterMedia)
      finalEmitted += c.text.length
      return { text: c.text, mediaIds, actions: [], rejected: [], citations: c.citations }
    }

    let text = ''
    const actions: InlineAction[] = []
    const rejected: InlineActionRejected[] = []
    const citations: Citation[] = []

    if (textAfterMedia) {
      const a = actionsStream.push(textAfterMedia)
      const r = feedCitations(a.text, a.actions, a.rejected, false)
      text += r.text
      actions.push(...r.actions)
      rejected.push(...r.rejected)
      citations.push(...r.citations)
    }

    if (isEnd) {
      const a = actionsStream.end()
      const r = feedCitations(a.text, a.actions, a.rejected, true)
      text += r.text
      actions.push(...r.actions)
      rejected.push(...r.rejected)
      citations.push(...r.citations)
    }

    return { text, mediaIds, actions, rejected, citations }
  }

  return {
    push(delta: string): ComposeInlineChunk {
      return process(delta)
    },
    end(): ComposeInlineChunk {
      return process(null)
    },
  }
}
