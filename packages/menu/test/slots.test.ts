import { createH4B } from '@handsforbots/core'
import { describe, expect, it, vi } from 'vitest'
import { createMenu, menu, parseDigits, parseMoney, parseNumber, parseQuantity, tokenize, type Command } from '../src/index.js'

describe('parsers', () => {
  it('reads digits with the separators of the language', () => {
    expect(parseDigits('39,90', 'pt-br')).toBe(39.9)
    expect(parseDigits('1.234,56', 'pt-br')).toBe(1234.56)
    expect(parseDigits('1.234', 'pt-br')).toBe(1234)
    expect(parseDigits('1.45', 'pt-br')).toBe(1.45)
    expect(parseDigits('1,234', 'en')).toBe(1234)
    expect(parseDigits('39.90', 'en')).toBe(39.9)
    expect(parseDigits('1,2,3', 'pt')).toBeUndefined()
  })

  it('splits currency and attached units into tokens', () => {
    expect(tokenize('R$39,90').map((t) => t.norm)).toEqual(['$', '39,90'])
    expect(tokenize('300g, Camil').map((t) => [t.raw, t.norm])).toEqual([['300', '300'], ['g', 'g'], ['Camil', 'camil']])
  })

  it('reads spoken numbers', () => {
    expect(parseNumber('vinte e dois', 'pt')).toBe(22)
    expect(parseNumber('cento e vinte e cinco', 'pt')).toBe(125)
    expect(parseNumber('dois mil e quinhentos', 'pt')).toBe(2500)
    expect(parseNumber('2 mil', 'pt')).toBe(2000)
    expect(parseNumber('um vírgula quarenta e cinco', 'pt')).toBe(1.45)
    expect(parseNumber('veintidós', 'es')).toBe(22)
    expect(parseNumber('one hundred twenty', 'en')).toBe(120)
    expect(parseNumber('três e cinquenta', 'pt')).toBeUndefined() // two numbers
    expect(parseNumber('dois pães', 'pt')).toBeUndefined()
  })

  it('reads money: whole and cents, in digits or words', () => {
    expect(parseMoney('39,90', 'pt')).toBe(39.9)
    expect(parseMoney('R$ 39,90', 'pt')).toBe(39.9)
    expect(parseMoney('3 e 57', 'pt')).toBe(3.57)
    expect(parseMoney('três reais e cinquenta centavos', 'pt')).toBe(3.5)
    expect(parseMoney('trinta e nove e noventa', 'pt')).toBe(39.9)
    expect(parseMoney('3 com 57', 'pt')).toBe(3.57)
    expect(parseMoney('3 e 150', 'pt')).toBeUndefined()
    expect(parseMoney('barato', 'pt')).toBeUndefined()
  })

  it('reads quantities with units', () => {
    expect(parseQuantity('300 gramas', 'pt')).toEqual({ value: 300, unit: 'g' })
    expect(parseQuantity('1,45 kg', 'pt')).toEqual({ value: 1.45, unit: 'kg' })
    expect(parseQuantity('duas unidades', 'pt')).toEqual({ value: 2, unit: 'un' })
    expect(parseQuantity('3', 'pt')).toEqual({ value: 3 })
    expect(parseQuantity('3 caixas', 'pt')).toBeUndefined()
    expect(parseQuantity('3 caixas', 'pt', { cx: ['caixa', 'caixas'] })).toEqual({ value: 3, unit: 'cx' })
  })
})

const text = (t: string, modality: 'text' | 'transcript' = 'transcript') => ({
  id: 's',
  kind: 'trigger' as const,
  modality,
  source: 'voice',
  timestamp: 0,
  parts: [{ type: 'text' as const, text: t }],
})

const editItem: Command = {
  action: 'edit_item',
  trigger: ['no item {item:number}', 'item {item:number}'],
  fillers: ['alterar', 'mudar'],
  slots: {
    nome: { keywords: ['nome', 'produto'] },
    preco: { keywords: ['preço', 'valor'], type: 'money' },
  },
}
const discard: Command = { action: 'discard_item', patterns: ['descartar item {item:number}'] }
const addItem: Command = {
  action: 'add_item',
  slots: {
    produto: { keywords: ['produto'] },
    valor: { keywords: ['valor'], type: 'money' },
    quantidade: { keywords: ['quantidade'], type: 'quantity' },
    unidade: { keywords: ['unidade'], type: { enum: { kg: ['quilo', 'quilos'], g: ['grama', 'gramas'], un: ['unidade'] } } },
    incluir: { keywords: ['incluir'], type: 'flag' },
  },
}

describe('slots', () => {
  const { matchSlots, matchPattern } = createMenu({ language: 'pt-br', commands: [editItem, discard, addItem] })

  it('reads a whole edit sentence: trigger, then keyword-led values in any order', () => {
    expect(matchSlots(text('no item 2 alterar nome para arroz Camil e preço para 39,90'))).toMatchObject({
      action: 'edit_item',
      args: { item: 2, nome: 'arroz Camil', preco: 39.9 },
    })
    expect(matchSlots(text('item dois valor trinta e nove e noventa nome Arroz Tipo 1'))).toMatchObject({
      args: { item: 2, preco: 39.9, nome: 'Arroz Tipo 1' },
    })
  })

  it('a trigger alone is a match (navigate to the item)', () => {
    expect(matchSlots(text('item 2'))).toMatchObject({ action: 'edit_item', args: { item: 2 } })
  })

  it('typed placeholders in patterns', () => {
    expect(matchPattern(text('descartar item 4'))).toMatchObject({ action: 'discard_item', args: { item: 4 } })
    expect(matchPattern(text('descartar item quatro'))).toMatchObject({ args: { item: 4 } })
    expect(matchPattern(text('descartar item tudo'))).toBeNull()
  })

  it('fills any subset, all at once or one by one', () => {
    expect(matchSlots(text('produto bananas valor 3 e 57 quantidade 300 gramas incluir'))).toMatchObject({
      action: 'add_item',
      args: { produto: 'bananas', valor: 3.57, quantidade: { value: 300, unit: 'g' }, incluir: true },
    })
    expect(matchSlots(text('produto bananas'))).toMatchObject({ args: { produto: 'bananas' } })
    expect(matchSlots(text('valor 3 e 57'))).toMatchObject({ args: { valor: 3.57 } })
    expect(matchSlots(text('quantidade 300 gramas'))).toMatchObject({ args: { quantidade: { value: 300, unit: 'g' } } })
    expect(matchSlots(text('unidade quilo'))).toMatchObject({ args: { unidade: 'kg' } })
  })

  it('a unit word right after a quantity is the unit, not the next keyword', () => {
    expect(matchSlots(text('quantidade 1 unidade'))).toMatchObject({ args: { quantidade: { value: 1, unit: 'un' } } })
  })

  it('does not match when words before the first keyword are not fillers, or a value does not parse', () => {
    expect(matchSlots(text('quero comprar produto bananas'))).toBeNull()
    expect(matchSlots(text('valor barato'))).toBeNull()
    expect(matchSlots(text('incluir agora mesmo'))).toBeNull()
    expect(matchSlots(text('bom dia'))).toBeNull()
  })
})

describe('command sets', () => {
  it('are off until enabled, win over always-on commands, and stack', () => {
    const always: Command = { action: 'add_item', slots: { produto: { keywords: ['produto'] } } }
    const { api, matchSlots } = createMenu({ language: 'pt-br', commands: [always], sets: { 'edit-item': [{ ...always, action: 'rename_item' }] } })
    expect(matchSlots(text('produto arroz'))?.action).toBe('add_item')
    const off1 = api.enable('edit-item')
    const off2 = api.enable('edit-item')
    expect(api.enabled()).toEqual(['edit-item'])
    expect(matchSlots(text('produto arroz'))?.action).toBe('rename_item')
    off1()
    off1()
    expect(matchSlots(text('produto arroz'))?.action).toBe('rename_item')
    off2()
    expect(api.enabled()).toEqual([])
    expect(matchSlots(text('produto arroz'))?.action).toBe('add_item')
  })

  it('can be defined at runtime, enabled before they exist, and disabled at once', () => {
    const { api, matchFuzzy } = createMenu({ language: 'pt-br' })
    api.enable('profile')
    api.enable('profile')
    expect(matchFuzzy(text('editar perfil'))).toBeNull()
    const remove = api.define('profile', [{ action: 'edit_profile', phrases: ['editar perfil'] }])
    expect(matchFuzzy(text('editar perfil'))?.action).toBe('edit_profile')
    expect(api.list().map((c) => c.action)).toEqual(['edit_profile'])
    api.disable('profile')
    expect(matchFuzzy(text('editar perfil'))).toBeNull()
    api.enable('profile')
    remove()
    expect(matchFuzzy(text('editar perfil'))).toBeNull()
  })

  it('the most recently enabled set comes first', () => {
    const { api, matchSlots } = createMenu({
      sets: {
        a: [{ action: 'a', slots: { x: { keywords: ['x'] } } }],
        b: [{ action: 'b', slots: { x: { keywords: ['x'] } } }],
      },
    })
    api.enable('a')
    api.enable('b')
    expect(matchSlots(text('x 1'))?.action).toBe('b')
    api.enable('a')
    expect(api.enabled()).toEqual(['a', 'b'])
    expect(matchSlots(text('x 1'))?.action).toBe('a')
  })
})

describe('slots with the kernel', () => {
  it('runs the action with the values, and unmatched speech ends silently', async () => {
    const edit = vi.fn((args: unknown) => args)
    const h4b = await createH4B({
      unmatched: 'drop',
      plugins: [menu({ language: 'pt-br', sets: { 'edit-receipt': [editItem] } })],
      actions: [{ name: 'edit_item', description: 'Edita um item do cupom', handler: edit }],
    }).start()
    const errors = vi.fn()
    h4b.on('error', errors)

    expect((await h4b.ask('no item 2 nome arroz')).status.phase).toBe('unmatched')
    const off = h4b.get('menu')!.enable('edit-receipt')
    const done = await h4b.ask('no item 2 alterar nome para arroz Camil e preço para 39,90')
    expect(done.status).toMatchObject({ phase: 'done', route: 'direct' })
    expect(edit).toHaveBeenCalledWith({ item: 2, nome: 'arroz Camil', preco: 39.9 }, expect.anything())
    expect((await h4b.ask('o que tem para hoje')).status.phase).toBe('unmatched')
    off()
    expect(errors).not.toHaveBeenCalled()
  })
})
