import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  createH4B,
  definePlugin,
  textOf,
  type Message,
  type Stimulus,
  type Transport,
  type TurnRequest,
} from '../src/index.js'

/** Transport that replays scripted stimuli per round and records requests. */
function scripted(rounds: Stimulus[][]): Transport & { requests: TurnRequest[] } {
  const requests: TurnRequest[] = []
  let index = 0
  return {
    name: 'scripted',
    requests,
    async *run(request) {
      requests.push(structuredClone(request))
      for (const stimulus of rounds[index++] ?? []) yield stimulus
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

/** Waits until the kernel is idle (generous deadline so slow CI machines don't flake). */
async function idle(h4b: ReturnType<typeof createH4B>) {
  await new Promise((r) => setTimeout(r, 0))
  const deadline = Date.now() + 5000
  while (h4b.busy && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2))
  await new Promise((r) => setTimeout(r, 0))
}

const roles = (messages: Message[]) => messages.map((m) => `${m.role}${m.route ? ':' + m.route : ''}`)

describe('plugins', () => {
  it('mounts plugins in dependency order regardless of declaration order', async () => {
    const order: string[] = []
    const consumer = definePlugin({
      name: 'consumer',
      inject: ['transport'],
      apply() {
        order.push('consumer')
      },
    })
    const provider = definePlugin({
      name: 'provider',
      apply(ctx) {
        order.push('provider')
        ctx.provide('transport', scripted([]))
      },
    })
    await createH4B({ plugins: [consumer(), provider()] }).start()
    expect(order).toEqual(['provider', 'consumer'])
  })

  it('fails with a clear message when dependencies are missing', async () => {
    const consumer = definePlugin({ name: 'consumer', inject: ['transport'], apply() {} })
    await expect(createH4B({ plugins: [consumer()] }).start()).rejects.toThrow(
      'consumer (needs transport)',
    )
  })

  it('validates plugin config with a Standard Schema', async () => {
    const plugin = definePlugin<{ url: string }>({
      name: 'configured',
      config: z.object({ url: z.string().url() }),
      apply() {},
    })
    await expect(createH4B({ plugins: [plugin({ url: 'nope' })] }).start()).rejects.toThrow(
      'invalid config for plugin "configured"',
    )
  })

  it('undoes everything a plugin registered when it is disposed', async () => {
    const h4b = await createH4B().start()
    const cleanup = vi.fn()
    const listener = vi.fn()
    const dispose = await h4b.use(
      definePlugin({
        name: 'scoped',
        apply(ctx) {
          ctx.on('signal', listener)
          ctx.provide('transport', scripted([]))
          ctx.registerAction({ name: 'ping', description: 'Ping', handler: () => 'pong' })
          ctx.effect(() => cleanup)
        },
      })(),
    )
    expect(h4b.get('transport')).toBeDefined()
    expect(h4b.actions.has('ping')).toBe(true)

    await dispose()
    h4b.signal({ kind: 'context', modality: 'sensor', parts: [], source: 'x' })
    expect(listener).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
    expect(h4b.get('transport')).toBeUndefined()
    expect(h4b.actions.has('ping')).toBe(false)
  })

  it('disposes dependents when an injected service goes away', async () => {
    const h4b = await createH4B().start()
    const removeTransport = await h4b.use(transportPlugin(scripted([])))
    const cleanup = vi.fn()
    await h4b.use(
      definePlugin({ name: 'dependent', inject: ['transport'], apply: (ctx) => ctx.effect(() => cleanup) })(),
    )
    await removeTransport()
    expect(cleanup).toHaveBeenCalledOnce()
  })

  it('rejects plugins built for another kernel API', async () => {
    const old = definePlugin({ name: 'old', apiVersion: 1, apply() {} })
    await expect(createH4B({ plugins: [old()] }).start()).rejects.toThrow('targets API 1')
  })
})

describe('transport route', () => {
  it('streams assistant text into history', async () => {
    const transport = scripted([
      [
        { type: 'message.start', messageId: 'a1' },
        { type: 'message.delta', messageId: 'a1', delta: 'Olá' },
        { type: 'message.delta', messageId: 'a1', delta: ', mundo' },
        { type: 'message.end', messageId: 'a1' },
      ],
    ])
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    const phases: string[] = []
    h4b.on('turn.status', (s) => phases.push(`${s.phase}:${s.route ?? '-'}`))

    h4b.send('oi')
    await idle(h4b)

    expect(roles(h4b.messages)).toEqual(['user:transport', 'assistant:transport'])
    expect(textOf(h4b.messages[1]!)).toBe('Olá, mundo')
    expect(h4b.messages[1]).toMatchObject({ streaming: false })
    expect(phases).toEqual(['received:-', 'acting:transport', 'done:transport'])
  })

  it('runs client actions requested by the assistant and continues the turn', async () => {
    const transport = scripted([
      [{ type: 'action.call', callId: 'c1', name: 'filter_orders', args: { month: 3 } }],
      [{ type: 'message.delta', messageId: 'a2', delta: 'Filtrei março.' }],
    ])
    const handler = vi.fn(({ month }: { month: number }) => ({ count: month * 2 }))
    const h4b = await createH4B({
      plugins: [transportPlugin(transport)],
      actions: [
        {
          name: 'filter_orders',
          description: 'Filter orders by month',
          input: z.object({ month: z.number().int().min(1).max(12) }),
          handler,
        },
      ],
    }).start()

    h4b.send('pedidos de março')
    await idle(h4b)

    expect(handler).toHaveBeenCalledWith({ month: 3 }, expect.objectContaining({ origin: 'assistant' }))
    expect(roles(h4b.messages)).toEqual(['user:transport', 'assistant:transport', 'tool:transport', 'assistant:transport'])
    expect(transport.requests).toHaveLength(2)
    expect(transport.requests[0]!.actions[0]).toMatchObject({
      name: 'filter_orders',
      parameters: { type: 'object', properties: { month: { type: 'integer' } } },
    })
    expect(transport.requests[1]!.messages.at(-1)).toMatchObject({ role: 'tool', result: { count: 6 } })
  })

  it('does not re-run tools the backend already executed', async () => {
    const transport = scripted([
      [
        { type: 'action.call', callId: 'c1', name: 'search', args: {} },
        { type: 'action.result', callId: 'c1', result: ['x'] },
        { type: 'message.delta', messageId: 'a1', delta: 'Achei.' },
      ],
    ])
    const handler = vi.fn()
    const h4b = await createH4B({
      plugins: [transportPlugin(transport)],
      actions: [{ name: 'search', description: 'Search', handler }],
    }).start()
    h4b.send('busca')
    await idle(h4b)
    expect(handler).not.toHaveBeenCalled()
    expect(transport.requests).toHaveLength(1)
  })

  it('runs a call id once per conversation, even when the transport repeats it', async () => {
    const call: Stimulus = { type: 'action.call', callId: 'c1', name: 'save_note', args: { text: 'a' } }
    const transport = scripted([
      [call, call],
      [call, { type: 'message.delta', messageId: 'a2', delta: 'Salvo.' }],
      [call, { type: 'message.delta', messageId: 'a3', delta: 'Já estava salvo.' }],
    ])
    const handler = vi.fn(() => 'ok')
    const errors: string[] = []
    const h4b = await createH4B({
      plugins: [transportPlugin(transport)],
      actions: [{ name: 'save_note', description: 'Save a note', handler }],
    }).start()
    h4b.on('error', ({ source }) => errors.push(source))

    h4b.send('salva')
    await idle(h4b)
    h4b.send('salva de novo')
    await idle(h4b)

    expect(handler).toHaveBeenCalledTimes(1)
    expect(transport.requests).toHaveLength(3)
    expect(h4b.messages.filter((m) => m.role === 'tool')).toHaveLength(1)
    expect(h4b.messages.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []) : []))).toHaveLength(1)
    expect(errors).toEqual(['action.call', 'action.call', 'action.call'])
    expect(textOf(h4b.messages.at(-1)!)).toBe('Já estava salvo.')
  })

  it('answers unknown or invalid actions with an error result instead of crashing', async () => {
    const transport = scripted([
      [
        { type: 'action.call', callId: 'c1', name: 'missing', args: {} },
        { type: 'action.call', callId: 'c2', name: 'typed', args: { n: 'x' } },
      ],
      [{ type: 'message.delta', messageId: 'a', delta: 'ok' }],
    ])
    const h4b = await createH4B({
      plugins: [transportPlugin(transport)],
      actions: [{ name: 'typed', description: 'Typed', input: z.object({ n: z.number() }), handler: () => 1 }],
    }).start()
    h4b.send('x')
    await idle(h4b)
    const tools = h4b.messages.filter((m) => m.role === 'tool')
    expect(tools[0]).toMatchObject({ toolCallId: 'c1', error: expect.stringContaining('not available') })
    expect(tools[1]).toMatchObject({ toolCallId: 'c2', error: expect.stringContaining('Invalid arguments') })
  })

  it('applies shared state snapshots and patches', async () => {
    const transport = scripted([
      [
        { type: 'state.snapshot', state: { items: [] } },
        { type: 'state.patch', patch: [{ op: 'add', path: '/items/-', value: 'a' }] },
      ],
    ])
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    h4b.send('x')
    await idle(h4b)
    expect(h4b.state).toEqual({ items: ['a'] })
  })

  it('reports transport errors as an error turn', async () => {
    const transport = scripted([[{ type: 'error', message: 'backend down' }]])
    const onError = vi.fn()
    const h4b = await createH4B({ plugins: [transportPlugin(transport)], onError }).start()
    const statuses: string[] = []
    h4b.on('turn.status', (s) => statuses.push(s.phase))
    h4b.send('x')
    await idle(h4b)
    expect(statuses.at(-1)).toBe('error')
    expect(h4b.getSnapshot().turn?.error).toBe('backend down')
  })

  it('processes triggers one at a time, in order', async () => {
    const seen: string[] = []
    const transport: Transport = {
      name: 'slow',
      async *run(request) {
        const last = request.messages.at(-1)!
        seen.push(textOf(last))
        await new Promise((r) => setTimeout(r, 5))
        yield { type: 'message.delta', messageId: `a-${seen.length}`, delta: 'ok' }
      },
    }
    const h4b = await createH4B({ plugins: [transportPlugin(transport)], input: { whileBusy: 'queue' } }).start()
    h4b.send('1')
    h4b.send('2')
    await idle(h4b)
    expect(seen).toEqual(['1', '2'])
  })

  it('aborts the running turn', async () => {
    const transport: Transport = {
      name: 'hanging',
      async *run(_request, signal) {
        yield { type: 'message.delta', messageId: 'a', delta: 'começando' }
        await new Promise((resolve) => signal.addEventListener('abort', resolve))
      },
    }
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    const statuses: string[] = []
    h4b.on('turn.status', (s) => statuses.push(s.phase))
    h4b.send('x')
    await new Promise((r) => setTimeout(r, 5))
    h4b.abort()
    await idle(h4b)
    expect(statuses.at(-1)).toBe('aborted')
  })

  it('sends context signals with every turn until removed', async () => {
    const transport = scripted([[], []])
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    h4b.signal({ kind: 'context', key: 'route', modality: 'gui-event', parts: [{ type: 'data', name: 'route', value: '/orders' }], source: 'host' })
    h4b.send('a')
    await idle(h4b)
    h4b.removeContext('route')
    h4b.send('b')
    await idle(h4b)
    expect(transport.requests[0]!.context).toHaveLength(1)
    expect(transport.requests[1]!.context).toHaveLength(0)
    expect(h4b.messages.filter((m) => m.role === 'user')).toHaveLength(2)
  })
})

describe('direct route (menu)', () => {
  it('runs a matched action without the transport and records a synthetic tool call', async () => {
    const transport = scripted([[]])
    const h4b = await createH4B({
      plugins: [transportPlugin(transport)],
      actions: [
        {
          name: 'open_orders',
          description: 'Open orders',
          handler: () => 12,
          describeResult: (n) => `${n} pedidos abertos.`,
        },
      ],
    }).start()
    h4b.addMatcher({ name: 'test', match: (s) => (textOf(s.parts) === '/pedidos' ? { action: 'open_orders' } : null) })

    h4b.send('/pedidos')
    await idle(h4b)

    expect(transport.requests).toHaveLength(0)
    expect(roles(h4b.messages)).toEqual(['user:direct', 'assistant:direct', 'tool:direct', 'assistant:direct'])
    const call = h4b.messages[1]
    expect(call).toMatchObject({ role: 'assistant', toolCalls: [{ name: 'open_orders' }], streaming: false })
    expect(textOf(h4b.messages[3]!)).toBe('12 pedidos abertos.')
  })

  it('adds the match parts to the direct reply, only when the action succeeds', async () => {
    const quick = { type: 'data' as const, name: 'quick_replies', value: [{ label: 'sim' }] }
    const h4b = await createH4B({
      actions: [
        { name: 'ok', description: 'Ok', handler: () => 1 },
        { name: 'fails', description: 'Fails', handler: () => { throw new Error('boom') } },
      ],
    }).start()
    h4b.addMatcher({ name: 'test', match: (s) => ({ action: textOf(s.parts), parts: [quick] }) })

    h4b.send('ok')
    await idle(h4b)
    expect(h4b.messages.at(-1)).toMatchObject({ role: 'assistant', parts: [quick] })

    h4b.send('fails')
    await idle(h4b)
    expect(h4b.messages.at(-1)).not.toMatchObject({ parts: [quick] })
  })

  it('ignores low-confidence matches and actions not exposed to the user', async () => {
    const transport = scripted([[], []])
    const h4b = await createH4B({
      plugins: [transportPlugin(transport)],
      actions: [
        { name: 'a', description: 'A', handler: () => 1 },
        { name: 'b', description: 'B', handler: () => 1, exposeTo: ['assistant'] },
      ],
    }).start()
    h4b.addMatcher({ name: 'weak', match: () => ({ action: 'a', confidence: 0.4 }) })
    h4b.addMatcher({ name: 'hidden', priority: 1, match: () => ({ action: 'b' }) })
    h4b.send('x')
    await idle(h4b)
    expect(transport.requests).toHaveLength(1)
  })

  it('the next transport turn sees the direct action in history', async () => {
    const transport = scripted([[]])
    const h4b = await createH4B({
      plugins: [transportPlugin(transport)],
      actions: [{ name: 'go', description: 'Go', handler: () => 'ok' }],
    }).start()
    h4b.addMatcher({ name: 'm', match: (s) => (textOf(s.parts) === '/go' ? { action: 'go' } : null) })
    h4b.send('/go')
    h4b.send('e agora?')
    await idle(h4b)
    const sent = transport.requests[0]!.messages
    expect(sent.some((m) => m.role === 'assistant' && m.toolCalls?.[0]?.name === 'go')).toBe(true)
    expect(sent.some((m) => m.role === 'tool' && m.result === 'ok')).toBe(true)
  })
})

describe('capture', () => {
  it('routes triggers to the capturing plugin until released', async () => {
    const transport = scripted([[]])
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    const captured: string[] = []
    const release = h4b.capture((s) => {
      captured.push(textOf(s.parts))
    })
    h4b.send('próximo')
    await idle(h4b)
    release()
    h4b.send('pergunta')
    await idle(h4b)
    expect(captured).toEqual(['próximo'])
    expect(transport.requests).toHaveLength(1)
    expect(h4b.messages[0]).toMatchObject({ route: 'capture' })
  })
})

describe('action security', () => {
  it('requires confirmation for destructive actions and denies without a confirmer', async () => {
    const handler = vi.fn()
    const h4b = await createH4B({
      actions: [{ name: 'delete_all', description: 'Delete', destructive: true, handler }],
    }).start()
    await expect(h4b.actions.invoke('delete_all', {}, { origin: 'assistant', callId: '1' })).rejects.toThrow(
      'not confirmed',
    )
    h4b.provide('confirm', async (request) => request.origin === 'user')
    await h4b.actions.invoke('delete_all', {}, { origin: 'user', callId: '2' })
    expect(handler).toHaveBeenCalledOnce()
  })

  it('hides actions from origins they are not exposed to', async () => {
    const h4b = await createH4B({
      actions: [{ name: 'internal', description: 'I', handler: () => 1, exposeTo: ['user'] }],
    }).start()
    expect(h4b.actions.describe('agent')).toEqual([])
    await expect(h4b.actions.invoke('internal', {}, { origin: 'agent', callId: '1' })).rejects.toThrow('not exposed')
  })
})

describe('storage', () => {
  it('saves after each turn and restores on start', async () => {
    let saved: any = null
    const storage = definePlugin({
      name: 'mem',
      apply(ctx) {
        ctx.provide('storage', { load: () => saved, save: (s) => void (saved = structuredClone(s)), clear: () => void (saved = null) })
      },
    })
    const first = await createH4B({
      plugins: [storage(), transportPlugin(scripted([[{ type: 'message.delta', messageId: 'a', delta: 'oi' }]]))],
    }).start()
    first.send('olá')
    await idle(first)

    const second = await createH4B({ plugins: [storage()] }).start()
    expect(second.conversation.threadId).toBe(first.conversation.threadId)
    expect(roles(second.messages)).toEqual(['user:transport', 'assistant:transport'])
  })
})

describe('events', () => {
  it('isolates failing listeners', async () => {
    const onError = vi.fn()
    const h4b = await createH4B({ onError }).start()
    const ok = vi.fn()
    h4b.on('signal', () => {
      throw new Error('boom')
    })
    h4b.on('signal', ok)
    h4b.signal({ kind: 'context', modality: 'sensor', parts: [], source: 's' })
    expect(ok).toHaveBeenCalled()
    expect(onError).toHaveBeenCalled()
  })
})

describe('selective capture', () => {
  it('captures only accepted signals; others follow the normal route', async () => {
    const transport = scripted([[]])
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    const captured: string[] = []
    h4b.capture((s) => void captured.push(textOf(s.parts)), { accepts: async (s) => textOf(s.parts) === 'próximo' })
    expect((await h4b.ask('próximo')).status.route).toBe('capture')
    expect((await h4b.ask('o que é isso?')).status.route).toBe('transport')
    expect(captured).toEqual(['próximo'])
  })
})

describe('UI surfaces', () => {
  it('stores ui.surface snapshots in the assistant message, replaces by surfaceId, deletes and lets actions emit surfaces', async () => {
    const transport = scripted([
      [
        { type: 'ui.surface', surfaceId: 's1', component: 'card', payload: { id: 1 } },
        { type: 'ui.surface', surfaceId: 's1', component: 'card', payload: { id: 2 } },
        { type: 'ui.surface', surfaceId: 's2', kind: 'a2ui', op: 'snapshot', payload: { ops: [] } },
        { type: 'ui.surface', surfaceId: 's2', kind: 'a2ui', op: 'delta', payload: { patch: [] } },
        { type: 'ui.surface', surfaceId: 's2', op: 'delete' },
        { type: 'ui.surface', slot: 'sidebar', component: 'map' },
        { type: 'action.call', callId: 'c', name: 'gallery', args: {} },
      ],
      [],
    ])
    const h4b = await createH4B({
      plugins: [transportPlugin(transport)],
      actions: [
        {
          name: 'gallery',
          description: 'G',
          handler: (_a, call) => (call.surface?.({ component: 'gallery', payload: { images: ['a.png'] } }), 'ok'),
        },
      ],
    }).start()
    const seen: string[] = []
    h4b.on('stimulus', ({ stimulus }) => {
      if (stimulus.type === 'ui.surface') seen.push(`${stimulus.op ?? 'snapshot'}:${stimulus.component ?? stimulus.kind ?? stimulus.surfaceId}`)
    })
    h4b.send('x')
    await idle(h4b)
    const assistant = h4b.messages.filter((m) => m.role === 'assistant')
    const surfaces = assistant.flatMap((m) => (m as any).parts.filter((p: any) => p.name === 'surface').map((p: any) => p.value))
    expect(surfaces).toEqual([
      { surfaceId: 's1', kind: 'component', component: 'card', payload: { id: 2 } },
      { surfaceId: expect.any(String), kind: 'component', component: 'gallery', payload: { images: ['a.png'] } },
    ])
    expect(seen).toEqual(['snapshot:card', 'snapshot:card', 'snapshot:a2ui', 'delta:a2ui', 'delete:s2', 'snapshot:map', 'snapshot:gallery'])
  })
})

describe('input while busy (ADR 0011)', () => {
  /** A transport whose turns wait for `release`, optionally after some first text. */
  function gated(first?: string) {
    const requests: TurnRequest[] = []
    const releases: (() => void)[] = []
    const transport: Transport = {
      name: 'gated',
      async *run(request, signal) {
        requests.push(structuredClone(request))
        const n = requests.length
        if (first) yield { type: 'message.delta', messageId: `a${n}`, delta: first }
        await new Promise<void>((resolve) => {
          releases.push(resolve)
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        if (!signal.aborted) yield { type: 'message.delta', messageId: `a${n}`, delta: ` fim ${n}` }
      },
    }
    const release = async () => {
      const deadline = Date.now() + 5000
      while (releases.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1))
      releases.shift()!()
    }
    return { transport, requests, release }
  }
  const started = (h4b: ReturnType<typeof createH4B>, n: number) =>
    h4b.when('turn.status', (s) => s.phase === 'acting' && s.route === 'transport' && --n === 0)

  it('joins messages sent while the first is still being routed into one turn', async () => {
    const transport = scripted([[{ type: 'message.delta', messageId: 'a', delta: 'ok' }]])
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    h4b.send('oi')
    h4b.send('tudo bem?')
    await idle(h4b)
    expect(transport.requests).toHaveLength(1)
    expect(h4b.messages.filter((m) => m.role === 'user').map(textOf)).toEqual(['oi\ntudo bem?'])
  })

  it('resumes a turn that produced nothing yet: aborts it and runs both inputs as one', async () => {
    const { transport, requests, release } = gated()
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    const merged = vi.fn()
    h4b.on('signal.merged', merged)
    const turn = started(h4b, 1)
    h4b.signal({ modality: 'transcript', parts: [{ type: 'text', text: 'eu queria' }], source: 'voice' })
    await turn
    h4b.signal({ modality: 'transcript', parts: [{ type: 'text', text: 'saber o preço' }], source: 'voice' })
    await release()
    await release()
    await idle(h4b)
    expect(requests).toHaveLength(2)
    expect(requests[1]!.messages.map((m) => `${m.role}:${textOf(m)}`)).toEqual(['user:eu queria saber o preço'])
    expect(merged).toHaveBeenCalledWith(expect.objectContaining({ resumed: true }))
    expect(h4b.messages.map((m) => `${m.role}:${textOf(m)}`)).toEqual(['user:eu queria saber o preço', 'assistant: fim 2'])
  })

  it('interrupts a reply in progress by default: keeps what was shown, marked', async () => {
    const { transport, requests, release } = gated('começando')
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    const interrupted = vi.fn()
    h4b.on('turn.interrupted', interrupted)
    const turn = started(h4b, 1)
    h4b.send('primeira')
    await turn
    await h4b.when('stimulus', ({ stimulus }) => stimulus.type === 'message.delta')
    h4b.send('segunda')
    await release()
    await release()
    await idle(h4b)
    expect(requests).toHaveLength(2)
    const [, assistant] = h4b.messages
    expect(assistant).toMatchObject({ role: 'assistant', interrupted: true, streaming: false })
    expect(textOf(assistant!)).toBe('começando')
    expect(h4b.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(interrupted).toHaveBeenCalledWith(expect.objectContaining({ messageId: assistant!.id, kept: 'começando' }))
  })

  it('merge waits for the reply in progress and joins what arrives meanwhile', async () => {
    const { transport, requests, release } = gated('começando')
    const h4b = await createH4B({ plugins: [transportPlugin(transport)], input: { whileBusy: 'merge' } }).start()
    const turn = started(h4b, 1)
    h4b.send('primeira')
    await turn
    await h4b.when('stimulus', ({ stimulus }) => stimulus.type === 'message.delta')
    h4b.send('segunda')
    h4b.send('terceira')
    expect(h4b.getSnapshot().queued.map((s) => textOf(s.parts))).toEqual(['segunda\nterceira'])
    await release()
    await release()
    await idle(h4b)
    expect(requests).toHaveLength(2)
    expect(h4b.messages.map((m) => `${m.role}:${textOf(m)}`)).toEqual([
      'user:primeira',
      'assistant:começando fim 1',
      'user:segunda\nterceira',
      'assistant:começando fim 2',
    ])
    expect(h4b.messages.some((m) => m.role === 'assistant' && m.interrupted)).toBe(false)
  })

  it('policy can change at runtime and per modality; other modalities always queue', async () => {
    const { transport, requests, release } = gated('começando')
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    h4b.setInput({ whileBusy: { text: 'queue' } })
    expect(h4b.getSnapshot().input.whileBusy).toEqual({ text: 'queue' })
    const turn = started(h4b, 1)
    h4b.send('primeira')
    await turn
    h4b.send('segunda')
    h4b.signal({ modality: 'gui-event', parts: [{ type: 'text', text: 'clique' }], source: 'gui' })
    expect(h4b.getSnapshot().queued).toHaveLength(2)
    for (let i = 0; i < 3; i++) await release()
    await idle(h4b)
    expect(requests).toHaveLength(3)
    expect(h4b.messages.some((m) => m.role === 'assistant' && m.interrupted)).toBe(false)
  })

  it('ask() is never merged unless asked', async () => {
    const { transport, release } = gated()
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    const turn = started(h4b, 1)
    h4b.send('primeira')
    await turn
    const answer = h4b.ask('pergunta do host')
    await release()
    await release()
    const result = await answer
    expect(result.status.phase).toBe('done')
    expect(textOf(result.messages[0]!)).toBe('pergunta do host')
  })

  describe('telling the backend about interruptions (ADR 0015)', () => {
    const interruptedIn = (request: TurnRequest | undefined) =>
      request?.context.find((s) => s.key === 'conversation.interrupted')?.parts[0]

    it('sends conversation.interrupted with the next request only, saying who cut and how much was kept', async () => {
      const { transport, requests, release } = gated('começando')
      const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
      const turn = started(h4b, 1)
      h4b.send('primeira')
      await turn
      await h4b.when('stimulus', ({ stimulus }) => stimulus.type === 'message.delta')
      h4b.send('segunda')
      await release()
      await release()
      await idle(h4b)
      const assistant = h4b.messages[1]!
      expect(interruptedIn(requests[1])).toEqual({
        type: 'data',
        name: 'interrupted',
        value: { messageId: assistant.id, kept: 9, total: 9, by: 'text' },
      })
      expect(requests[1]!.context.find((s) => s.key === 'conversation.interrupted')).toMatchObject({ kind: 'context', once: true })
      expect(h4b.context.some((s) => s.key === 'conversation.interrupted')).toBe(false)
      h4b.send('terceira')
      await release()
      await idle(h4b)
      expect(interruptedIn(requests[2])).toBeUndefined()
    })

    it('reports the part cut by an interceptor, the caller given in `by`, and nothing when disabled', async () => {
      const transport = scripted([
        [{ type: 'message.delta', messageId: 'a', delta: 'Olá, mundo' }],
        [{ type: 'message.delta', messageId: 'b', delta: 'ok' }],
        [{ type: 'message.delta', messageId: 'c', delta: 'Tchau, mundo' }],
        [{ type: 'message.delta', messageId: 'd', delta: 'ok' }],
      ])
      const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
      const events = vi.fn()
      h4b.on('turn.interrupted', events)
      await h4b.ask('oi')
      const off = h4b.intercept('interrupt.before', (point) => ({ ...point, keep: 4 }))
      await h4b.interrupt({ by: 'stop-button' })
      expect(events).toHaveBeenLastCalledWith(expect.objectContaining({ by: 'stop-button', kept: 'Olá,' }))
      await h4b.ask('e aí?')
      expect(interruptedIn(transport.requests[1])).toMatchObject({ value: { kept: 4, total: 10, by: 'stop-button' } })

      h4b.setInput({ reportInterruptions: false })
      await h4b.ask('mais')
      await h4b.interrupt()
      expect(events).toHaveBeenLastCalledWith(expect.objectContaining({ by: 'api' }))
      off()
      await h4b.ask('fim')
      expect(interruptedIn(transport.requests[3])).toBeUndefined()
    })

    it('keeps a one-turn signal through direct commands and replaces it like any context signal', async () => {
      const transport = scripted([[{ type: 'message.delta', messageId: 'a', delta: 'ok' }], [{ type: 'message.delta', messageId: 'b', delta: 'ok' }]])
      const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
      h4b.signal({ kind: 'context', key: 'news', once: true, modality: 'gui-event', source: 'app', parts: [{ type: 'text', text: 'v1' }] })
      h4b.signal({ kind: 'context', key: 'news', once: true, modality: 'gui-event', source: 'app', parts: [{ type: 'text', text: 'v2' }] })
      h4b.signal({ kind: 'context', key: 'page', modality: 'gui-event', source: 'app', parts: [{ type: 'text', text: '/home' }] })
      await h4b.runAction('missing')
      expect(h4b.context.map((s) => s.key)).toEqual(['news', 'page'])
      await h4b.ask('oi')
      expect(transport.requests[0]!.context.map((s) => textOf(s as never))).toEqual(['v2', '/home'])
      await h4b.ask('de novo')
      expect(transport.requests[1]!.context.map((s) => s.key)).toEqual(['page'])
    })
  })

  it('interrupt() when idle cuts the last reply where interceptors say it stopped', async () => {
    const transport = scripted([[{ type: 'message.delta', messageId: 'a', delta: 'Olá, mundo' }]])
    const h4b = await createH4B({ plugins: [transportPlugin(transport)] }).start()
    await h4b.ask('oi')
    // Nothing says part of it was missed: untouched.
    await h4b.interrupt()
    expect(h4b.messages.at(-1)).not.toHaveProperty('interrupted')
    const off = h4b.intercept('interrupt.before', (point) => ({ ...point, keep: 4 }))
    await h4b.interrupt()
    expect(h4b.messages.at(-1)).toMatchObject({ interrupted: true, parts: [{ type: 'text', text: 'Olá,' }] })
    off()
    h4b.intercept('interrupt.before', (point) => ({ ...point, keep: 0 }))
    await h4b.interrupt()
    expect(h4b.messages.map((m) => m.role)).toEqual(['user'])
  })

  describe('assistantChannels (tool vs inline)', () => {
    it('omits inline-only actions from describe(assistant) and TurnRequest.actions, and rejects round-trip action.call', async () => {
      const ran: Array<{ name: string; channel?: string }> = []
      const transport = scripted([
        [
          { type: 'action.call', callId: 'c1', name: 'stage_show', args: { preset: 'explode' } },
          { type: 'action.call', callId: 'c2', name: 'lookup', args: {} },
        ],
        [{ type: 'message.delta', messageId: 'm1', delta: 'done' }],
      ])
      const h4b = await createH4B({
        plugins: [transportPlugin(transport)],
        actions: [
          {
            name: 'stage_show',
            description: 'Update stage inline',
            exposeTo: ['assistant'],
            assistantChannels: ['inline'],
            handler: (_args, call) => {
              ran.push({ name: 'stage_show', channel: call.channel })
              return 'shown'
            },
          },
          {
            name: 'lookup',
            description: 'Tool round-trip',
            exposeTo: ['assistant'],
            assistantChannels: ['tool'],
            handler: (_args, call) => {
              ran.push({ name: 'lookup', channel: call.channel })
              return 'found'
            },
          },
          {
            name: 'both',
            description: 'Default channels',
            exposeTo: ['assistant', 'agent'],
            handler: () => 'ok',
          },
          {
            name: 'none',
            description: 'No assistant channels',
            exposeTo: ['assistant'],
            assistantChannels: [],
            handler: () => 'never',
          },
        ],
      }).start()

      expect(h4b.actions.describe('assistant').map((a) => a.name)).toEqual(['lookup', 'both'])
      expect(h4b.actions.describe('assistant', { channel: 'inline' }).map((a) => a.name)).toEqual(['stage_show', 'both'])
      expect(h4b.actions.describe('agent').map((a) => a.name)).toEqual(['both'])

      await h4b.ask('oi')
      expect(transport.requests[0]!.actions.map((a) => a.name)).toEqual(['lookup', 'both'])
      // `stage_show` was rejected as forbidden on round-trip `action.call`; `lookup` ran with channel 'tool'
      expect(ran).toEqual([{ name: 'lookup', channel: 'tool' }])
      const toolErrors = h4b.messages.filter((m) => m.role === 'tool' && m.name === 'stage_show')
      expect(toolErrors).toHaveLength(1)
      expect(toolErrors[0]).toMatchObject({ error: expect.stringContaining('via tool') })

      // `lookup` (tool-only) cannot be invoked via inline channel; `none` cannot via either
      await expect(h4b.actions.invoke('lookup', {}, { origin: 'assistant', channel: 'inline', callId: 'i1' })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(h4b.actions.invoke('none', {}, { origin: 'assistant', channel: 'inline', callId: 'i2' })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(h4b.actions.invoke('none', {}, { origin: 'assistant', channel: 'tool', callId: 'i3' })).rejects.toMatchObject({ code: 'forbidden' })
      // `stage_show` runs fine when invoked with channel 'inline'
      await expect(h4b.actions.invoke('stage_show', { preset: 'explode' }, { origin: 'assistant', channel: 'inline', callId: 'i4' })).resolves.toBe('shown')
      expect(ran.at(-1)).toEqual({ name: 'stage_show', channel: 'inline' })
    })
  })
})
