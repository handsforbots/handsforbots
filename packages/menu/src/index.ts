import { definePlugin, textOf, type Match, type Signal } from '@handsforbots/core'
import { fuzzyRank, normalize, similarity, type FuzzyEntry, type FuzzyResult } from './fuzzy.js'
import { DEFAULT_FILLERS, DEFAULT_UNITS, forLanguage, tokenize } from './parse.js'
import { byLanguage, fillSlots, placeholder, readValue, type Filled, type Slot, type SlotContext, type SlotType } from './slots.js'

export {
  DEFAULT_FILLERS,
  DEFAULT_UNITS,
  parseDigits,
  parseMoney,
  parseNumber,
  parseQuantity,
  tokenize,
  unitOf,
  type Quantity,
  type Token,
} from './parse.js'
export type { Slot, SlotType } from './slots.js'
export { distance, fuzzyBest, fuzzyRank, normalize, similarity, type FuzzyEntry, type FuzzyOptions, type FuzzyResult } from './fuzzy.js'

export type CommandArgs = unknown | ((captured: Record<string, string>) => unknown)

export type Command = {
  /** Registered action this command runs. */
  action: string
  /** Label for palettes and suggestions. */
  label?: string
  /** `/name` triggers; the rest of the line is captured as `rest`. */
  slash?: string | string[]
  /**
   * Full-sentence patterns. Strings use `{name}` placeholders
   * ("mostrar pedidos {status}"), optionally typed (`{qty:number}`, `money`,
   * `quantity`); RegExps use named groups.
   */
  patterns?: (string | RegExp)[]
  /**
   * Opening templates for a command with `slots`: "no item {item:number}".
   * The rest of the sentence is read as slots. Without a trigger, the
   * sentence must start with a slot keyword (after fillers).
   */
  trigger?: string[]
  /**
   * Values introduced by keywords, in any order and any subset:
   * `{ nome: { keywords: ['nome', 'produto'] }, preco: { keywords: ['preço'], type: 'money' } }`
   * reads "nome para arroz e preço 39,90" → `{ nome: 'arroz', preco: 39.9 }`.
   */
  slots?: Record<string, Slot>
  /** Extra words allowed between the trigger and the first keyword ("alterar", "mudar"). */
  fillers?: string[]
  /** Short phrases matched with typo tolerance, optionally per language. */
  phrases?: string[] | Record<string, string[]>
  /** Static args, or built from captured placeholders, slots and `rest`. */
  args?: CommandArgs
  /** Confirmation shown (and spoken) after the action runs. */
  reply?: (result: unknown, args: unknown) => string | undefined
}

export type MenuOptions = {
  commands?: Command[]
  /** Picks per-language phrases, e.g. 'pt-br' (falls back to 'pt', then all). */
  language?: string
  /** Minimum fuzzy similarity. Default 0.8. */
  fuzzyThreshold?: number
  /** Longer inputs skip fuzzy matching. Default 6 words. */
  maxFuzzyWords?: number
  /**
   * The best command must beat the runner-up (a different command) by this
   * much; otherwise the input is uncertain. Default 0.05.
   */
  fuzzyMargin?: number
  /**
   * What to do with uncertain inputs: a fuzzy score between `askThreshold`
   * and `fuzzyThreshold`, or two commands within `fuzzyMargin`.
   * `'llm'` (default) sends them to the transport; `'ask'` replies
   * "did you mean…?" with the candidates as quick replies, without the LLM.
   */
  uncertain?: 'llm' | 'ask'
  /** Lowest fuzzy score that still asks (with `uncertain: 'ask'`). Default 0.6. */
  askThreshold?: number
  /** Text of the "did you mean…?" reply. Default per `language` (pt, es, en). */
  askText?: (phrases: string[]) => string
  /**
   * Words that make a short input a non-command ("não abrir detalhes"): when
   * the input has one that the matched phrase lacks, fuzzy matching skips it.
   * Default per `language` (pt, es, en; all of them without a language).
   */
  negations?: string[]
  /**
   * Typed text ending in "?" ("fechar modal?") is a question, not a command:
   * `'llm'` (default) skips fuzzy matching for it; `'command'` matches it.
   * Transcripts are never affected (recognizers add "?" on their own).
   */
  typedQuestions?: 'llm' | 'command'
  /**
   * Signal `source` values that may trigger slash, pattern and fuzzy matchers.
   * Default: widget, assistant-ui, react, voice, menu, shortcut (keyboard) and host (`ask`/`send`).
   */
  sources?: string[]
  /**
   * Named command sets, off until enabled (`menu.enable('edit-receipt')`):
   * the commands of one screen or step. Enabled sets are tried before the
   * always-on `commands`, the most recently enabled first.
   */
  sets?: Record<string, Command[]>
  /** Units for `quantity` slots: key → words. Default `DEFAULT_UNITS` (g, kg, ml, l, un). */
  units?: Record<string, string[]>
  /** Words with no value around slot values. Default `DEFAULT_FILLERS` of the `language`. */
  fillers?: string[]
}

/** Action the menu runs to ask "did you mean…?" for uncertain inputs. */
export const CLARIFY_ACTION = 'menu.clarify'

const NEGATIONS: Record<string, string[]> = {
  pt: ['não', 'nunca', 'jamais', 'nem'],
  es: ['no', 'nunca', 'jamás', 'ni'],
  en: ['not', 'never', "don't", 'dont', "doesn't", "didn't", "won't", 'no'],
}

const ASK_TEXT: Record<string, (or: string) => string> = {
  pt: (list) => `Você quis dizer ${list}?`,
  es: (list) => `¿Quisiste decir ${list}?`,
  en: (list) => `Did you mean ${list}?`,
}
const OR: Record<string, string> = { pt: 'ou', es: 'o', en: 'or' }

const DEFAULT_MENU_SOURCES = ['widget', 'assistant-ui', 'react', 'voice', 'menu', 'shortcut', 'host'] as const

export type Suggestion = { command: Command; label: string; score: number }

export type MenuService = {
  /** Adds an always-on command; returns a function that removes it. */
  add(command: Command): () => void
  /** Commands in effect now: enabled sets first, then the always-on ones. */
  list(): Command[]
  /**
   * Turns a command set on; returns a function that turns it off again.
   * Calls stack: the set stays on until every returned function ran (or
   * `disable`). A name with no set yet takes effect once `define`d.
   */
  enable(name: string): () => void
  /** Turns a command set off, however many times it was enabled. */
  disable(name: string): void
  /** Defines (or replaces) a command set at runtime; returns a function that removes it. */
  define(name: string, commands: Command[]): () => void
  /** Names of the enabled sets, most recent first. */
  enabled(): string[]
  /** Ranked commands for what the user is typing or saying (palettes, autocomplete). */
  suggest(text: string, limit?: number): Suggestion[]
  /**
   * Builds a signal that runs a command explicitly (buttons, palette, quick
   * replies). The label is kept as text so history reads naturally.
   */
  commandSignal(action: string, args?: unknown, label?: string): Omit<Signal, 'id' | 'timestamp'>
}

declare module '@handsforbots/core' {
  interface Services {
    menu: MenuService
  }
}

export const menu = definePlugin<MenuOptions | undefined>({
  name: 'menu',
  provides: ['menu'],
  apply(ctx, options = {}) {
    const service = createMenu(options)
    ctx.provide('menu', service.api)
    ctx.addMatcher({ name: 'menu.explicit', priority: -30, match: service.matchExplicit })
    ctx.addMatcher({ name: 'menu.pattern', priority: -20, match: service.matchPattern })
    ctx.addMatcher({ name: 'menu.slots', priority: -15, match: service.matchSlots })
    ctx.addMatcher({ name: 'menu.fuzzy', priority: -10, match: service.matchFuzzy })
    if (options.uncertain === 'ask') {
      ctx.registerAction({
        name: CLARIFY_ACTION,
        description: 'Asks the user which command they meant.',
        confirm: 'never',
        exposeTo: ['user'],
        handler: (args: unknown) => args,
      })
    }
  },
})

export function createMenu(options: MenuOptions = {}) {
  let commands: Command[] = [...(options.commands ?? [])]
  const sets = new Map<string, Command[]>(Object.entries(options.sets ?? {}))
  /** Set name → open enable() calls; insertion order is enable order. */
  const enabledSets = new Map<string, number>()
  const active = (): Command[] => [
    ...[...enabledSets.keys()].reverse().flatMap((name) => sets.get(name) ?? []),
    ...commands,
  ]
  const allowedSources = new Set(options.sources ?? DEFAULT_MENU_SOURCES)

  const phrasesOf = (command: Command): string[] => byLanguage(command.phrases, options.language)

  const slashesOf = (command: Command) =>
    (Array.isArray(command.slash) ? command.slash : command.slash ? [command.slash] : []).map((s) =>
      normalize(s.replace(/^\//, '')),
    )

  const base = options.language?.toLowerCase().split('-')[0]
  const negationWords = (options.negations ?? (base && NEGATIONS[base] ? NEGATIONS[base]! : [
    ...new Set(Object.values(NEGATIONS).flat().filter((w) => w !== 'no')),
  ])).map(normalize).filter(Boolean)
  const padded = (text: string) => ` ${normalize(text)} `
  /** A negation in the input that the phrase does not have ("não abrir" vs "abrir"). */
  const negates = (input: string, phrase: string) =>
    negationWords.some((word) => padded(input).includes(` ${word} `) && !padded(phrase).includes(` ${word} `))

  const askText = (phrases: string[]) => {
    if (options.askText) return options.askText(phrases)
    const lang = base && ASK_TEXT[base] ? base : 'en'
    const quoted = phrases.map((p) => `"${p}"`)
    const list = quoted.length > 1 ? `${quoted.slice(0, -1).join(', ')} ${OR[lang]} ${quoted.at(-1)}` : quoted[0]!
    return ASK_TEXT[lang]!(list)
  }

  const resolveArgs = (command: Command, captured: Record<string, unknown>) =>
    typeof command.args === 'function' ? (command.args as (c: Record<string, unknown>) => unknown)(captured) : (command.args ?? captured)

  const toMatch = (command: Command, captured: Record<string, unknown>, confidence: number): Match => {
    const args = resolveArgs(command, captured)
    return {
      action: command.action,
      args,
      confidence,
      reply: command.reply ? (result) => command.reply!(result, args) : undefined,
    }
  }

  const textInput = (signal: Signal): string | undefined =>
    signal.modality === 'text' || signal.modality === 'transcript' ? textOf(signal.parts).trim() : undefined

  const menuInput = (signal: Signal) => signal.modality === 'command' || (signal.source !== undefined && allowedSources.has(signal.source))

  const matchExplicit = (signal: Signal): Match | null => {
    if (!menuInput(signal)) return null
    if (signal.modality === 'command') {
      const data = signal.parts.find((p) => p.type === 'data' && p.name === 'command')
      if (data?.type !== 'data') return null
      const { action, args } = data.value as { action: string; args?: unknown }
      const command = active().find((c) => c.action === action)
      return { action, args: args ?? {}, confidence: 1, reply: command?.reply && ((r) => command.reply!(r, args)) }
    }
    const text = textInput(signal)
    if (!text?.startsWith('/')) return null
    const [head = '', ...rest] = text.slice(1).split(/\s+/)
    const name = normalize(head)
    const command = active().find((c) => slashesOf(c).includes(name))
    return command ? toMatch(command, { rest: rest.join(' ') }, 1) : null
  }

  type Compiled = { regexp: RegExp; template: boolean; types: Record<string, SlotType> }
  const compiled = new WeakMap<Command, Compiled[]>()
  const patternsOf = (command: Command): Compiled[] => {
    let list = compiled.get(command)
    if (!list) {
      list = (command.patterns ?? []).map((p) =>
        typeof p === 'string' ? { ...templateToRegExp(p), template: true } : { regexp: p, template: false, types: {} },
      )
      compiled.set(command, list)
    }
    return list
  }

  const matchPattern = (signal: Signal): Match | null => {
    if (!menuInput(signal)) return null
    const text = textInput(signal)
    if (!text) return null
    const normalized = normalize(text)
    for (const command of active()) {
      for (const { regexp, template, types } of patternsOf(command)) {
        // Templates match normalized text (case/accent-insensitive, so captures are normalized too).
        const found = template ? regexp.exec(normalized) : (regexp.exec(text) ?? regexp.exec(normalized))
        if (!found) continue
        const captured: Record<string, unknown> = { ...found.groups }
        let typed = true
        for (const [name, type] of Object.entries(types)) {
          const value = readValue(type, tokenize(String(captured[name] ?? ''), options.language), slotContext)
          if (value === undefined) typed = false
          else captured[name] = value
        }
        if (typed) return toMatch(command, captured, 1)
      }
    }
    return null
  }

  const slotContext: SlotContext = {
    language: options.language,
    units: options.units ?? DEFAULT_UNITS,
    fillers: new Set((options.fillers ?? forLanguage(DEFAULT_FILLERS, options.language)).map(normalize)),
  }

  /**
   * Commands with `slots` or `trigger`: the first one that reads the whole
   * sentence, preferring a matched trigger, then more slots filled.
   */
  const matchSlots = (signal: Signal): Match | null => {
    if (!menuInput(signal)) return null
    const text = textInput(signal)
    if (!text || text.startsWith('/')) return null
    let best: { command: Command; filled: Filled } | undefined
    const rank = (f: Filled) => (f.triggered ? 1000 : 0) + f.slots
    for (const command of active()) {
      if (!command.slots && !command.trigger) continue
      const filled = fillSlots(command, text, slotContext)
      if (filled && (!best || rank(filled) > rank(best.filled))) best = { command, filled }
    }
    return best ? toMatch(best.command, best.filled.args, 1) : null
  }

  const matchFuzzy = (signal: Signal): Match | null => {
    if (!menuInput(signal)) return null
    const text = textInput(signal)
    if (!text || text.startsWith('/')) return null
    if (signal.modality === 'text' && text.endsWith('?') && options.typedQuestions !== 'command') return null
    const entries: FuzzyEntry<Command>[] = active().flatMap((command) =>
      phrasesOf(command).map((phrase) => ({ phrase, value: command })),
    )
    const ranked = fuzzyRank(text, entries, { maxWords: options.maxFuzzyWords }).filter((r) => !negates(text, r.phrase))
    const [best, second] = ranked
    if (!best) return null
    const threshold = options.fuzzyThreshold ?? 0.8
    const close = second !== undefined && best.score - second.score < (options.fuzzyMargin ?? 0.05)
    if (best.score >= threshold && !close) return toMatch(best.value, {}, best.score)
    if (options.uncertain !== 'ask') return null
    const askFrom = Math.min(options.askThreshold ?? 0.6, threshold)
    const candidates = ranked.filter((r) => r.score >= askFrom && best.score - r.score < 0.2).slice(0, 3)
    return candidates.length ? clarify(candidates) : null
  }

  /** "Did you mean…?" reply; each quick reply is a phrase, so choosing it (or saying it) matches exactly. */
  const clarify = (candidates: FuzzyResult<Command>[]): Match => {
    const choices = candidates.map((c) => ({ action: c.value.action, phrase: c.phrase, score: c.score }))
    const phrases = candidates.map((c) => c.phrase)
    return {
      action: CLARIFY_ACTION,
      args: { options: choices },
      confidence: 1,
      reply: () => askText(phrases),
      parts: [{ type: 'data', name: 'quick_replies', value: phrases.map((label) => ({ label })) }],
    }
  }

  const api: MenuService = {
    add(command) {
      commands = [...commands, command]
      return () => {
        commands = commands.filter((c) => c !== command)
      }
    },
    list: active,
    enable(name) {
      enabledSets.set(name, (enabledSets.get(name) ?? 0) + 1)
      // Re-enabling makes the set the most recent.
      const count = enabledSets.get(name)!
      enabledSets.delete(name)
      enabledSets.set(name, count)
      let open = true
      return () => {
        if (!open) return
        open = false
        const left = (enabledSets.get(name) ?? 0) - 1
        if (left > 0) enabledSets.set(name, left)
        else enabledSets.delete(name)
      }
    },
    disable(name) {
      enabledSets.delete(name)
    },
    define(name, list) {
      sets.set(name, list)
      return () => {
        if (sets.get(name) === list) sets.delete(name)
      }
    },
    enabled: () => [...enabledSets.keys()].reverse(),
    suggest(input, limit = 5) {
      const text = normalize(input.replace(/^\//, ''))
      const scored: Suggestion[] = []
      for (const command of active()) {
        const candidates = [...slashesOf(command), ...phrasesOf(command).map(normalize), normalize(command.label ?? '')].filter(Boolean)
        let score = 0
        for (const candidate of candidates) {
          if (!text) score = Math.max(score, 0.1)
          else if (candidate.startsWith(text)) score = Math.max(score, 0.9 + text.length / candidate.length / 10)
          else if (candidate.includes(text)) score = Math.max(score, 0.7)
          else score = Math.max(score, similarity(text, candidate.slice(0, Math.max(text.length, 1))) * 0.8)
        }
        if (score >= 0.5 || !text) {
          scored.push({ command, label: command.label ?? phrasesOf(command)[0] ?? `/${slashesOf(command)[0] ?? command.action}`, score })
        }
      }
      return scored.sort((a, b) => b.score - a.score).slice(0, limit)
    },
    commandSignal: (action, args, label) => ({
      kind: 'trigger',
      modality: 'command',
      source: 'menu',
      parts: [
        ...(label ? [{ type: 'text' as const, text: label }] : []),
        { type: 'data', name: 'command', value: { action, args } },
      ],
    }),
  }

  return { api, matchExplicit, matchPattern, matchSlots, matchFuzzy }
}

/** "mostrar pedidos {status}" → /^mostrar pedidos (?<status>.+?)$/ over normalized text; `{n:number}` is typed. */
function templateToRegExp(template: string): { regexp: RegExp; types: Record<string, SlotType> } {
  const names: string[] = []
  const types: Record<string, SlotType> = {}
  const marked = template.replace(/\{([\w:]+)\}/g, (_, spec: string) => {
    const { name, type } = placeholder(spec)
    if (type !== 'text') types[name] = type
    return ` h4bslot${names.push(name) - 1} `
  })
  const source = normalize(marked)
    .split(' ')
    .map((token) => {
      const slot = /^h4bslot(\d+)$/.exec(token)
      return slot ? `(?<${names[Number(slot[1])]}>.+?)` : token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    })
    .join(' ')
  return { regexp: new RegExp(`^${source}$`, 'u'), types }
}
