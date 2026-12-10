import { normalize } from './fuzzy.js'

/**
 * A word of the input. `norm` is what keywords and literals compare against;
 * `raw` is the original text (kept for free-text values). Digits carry their
 * parsed `numeric` value ("39,90" → 39.9) and are not split by `normalize`.
 */
export type Token = { raw: string; norm: string; numeric?: number; digits?: string }

/** Measure units and the words that name them, after `normalize` (accents and case don't matter). */
export const DEFAULT_UNITS: Record<string, string[]> = {
  g: ['g', 'gr', 'grama', 'gramas', 'gram', 'grams', 'gramo', 'gramos'],
  kg: ['kg', 'quilo', 'quilos', 'kilo', 'kilos', 'quilograma', 'quilogramas', 'kilogram', 'kilograms', 'kilogramo', 'kilogramos'],
  ml: ['ml', 'mililitro', 'mililitros', 'milliliter', 'milliliters', 'millilitre', 'millilitres'],
  l: ['l', 'litro', 'litros', 'liter', 'liters', 'litre', 'litres'],
  un: ['un', 'und', 'unidade', 'unidades', 'unit', 'units', 'unidad', 'unidades'],
}

/** Words that carry no value: dropped at the edges of a value and allowed between a trigger and the first keyword. */
export const DEFAULT_FILLERS: Record<string, string[]> = {
  pt: ['e', 'para', 'pra', 'pro', 'com', 'o', 'a', 'os', 'as', 'de', 'do', 'da', 'no', 'na', 'é', 'por favor', 'agora', 'então'],
  es: ['y', 'para', 'con', 'el', 'la', 'los', 'las', 'de', 'del', 'en', 'es', 'por favor', 'ahora'],
  en: ['and', 'to', 'the', 'a', 'an', 'of', 'for', 'with', 'is', 'please', 'now'],
}

const WORDS: Record<string, Record<string, number>> = {
  pt: {
    zero: 0, um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9,
    dez: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16, dezasseis: 16,
    dezessete: 17, dezassete: 17, dezoito: 18, dezenove: 19, dezanove: 19,
    vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80, noventa: 90,
    cem: 100, cento: 100, duzentos: 200, duzentas: 200, trezentos: 300, trezentas: 300, quatrocentos: 400,
    quatrocentas: 400, quinhentos: 500, quinhentas: 500, seiscentos: 600, seiscentas: 600, setecentos: 700,
    setecentas: 700, oitocentos: 800, oitocentas: 800, novecentos: 900, novecentas: 900,
  },
  es: {
    cero: 0, uno: 1, un: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
    diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18,
    diecinueve: 19, veinte: 20, veintiuno: 21, veintiun: 21, veintiuna: 21, veintidos: 22, veintitres: 23,
    veinticuatro: 24, veinticinco: 25, veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29,
    treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
    cien: 100, ciento: 100, doscientos: 200, doscientas: 200, trescientos: 300, trescientas: 300,
    cuatrocientos: 400, cuatrocientas: 400, quinientos: 500, quinientas: 500, seiscientos: 600, seiscientas: 600,
    setecientos: 700, setecientas: 700, ochocientos: 800, ochocientas: 800, novecientos: 900, novecientas: 900,
  },
  en: {
    zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
    nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  },
}
const THOUSAND = new Set(['mil', 'thousand'])
const HUNDRED = new Set(['hundred'])
const CONNECTORS = new Set(['e', 'y', 'and'])
const DECIMAL_WORDS = new Set(['virgula', 'ponto', 'coma', 'punto', 'point'])
const CURRENCY_WORDS = new Set([
  '$', 'real', 'reais', 'centavo', 'centavos', 'dolar', 'dolares', 'dollar', 'dollars', 'cent', 'cents',
  'euro', 'euros', 'peso', 'pesos', 'com', 'con', 'with',
])

const baseOf = (language?: string) => language?.toLowerCase().split('-')[0]

/** Per-language list, falling back to every language. */
export function forLanguage<T>(table: Record<string, T[]>, language?: string): T[] {
  const base = baseOf(language)
  return base && table[base] ? table[base]! : [...new Set(Object.values(table).flat())]
}

const numberWords = (language?: string): Record<string, number> => {
  const base = baseOf(language)
  return base && WORDS[base] ? WORDS[base]! : Object.assign({}, WORDS.en, WORDS.es, WORDS.pt)
}

/**
 * Digits as people write them: "39,90", "1.234,56", "39.90", "1,234.56".
 * With a single separator, it is a thousands separator only when followed by
 * groups of exactly three digits and the language uses it that way
 * (pt/es: ".", en: ","); otherwise it is the decimal mark.
 */
export function parseDigits(text: string, language?: string): number | undefined {
  if (!/^\d[\d.,]*$/.test(text) || /[.,]$/.test(text)) return undefined
  const en = baseOf(language) === 'en'
  const comma = text.lastIndexOf(',')
  const dot = text.lastIndexOf('.')
  let decimal = -1
  if (comma >= 0 && dot >= 0) decimal = Math.max(comma, dot)
  else if (comma >= 0) decimal = en && /^\d{1,3}(,\d{3})+$/.test(text) ? -1 : comma
  else if (dot >= 0) decimal = !en && /^\d{1,3}(\.\d{3})+$/.test(text) ? -1 : dot
  const head = decimal >= 0 ? text.slice(0, decimal) : text
  const fraction = decimal >= 0 ? text.slice(decimal + 1) : ''
  if (/[.,]/.test(fraction)) return undefined
  // Thousands groups: one separator, other than the decimal mark, before every 3 digits.
  const group = decimal >= 0 ? (text[decimal] === ',' ? '\\.' : ',') : '[.,]'
  if (!new RegExp(`^(\\d+|\\d{1,3}(${group}\\d{3})+)$`).test(head)) return undefined
  if (decimal < 0 && /[.,]/.test(head) && new Set(head.match(/[.,]/g)).size > 1) return undefined
  const whole = head.replace(/[.,]/g, '')
  const value = Number(fraction ? `${whole}.${fraction}` : whole)
  return Number.isFinite(value) ? value : undefined
}

const CURRENCY = /^(?:R\$|US\$|\p{Sc})/u
const NUMBER_PIECE = /^(\d[\d.,]*?)(\p{L}+)?([.,;:!?)]*)$/u

/** Splits text into tokens; "R$39,90" → "$", 39.9; "300g" → 300, "g". */
export function tokenize(text: string, language?: string): Token[] {
  const tokens: Token[] = []
  for (let piece of text.split(/\s+/)) {
    const currency = CURRENCY.exec(piece)
    if (currency) {
      tokens.push({ raw: currency[0], norm: '$' })
      piece = piece.slice(currency[0].length)
    }
    if (!piece) continue
    const number = NUMBER_PIECE.exec(piece)
    const value = number ? parseDigits(number[1]!, language) : undefined
    if (number && value !== undefined) {
      tokens.push({ raw: number[1]!, norm: number[1]!, numeric: value, digits: number[1]! })
      if (number[2]) tokens.push({ raw: number[2], norm: normalize(number[2]) })
      continue
    }
    normalize(piece)
      .split(' ')
      .filter(Boolean)
      .forEach((norm, i) => tokens.push({ raw: i === 0 ? piece : '', norm }))
  }
  return tokens
}

type ReadNumber = { value: number; digits?: string }

/**
 * Reads numbers from `start` while tokens are digits, number words, connectors
 * ("e", "y", "and") or a decimal word ("vírgula", "point"). Spoken numbers
 * group by magnitude: "trinta e nove e noventa" → 39, 90; "três e cinquenta e
 * sete" → 3, 57; "dois mil e quinhentos" → 2500.
 */
export function readNumbers(tokens: Token[], start: number, language?: string): { numbers: ReadNumber[]; end: number } {
  const words = numberWords(language)
  const numbers: ReadNumber[] = []
  let total = 0
  let current = 0
  let order = 0 // 0 = no word group open
  let decimalNext = false
  let end = start
  const close = () => {
    if (order === 0) return
    push({ value: total + current })
    total = 0
    current = 0
    order = 0
  }
  const push = (n: ReadNumber) => {
    const previous = numbers.at(-1)
    if (decimalNext && previous) {
      const places = n.digits?.length ?? String(n.value).length
      numbers[numbers.length - 1] = { value: previous.value + n.value / 10 ** places, digits: previous.digits }
      decimalNext = false
    } else numbers.push(n)
  }
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.numeric !== undefined) {
      close()
      push({ value: token.numeric, digits: token.digits })
      end = i + 1
      continue
    }
    const word = token.norm
    if (word in words) {
      const value = words[word]!
      const magnitude = value >= 100 ? 3 : value >= 20 && value % 10 === 0 ? 2 : 1
      if (order !== 0 && magnitude >= order) close()
      current += value
      order = magnitude
      end = i + 1
    } else if (THOUSAND.has(word) && order === 0 && tokens[i - 1]?.numeric !== undefined && i > start) {
      // "2 mil"
      const last = numbers.at(-1)!
      numbers[numbers.length - 1] = { value: last.value * 1000 }
      end = i + 1
    } else if (THOUSAND.has(word)) {
      total += (order === 0 ? 1 : current) * 1000
      current = 0
      order = 4
      end = i + 1
    } else if (HUNDRED.has(word) && order !== 0 && current < 10) {
      current *= 100
      order = 3
      end = i + 1
    } else if (CONNECTORS.has(word)) {
      continue
    } else if (DECIMAL_WORDS.has(word) && (order !== 0 || numbers.length)) {
      close()
      decimalNext = true
    } else break
  }
  close()
  return { numbers, end }
}

const isNumberToken = (token: Token, language?: string) =>
  token.numeric !== undefined || token.norm in numberWords(language) || THOUSAND.has(token.norm)

/** A single number: digits or words ("vinte e dois", "1,45", "um vírgula cinco"). */
export function parseNumber(tokens: Token[] | string, language?: string): number | undefined {
  const list = typeof tokens === 'string' ? tokenize(tokens, language) : tokens
  const { numbers, end } = readNumbers(list, 0, language)
  return end === list.length && numbers.length === 1 ? numbers[0]!.value : undefined
}

/**
 * An amount of money: "39,90", "R$ 39,90", "3 e 57" (3.57), "três reais e
 * cinquenta centavos", "trinta e nove e noventa" (39.90). Two numbers mean
 * whole and cents.
 */
export function parseMoney(tokens: Token[] | string, language?: string): number | undefined {
  const list = (typeof tokens === 'string' ? tokenize(tokens, language) : tokens).filter((t) => !CURRENCY_WORDS.has(t.norm))
  const { numbers, end } = readNumbers(list, 0, language)
  if (end !== list.length) return undefined
  const [whole, cents] = numbers
  if (!whole || numbers.length > 2) return undefined
  if (!cents) return round(whole.value)
  if (!Number.isInteger(whole.value) || !Number.isInteger(cents.value) || cents.value >= 100) return undefined
  return round(whole.value + cents.value / 100)
}

const round = (value: number) => Math.round(value * 100) / 100

/** Unit key for the given words ("gramas" → "g"), or undefined. */
export function unitOf(words: string, units: Record<string, string[]> = DEFAULT_UNITS): string | undefined {
  const norm = normalize(words)
  for (const [unit, aliases] of Object.entries(units)) if (aliases.some((a) => normalize(a) === norm)) return unit
  return undefined
}

export type Quantity = { value: number; unit?: string }

/** A number with an optional unit: "300 gramas" → { value: 300, unit: 'g' }, "1,45 kg", "duas unidades". */
export function parseQuantity(
  tokens: Token[] | string,
  language?: string,
  units: Record<string, string[]> = DEFAULT_UNITS,
): Quantity | undefined {
  const list = typeof tokens === 'string' ? tokenize(tokens, language) : tokens
  const { numbers, end } = readNumbers(list, 0, language)
  if (numbers.length !== 1) return undefined
  const rest = list.slice(end)
  if (!rest.length) return { value: numbers[0]!.value }
  const unit = unitOf(rest.map((t) => t.norm).join(' '), units)
  return unit ? { value: numbers[0]!.value, unit } : undefined
}

/** Whether `token` starts a number (digits or a number word). */
export const startsNumber = isNumberToken
