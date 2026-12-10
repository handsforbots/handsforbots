import { normalize, similarity } from './fuzzy.js'
import { parseMoney, parseNumber, parseQuantity, startsNumber, tokenize, unitOf, type Token } from './parse.js'

/**
 * How a slot value is read. `'text'` keeps the words as said (case and
 * punctuation); `'number'`, `'money'` and `'quantity'` parse digits and
 * spoken numbers; `'flag'` is a keyword with no value (true when said);
 * `{ enum }` maps words to a key; a function gets the raw text and returns
 * the value, or undefined when it is not valid.
 */
export type SlotType =
  | 'text'
  | 'number'
  | 'money'
  | 'quantity'
  | 'flag'
  | { enum: Record<string, string[]> }
  | ((raw: string) => unknown)

export type Slot = {
  /** Words that introduce the value ("preço", "valor"), optionally per language. */
  keywords: string[] | Record<string, string[]>
  /** Default `'text'`. */
  type?: SlotType
}

export type SlotContext = {
  language?: string
  units: Record<string, string[]>
  fillers: Set<string>
}

/** Every argument read: trigger placeholders and slots, by name. */
export type Filled = { args: Record<string, unknown>; triggered: boolean; slots: number }

export function byLanguage<T>(value: T[] | Record<string, T[]> | undefined, language?: string): T[] {
  if (!value) return []
  if (Array.isArray(value)) return value
  const lang = language?.toLowerCase()
  if (lang && value[lang]) return value[lang]!
  const base = lang?.split('-')[0]
  if (base && value[base]) return value[base]!
  return Object.values(value).flat()
}

type Part = { literal: string } | { name: string; type: SlotType }

const SLOT_TYPES = new Set(['text', 'number', 'money', 'quantity'])

/** "{item:number}" → name and type; unknown types are text. */
export function placeholder(spec: string): { name: string; type: SlotType } {
  const [name = '', type = 'text'] = spec.split(':')
  return { name, type: SLOT_TYPES.has(type) ? (type as SlotType) : 'text' }
}

/** "no item {item:number}" → literals (normalized words) and placeholders. */
export function compileTemplate(template: string): Part[] {
  const parts: Part[] = []
  for (const piece of template.split(/(\{[\w:]+\})/)) {
    const slot = /^\{([\w:]+)\}$/.exec(piece)
    if (slot) parts.push(placeholder(slot[1]!))
    else for (const word of normalize(piece).split(' ').filter(Boolean)) parts.push({ literal: word })
  }
  return parts
}

/** Reads a value of `type` from tokens; undefined when it does not fit. */
export function readValue(type: SlotType, tokens: Token[], ctx: SlotContext): unknown {
  const raw = rawText(tokens)
  if (typeof type === 'function') return raw ? type(raw) : undefined
  if (type === 'flag') return tokens.length === 0 ? true : undefined
  if (!tokens.length) return undefined
  if (type === 'text') return raw || undefined
  if (type === 'number') return parseNumber(tokens, ctx.language)
  if (type === 'money') return parseMoney(tokens, ctx.language)
  if (type === 'quantity') return parseQuantity(tokens, ctx.language, ctx.units)
  const said = tokens.map((t) => t.norm).join(' ')
  let best: { key: string; score: number } | undefined
  for (const [key, aliases] of Object.entries(type.enum)) {
    for (const alias of [key, ...aliases]) {
      const score = similarity(said, normalize(alias))
      if (score >= 0.8 && (!best || score > best.score)) best = { key, score }
    }
  }
  return best?.key
}

const rawText = (tokens: Token[]) =>
  tokens
    .map((t) => t.raw)
    .filter(Boolean)
    .join(' ')
    .replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/g, '')

/** Drops fillers at both ends, never a word that starts a number ("um quilo"). */
function trim(tokens: Token[], ctx: SlotContext, keepNumbers: boolean): Token[] {
  const removable = (t: Token) => ctx.fillers.has(t.norm) && !(keepNumbers && startsNumber(t, ctx.language))
  let from = 0
  let to = tokens.length
  while (from < to && removable(tokens[from]!)) from++
  while (to > from && removable(tokens[to - 1]!)) to--
  return tokens.slice(from, to)
}

/**
 * Matches a trigger template at the start of `tokens`. A placeholder before a
 * literal takes the shortest run up to it; the last one takes the longest run
 * its type reads (text: up to the first keyword).
 */
export function matchTrigger(
  parts: Part[],
  tokens: Token[],
  isKeyword: (index: number) => boolean,
  ctx: SlotContext,
): { args: Record<string, unknown>; end: number } | undefined {
  const args: Record<string, unknown> = {}
  const walk = (p: number, i: number): number | undefined => {
    if (p === parts.length) return i
    const part = parts[p]!
    if ('literal' in part) return tokens[i]?.norm === part.literal ? walk(p + 1, i + 1) : undefined
    const last = p === parts.length - 1
    if (last) {
      let limit = tokens.length
      if (part.type === 'text') for (let k = i; k < tokens.length; k++) if (isKeyword(k)) { limit = k; break }
      for (let end = limit; end > i; end--) {
        const value = readValue(part.type, trim(tokens.slice(i, end), ctx, true), ctx)
        if (value !== undefined) {
          args[part.name] = value
          return end
        }
      }
      return undefined
    }
    for (let end = i + 1; end <= tokens.length; end++) {
      const value = readValue(part.type, trim(tokens.slice(i, end), ctx, true), ctx)
      if (value === undefined) continue
      const done = walk(p + 1, end)
      if (done !== undefined) {
        args[part.name] = value
        return done
      }
    }
    return undefined
  }
  const end = walk(0, 0)
  return end === undefined ? undefined : { args, end }
}

export type SlotCommand = {
  trigger?: string[]
  slots?: Record<string, Slot>
  fillers?: string[]
}

/**
 * Reads a whole utterance as an optional trigger followed by keyword-led
 * values, in any order: "no item 2 alterar nome para arroz Camil e preço para
 * 39,90" → { item: 2, nome: 'arroz Camil', preco: 39.9 }. Words before the
 * first keyword must be fillers. Undefined when it does not fit.
 */
export function fillSlots(command: SlotCommand, text: string, ctx: SlotContext): Filled | undefined {
  const fillers = new Set([...ctx.fillers, ...(command.fillers ?? []).map(normalize)])
  const local: SlotContext = { ...ctx, fillers }
  const tokens = tokenize(text, ctx.language)
  if (!tokens.length) return undefined
  const slots = Object.entries(command.slots ?? {})
  const keywords = slots
    .flatMap(([name, slot]) =>
      byLanguage(slot.keywords, ctx.language).map((k) => ({ name, slot, words: normalize(k).split(' ').filter(Boolean) })),
    )
    .filter((k) => k.words.length)
    .sort((a, b) => b.words.length - a.words.length)
  const keywordAt = (i: number) => keywords.find((k) => k.words.every((w, j) => tokens[i + j]?.norm === w))

  let start = 0
  let args: Record<string, unknown> = {}
  const triggers = command.trigger ?? []
  if (triggers.length) {
    let found: { args: Record<string, unknown>; end: number } | undefined
    for (const template of triggers) {
      found = matchTrigger(compileTemplate(template), tokens, (i) => keywordAt(i) !== undefined, local)
      if (found) break
    }
    if (!found) return undefined
    start = found.end
    args = { ...found.args }
  }

  type Segment = { name: string; slot: Slot; tokens: Token[] }
  const before: Token[] = []
  const segments: Segment[] = []
  for (let i = start; i < tokens.length; ) {
    const current = segments.at(-1)
    const keyword = keywordAt(i)
    // "quantidade 1 unidade": a unit word right after a number stays in the quantity.
    const unitInQuantity =
      keyword && current?.slot.type === 'quantity' && current.tokens.length > 0 &&
      startsNumber(current.tokens.at(-1)!, ctx.language) &&
      unitOf(tokens.slice(i, i + keyword.words.length).map((t) => t.norm).join(' '), ctx.units) !== undefined
    if (keyword && !unitInQuantity) {
      segments.push({ name: keyword.name, slot: keyword.slot, tokens: [] })
      i += keyword.words.length
      continue
    }
    ;(current ? current.tokens : before).push(tokens[i]!)
    i++
  }

  if (before.some((t) => !fillers.has(t.norm))) return undefined
  if (!segments.length && !triggers.length) return undefined
  for (const segment of segments) {
    const type = segment.slot.type ?? 'text'
    const value = readValue(type, trim(segment.tokens, local, type !== 'text'), local)
    if (value === undefined) return undefined
    args[segment.name] = value
  }
  return { args, triggered: triggers.length > 0, slots: segments.length }
}

