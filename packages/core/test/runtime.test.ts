import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyPatch,
  cloneJson,
  createH4B,
  createId,
  definePlugin,
  safeSourceUrl,
  setIdSource,
  textOf,
  type Stimulus,
  type Transport,
  type TurnRequest,
  type TurnStatus,
} from '../src/index.js'

function recording(stimuli: Stimulus[] = []): Transport & { requests: TurnRequest[] } {
  const requests: TurnRequest[] = []
  return {
    name: 'recording',
    requests,
    async *run(request) {
      requests.push(request)
      for (const stimulus of stimuli) yield stimulus
    },
  }
}

const transportPlugin = (transport: Transport) =>
  definePlugin({
    name: 'test-transport',
    provides: ['transport'],
    apply(ctx) {
      ctx.provide('transport', transport)
    },
  })()

const menu = (h4b: ReturnType<typeof createH4B>) =>
  h4b.addMatcher({ name: 'menu', match: (s) => (textOf(s.parts) === 'abrir' ? { action: 'open' } : null) })

const open = { name: 'open', description: 'Open', handler: () => 'aberto', describeResult: () => 'Aberto.' }

describe('unmatched input', () => {
  it('without a transport, is an error by default', async () => {
    const h4b = await createH4B({ memory: false }).start()
    const errors: string[] = []
    h4b.on('error', ({ source }) => errors.push(source))
    const { status } = await h4b.ask('oi')
    expect(status.phase).toBe('error')
    expect(errors).toContain('turn:transport')
  })

  it("with 'drop', ends unmatched: no history, error, stimulus or transport call", async () => {
    const transport = recording([{ type: 'message.start', messageId: 'm' }])
    const h4b = await createH4B({ unmatched: 'drop', actions: [open], plugins: [transportPlugin(transport)] }).start()
    menu(h4b)
    const errors: unknown[] = []
    const stimuli: Stimulus[] = []
    const statuses: TurnStatus[] = []
    h4b.on('error', (e) => errors.push(e))
    h4b.on('stimulus', ({ stimulus }) => stimuli.push(stimulus))
    h4b.on('turn.status', (s) => statuses.push(s))

    const result = await h4b.ask('qual o horário?')

    expect(result.status).toMatchObject({ phase: 'unmatched', route: undefined })
    expect(textOf(result.status.signal!.parts)).toBe('qual o horário?')
    expect(result.messages).toEqual([])
    expect(h4b.messages).toEqual([])
    expect(transport.requests).toHaveLength(0)
    expect(errors).toEqual([])
    expect(stimuli).toEqual([])
    expect(statuses.map((s) => s.phase)).toEqual(['received', 'unmatched'])
  })

  it("with 'drop', commands still run and are recorded", async () => {
    const h4b = await createH4B({ unmatched: 'drop', actions: [open], memory: false }).start()
    menu(h4b)
    const { status } = await h4b.ask('abrir')
    expect(status).toMatchObject({ phase: 'done', route: 'direct' })
    expect(h4b.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
  })

  it("with 'drop', keeps once context signals for a later request", async () => {
    const transport = recording()
    const h4b = await createH4B({ unmatched: 'drop', plugins: [transportPlugin(transport)], memory: false }).start()
    h4b.signal({ kind: 'context', key: 'news', once: true, modality: 'gui-event', source: 'page', parts: [{ type: 'text', text: 'n' }] })
    await h4b.ask('nada casa')
    expect(h4b.context.some((s) => s.key === 'news')).toBe(true)
  })

  it("with 'drop', a later signal still runs after an unmatched one", async () => {
    const h4b = await createH4B({ unmatched: 'drop', actions: [open], memory: false }).start()
    menu(h4b)
    h4b.send('xyz')
    const { status } = await h4b.ask('abrir')
    expect(status.phase).toBe('done')
    expect(h4b.messages[0]).toMatchObject({ role: 'user', route: 'direct' })
  })
})

describe('runtimes without crypto or structuredClone', () => {
  afterEach(() => {
    setIdSource()
    vi.unstubAllGlobals()
  })

  it('createId uses the id source, and setIdSource() goes back to crypto', () => {
    let n = 0
    setIdSource(() => `fixed-${++n}`)
    expect(createId('msg')).toBe('msg_fixed-1')
    setIdSource()
    expect(createId()).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('names the polyfill and setIdSource when crypto is missing', () => {
    vi.stubGlobal('crypto', undefined)
    expect(() => createId()).toThrow(/react-native-get-random-values.*setIdSource/)
  })

  it('rejects an id source that returns no string', () => {
    setIdSource(() => '')
    expect(() => createId()).toThrow(/id source/)
  })

  it('runs a turn with a menu and no transport without crypto or structuredClone', async () => {
    vi.stubGlobal('crypto', undefined)
    vi.stubGlobal('structuredClone', undefined)
    let n = 0
    setIdSource(() => `id-${++n}`)
    const h4b = await createH4B({ unmatched: 'drop', actions: [open] }).start()
    menu(h4b)
    await h4b.push([
      { type: 'state.snapshot', state: {} },
      { type: 'state.patch', patch: [{ op: 'add', path: '/x', value: { a: [1] } }] },
    ])
    const done = await h4b.ask('abrir')
    const dropped = await h4b.ask('outra coisa')
    expect(done.status.phase).toBe('done')
    expect(dropped.status.phase).toBe('unmatched')
    expect(h4b.state).toEqual({ x: { a: [1] } })
    expect(h4b.messages.every((m) => m.id.startsWith('msg_id-'))).toBe(true)
  })

  it('cloneJson and applyPatch copy without structuredClone', () => {
    vi.stubGlobal('structuredClone', undefined)
    const doc = { list: [{ a: 1 }], keep: 'x' }
    const copy = cloneJson(doc)
    expect(copy).toEqual(doc)
    expect(copy.list).not.toBe(doc.list)
    const next = applyPatch(doc, [{ op: 'copy', from: '/list/0', path: '/first' }])
    expect(next).toEqual({ list: [{ a: 1 }], keep: 'x', first: { a: 1 } })
    expect((next as unknown as { first: unknown }).first).not.toBe(doc.list[0])
    expect(doc).toEqual({ list: [{ a: 1 }], keep: 'x' })
  })

  it('safeSourceUrl gives no URL when the runtime URL throws on its parts', () => {
    class PartialURL {
      constructor(readonly href: string) {}
      get protocol(): string {
        throw new Error('not implemented')
      }
    }
    vi.stubGlobal('URL', PartialURL)
    expect(safeSourceUrl('https://example.com/a')).toBeUndefined()
  })
})
