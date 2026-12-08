/**
 * For the backend (Node, Deno, edge): reads the `conversation.state` the page
 * sends (ADR 0019) and tells the model how to update it. No dependency on
 * the browser or on `@handsforbots/core`.
 *
 * The state comes from the browser, so anyone can edit it: treat it as what
 * the conversation says, not as authorization.
 */
import {
  CONFIDENCE,
  isRecord,
  STATE_KEY,
  STATE_SERVER_EFFECT,
  type Confidence,
  type Origin,
  type RejectReason,
  type Rejection,
  type Sections,
  type StateUpdate,
  type StateView,
  type ViewItem,
} from './shared.js'

export {
  conversationStatePrompt,
  conversationStateSchema,
  DEFAULT_SECTIONS,
  defineSections,
  modelSections,
  STATE_ACTION,
  STATE_KEY,
  STATE_SERVER_EFFECT,
  stateUpdateSchema,
  type AttrValue,
  type Confidence,
  type Origin,
  type Rejection,
  type Section,
  type Sections,
  type StateOp,
  type StatePromptOptions,
  type StateUpdate,
  type StateView,
  type ViewItem,
} from './shared.js'

export type ReadStateOptions = {
  /**
   * Sections kept (others are dropped). Default: all. Pass the declared
   * sections (the same object the page uses, see `defineSections`) to get a
   * typed view: every declared section is present (`null` or `[]` when
   * empty), a value of the wrong kind is dropped, and so is text outside a
   * section's `values`.
   */
  sections?: readonly string[] | Sections
  /** Most sections kept. Default 64. */
  maxSections?: number
  /** Most items per section. Default 100. */
  maxItems?: number
  /** Most characters in a text. Default 2000. */
  maxChars?: number
}

/** A `StateView` whose sections follow their declaration: a value section is an item or null, a list an array. */
export type TypedStateView<S extends Sections> = Omit<StateView, 'sections'> & {
  sections: { [K in keyof S]: S[K]['kind'] extends 'value' ? ViewItem | null : ViewItem[] }
}

const ORIGINS: readonly Origin[] = ['user', 'assistant', 'tool', 'app', 'server', 'unsourced']
const RESERVED_SECTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const REJECT_REASONS = new Set<RejectReason>([
  'invalid',
  'unknown-section',
  'unknown-item',
  'not-allowed-value',
  'too-long',
  'evidence-required',
  'evidence-not-found',
  'quote-not-found',
  'user-stated',
  'locked',
  'stale',
  'duplicate',
  'section-full',
  'reason-required',
  'screened',
  'over-budget',
  'too-many-removals',
  'server-owned',
  'model-owned',
])

/**
 * Finds and checks the state in what the transport sent:
 * - the AG-UI `context` array (`{ description, value: 'conversation.state: {…}' }`);
 * - the context object of `@handsforbots/transport-http` (`{ 'conversation.state': [{…}] }`);
 * - an array of H4B signals (a `data` part named `conversation.state`);
 * - the value itself, as an object or a string.
 *
 *   const state = readConversationState(input.context)
 *   const project = state?.sections.topic
 *
 * Returns undefined when there is none; drops malformed items. Never throws.
 */
export function readConversationState<const S extends Sections>(source: unknown, options: ReadStateOptions & { sections: S }): TypedStateView<S> | undefined
export function readConversationState(source: unknown, options?: ReadStateOptions): StateView | undefined
export function readConversationState(source: unknown, options: ReadStateOptions = {}): StateView | undefined {
  const raw = locate(source)
  if (!isRecord(raw) || !isRecord(raw.sections) || !Number.isInteger(raw.revision) || (raw.revision as number) < 0) return undefined
  const maxItems = options.maxItems ?? 100
  const maxChars = options.maxChars ?? 2000
  const maxSections = options.maxSections ?? 64
  const declared = isRecord(options.sections) && !Array.isArray(options.sections) ? (options.sections as Sections) : undefined
  const allowed = declared ? Object.keys(declared) : (options.sections as readonly string[] | undefined)
  const sections = Object.create(null) as StateView['sections']
  let keptSections = 0
  for (const [name, value] of Object.entries(raw.sections)) {
    if (RESERVED_SECTION_KEYS.has(name)) continue
    if (allowed && !allowed.includes(name)) continue
    if (keptSections >= maxSections) continue
    if (value === null) sections[name] = null
    else if (Array.isArray(value)) sections[name] = value.slice(0, maxItems).map((v) => item(v, maxChars)).filter((v): v is ViewItem => !!v)
    else {
      const one = item(value, maxChars)
      if (one) sections[name] = one
    }
    keptSections++
  }
  if (declared) {
    for (const [name, spec] of Object.entries(declared)) {
      if (RESERVED_SECTION_KEYS.has(name)) continue
      const value = Object.hasOwn(sections, name) ? sections[name] : undefined
      const fits = (entry: ViewItem) => !spec.values || spec.values.includes(entry.text)
      if (spec.kind === 'value') sections[name] = value && !Array.isArray(value) && fits(value) ? value : null
      else sections[name] = Array.isArray(value) ? value.filter(fits) : []
    }
  }
  const view: StateView = { revision: raw.revision as number, sections }
  for (const key of ['rejected', 'serverRejected'] as const) {
    const list = raw[key]
    if (!Array.isArray(list)) continue
    const entries = list.map(rejectionEntry).filter((r): r is Rejection => !!r).slice(0, 50)
    if (entries.length) view[key] = entries
  }
  return view
}

/**
 * The AG-UI event that writes the server's sections (`writer: 'server'`)
 * mid-run: a `CUSTOM` `h4b.ui.effect` named `conversation.state.server`. The
 * page applies it as soon as it arrives, so the next request of the same
 * turn already carries it. Other transports send a `ui.effect` with the same
 * name and value.
 *
 *   send(conversationStatePatch({ base: state.revision, ops: [{ op: 'set', section: 'searchFocus', text: 'Terraform' }] }))
 */
export function conversationStatePatch(update: StateUpdate): { type: 'CUSTOM'; name: 'h4b.ui.effect'; value: { name: typeof STATE_SERVER_EFFECT; value: StateUpdate } } {
  return { type: 'CUSTOM', name: 'h4b.ui.effect', value: { name: STATE_SERVER_EFFECT, value: update } }
}

/** Items of every section, flattened, optionally only those of one scope (`'acme'`). */
export function stateItems(view: StateView | undefined, filter: { scope?: string } = {}): Array<ViewItem & { section: string }> {
  if (!view) return []
  const out: Array<ViewItem & { section: string }> = []
  for (const [section, value] of Object.entries(view.sections)) {
    for (const entry of value === null ? [] : Array.isArray(value) ? value : [value]) {
      if (filter.scope === undefined || entry.scope === filter.scope) out.push({ ...entry, section })
    }
  }
  return out
}

function rejectionEntry(value: unknown): Rejection | undefined {
  if (!isRecord(value) || !Number.isInteger(value.index)) return undefined
  const reason = value.reason
  if (typeof reason !== 'string' || !REJECT_REASONS.has(reason as RejectReason)) return undefined
  const out: Rejection = { index: value.index as number, reason: reason as RejectReason }
  if (typeof value.op === 'string' && value.op.length <= 32) out.op = value.op
  if (typeof value.section === 'string' && value.section.length <= 64) out.section = value.section
  if (typeof value.id === 'string' && value.id.length <= 64) out.id = value.id
  if (typeof value.detail === 'string') out.detail = value.detail.slice(0, 500)
  return out
}

function item(value: unknown, maxChars: number): ViewItem | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.text !== 'string') return undefined
  if (value.text.length > maxChars || value.id.length > 64) return undefined
  const origin = ORIGINS.includes(value.origin as Origin) ? (value.origin as Origin) : 'unsourced'
  const confidence = CONFIDENCE.includes(value.confidence as Confidence) ? (value.confidence as Confidence) : 'low'
  const out: ViewItem = { id: value.id, text: value.text, origin, confidence }
  if (typeof value.scope === 'string' && value.scope.length <= 64) out.scope = value.scope
  if (isRecord(value.attrs)) {
    const attrs = Object.entries(value.attrs).filter(
      ([k, v]) => k.length <= 32 && (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 200)),
    )
    if (attrs.length) out.attrs = Object.fromEntries(attrs.slice(0, 16)) as ViewItem['attrs']
  }
  if (Array.isArray(value.src)) {
    const src = value.src.filter((s): s is string => typeof s === 'string' && s.length <= 128).slice(0, 10)
    if (src.length) out.src = src
  }
  if (typeof value.stated === 'string' && !Number.isNaN(Date.parse(value.stated))) out.stated = value.stated
  if (value.locked === true) out.locked = true
  return out
}

function parse(text: string): unknown {
  const trimmed = text.trim()
  const body = trimmed.startsWith(`${STATE_KEY}:`) ? trimmed.slice(STATE_KEY.length + 1) : trimmed
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

function locate(source: unknown): unknown {
  if (typeof source === 'string') return parse(source)
  if (Array.isArray(source)) {
    for (const entry of source) {
      if (!isRecord(entry)) continue
      if (Array.isArray(entry.parts)) {
        const part = entry.parts.find((p: unknown) => isRecord(p) && p.type === 'data' && p.name === STATE_KEY)
        if (isRecord(part)) return part.value
        continue
      }
      if (typeof entry.value === 'string' && entry.value.trim().startsWith(`${STATE_KEY}:`)) return parse(entry.value)
    }
    return undefined
  }
  if (isRecord(source)) {
    if (Object.hasOwn(source, STATE_KEY)) {
      const value = source[STATE_KEY]
      return Array.isArray(value) ? value[0] : value
    }
    return source
  }
  return undefined
}
