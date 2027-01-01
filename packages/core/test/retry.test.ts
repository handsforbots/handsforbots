import { describe, expect, it } from 'vitest'
import { createH4B, definePlugin, textOf, type ActionDefinition, type Signal, type Stimulus, type Transport, type TurnRequest } from '../src/index.js'

type H4B = ReturnType<typeof createH4B>
type Reply = Stimulus[] | Error

const say = (text: string, messageId: string): Stimulus[] => [
  { type: 'message.start', messageId },
  { type: 'message.delta', messageId, delta: text },
  { type: 'message.end', messageId },
]

const failure = (extra: Partial<Extract<Stimulus, { type: 'error' }>> = {}): Stimulus => ({ type: 'error', message: 'Model unavailable', ...extra })

/** Transport that answers each request with the next reply: stimuli, or an error it throws. */
function scripted(replies: Reply[]) {
  const requests: TurnRequest[] = []
  const transport: Transport = {
    name: 'scripted',
    async *run(request) {
      requests.push(request)
      const reply = replies[requests.length - 1] ?? []
      if (reply instanceof Error) throw reply
      yield* reply
    },
  }
  return { transport, requests }
}

const setup = (transport: Transport, actions: ActionDefinition<any, any>[] = []) =>
  createH4B({
    memory: false,
    onError: () => {},
    plugins: [
      definePlugin({
        name: 'test-transport',
        provides: ['transport'],
        apply(ctx) {
          ctx.provide('transport', transport)
          for (const action of actions) ctx.registerAction(action)
        },
      })(),
    ],
  }).start()

/** Resolves with the final status of the turn a trigger started. */
const finished = (h4b: H4B, signal: Signal) =>
  h4b.when('turn.status', (status) => status.signal?.id === signal.id && ['done', 'error', 'aborted'].includes(status.phase), { timeout: 2000 })

/** Retries and waits for the new turn to finish. */
async function retried(h4b: H4B, options?: { force?: boolean }) {
  const signal = h4b.retry(options)
  if (!signal) throw new Error('nothing to retry')
  return finished(h4b, signal)
}

const texts = (h4b: H4B, role: 'user' | 'assistant') => h4b.messages.filter((m) => m.role === role).map(textOf)

describe('retry() (ADR 0033)', () => {
  it('runs the failed turn again without a new user message and drops what it left', async () => {
    const { transport, requests } = scripted([[...say('Sorry, try again.', 'a1'), failure({ code: 'model_unavailable' })], say('Hi there', 'a2')])
    const h4b = await setup(transport)

    const first = await h4b.ask('hello')
    expect(first.status).toMatchObject({ phase: 'error', error: 'Model unavailable', code: 'model_unavailable' })
    expect(first.status).not.toHaveProperty('retryOf')
    expect(h4b.retriable).toBe(true)
    expect(h4b.getSnapshot().retriable).toBe(true)
    expect(texts(h4b, 'assistant')).toEqual(['Sorry, try again.'])

    const signal = h4b.retry()
    expect(signal?.id).toBe(first.status.signal?.id)
    expect(h4b.retriable).toBe(false)
    const status = await finished(h4b, signal!)

    expect(status).toMatchObject({ phase: 'done', retryOf: first.status.turnId })
    expect(status.turnId).not.toBe(first.status.turnId)
    expect(texts(h4b, 'user')).toEqual(['hello'])
    expect(texts(h4b, 'assistant')).toEqual(['Hi there'])
    expect(h4b.messages.every((m) => m.turnId === status.turnId)).toBe(true)

    expect(requests[0]).not.toHaveProperty('retryOf')
    expect(requests[1]).toMatchObject({ retryOf: first.status.turnId, requestId: `${status.turnId}.0` })
    expect(requests[1]!.messages.map(textOf)).toEqual(['hello'])
    expect(h4b.getSnapshot().retriable).toBe(false)
    expect(h4b.retry()).toBeUndefined()
  })

  it('retries a turn whose transport threw, and reports the wait the error carried', async () => {
    const dropped = Object.assign(new Error('Backend error (HTTP 429)'), { retryAfterMs: 3000 })
    const { transport } = scripted([dropped, say('ok', 'a')])
    const h4b = await setup(transport)
    const stimuli: Stimulus[] = []
    h4b.on('stimulus', ({ stimulus }) => stimulus.type === 'error' && stimuli.push(stimulus))

    const first = await h4b.ask('hello')
    expect(first.status).toMatchObject({ phase: 'error', retryAfterMs: 3000 })
    expect(stimuli).toEqual([{ type: 'error', message: 'Backend error (HTTP 429)', retryAfterMs: 3000 }])
    expect(h4b.retriable).toBe(true)

    expect((await retried(h4b)).phase).toBe('done')
    expect(texts(h4b, 'assistant')).toEqual(['ok'])
  })

  it('passes the hints of the error stimulus on and leaves malformed ones out', async () => {
    const { transport } = scripted([[failure({ retryable: true, retryAfterMs: 500 })], [failure({ retryAfterMs: -1, retryable: 'yes' as never })]])
    const h4b = await setup(transport)
    expect((await h4b.ask('one')).status).toMatchObject({ retryable: true, retryAfterMs: 500 })
    const second = (await h4b.ask('two')).status
    expect(second).not.toHaveProperty('retryAfterMs')
    expect(second).not.toHaveProperty('retryable')
    expect(h4b.retriable).toBe(true)
  })

  it('does nothing when the error says trying again will not help, even with force', async () => {
    const { transport, requests } = scripted([[failure({ code: 'refused', retryable: false })]])
    const h4b = await setup(transport)
    const { status } = await h4b.ask('hello')
    expect(status).toMatchObject({ phase: 'error', retryable: false })
    expect(h4b.retriable).toBe(false)
    expect(h4b.retry()).toBeUndefined()
    expect(h4b.retry({ force: true })).toBeUndefined()
    expect(requests).toHaveLength(1)
    expect(texts(h4b, 'user')).toEqual(['hello'])
  })

  it('does nothing without a failed turn', async () => {
    const { transport } = scripted([say('ok', 'a')])
    const h4b = await setup(transport)
    expect(h4b.retry()).toBeUndefined()
    await h4b.ask('hello')
    expect(h4b.retriable).toBe(false)
    expect(h4b.retry()).toBeUndefined()
  })

  it('new input closes the window and the failed turn stays in the history', async () => {
    const { transport } = scripted([[failure()], say('fine', 'a')])
    const h4b = await setup(transport)
    await h4b.ask('first')
    const next = h4b.send('second')
    expect(h4b.retriable).toBe(false)
    await finished(h4b, next)
    expect(h4b.retry()).toBeUndefined()
    expect(texts(h4b, 'user')).toEqual(['first', 'second'])
  })

  it('input that arrived while the turn was failing closes the window too', async () => {
    let fail!: () => void
    const gate = new Promise<void>((resolve) => (fail = resolve))
    let calls = 0
    const transport: Transport = {
      name: 'gated',
      async *run() {
        if (++calls > 1) return yield* say('fine', 'a')
        await gate
        yield failure()
      },
    }
    const h4b = await setup(transport)
    const first = h4b.signal({ modality: 'text', parts: [{ type: 'text', text: 'first' }], source: 'test' })
    await h4b.when('turn.status', (status) => status.phase === 'acting')
    const second = h4b.signal({ modality: 'text', parts: [{ type: 'text', text: 'second' }], source: 'test', whileBusy: 'queue' })
    const failed = finished(h4b, first)
    fail()
    expect((await failed).phase).toBe('error')
    expect(h4b.retriable).toBe(false)
    await finished(h4b, second)
    expect(h4b.retriable).toBe(false)
  })

  it('a push or an action run by the page after the failure keeps the window open', async () => {
    const { transport } = scripted([[failure()], say('ok', 'a')])
    const h4b = await setup(transport, [{ name: 'ping', description: 'Ping', handler: () => 'pong' }])
    await h4b.ask('hello')
    await h4b.push(say('Still there?', 'p1'))
    await h4b.runAction('ping')
    expect(h4b.getSnapshot().retriable).toBe(true)
    expect((await retried(h4b)).phase).toBe('done')
    expect(texts(h4b, 'user')).toEqual(['hello'])
    expect(texts(h4b, 'assistant').filter(Boolean)).toEqual(['Still there?', 'ok'])
  })

  it('sends again the one-turn context the failed turn carried, unless a newer one took its key', async () => {
    const once = (key: string, text: string) =>
      h4b.signal({ kind: 'context', key, once: true, modality: 'gui-event', source: 'app', parts: [{ type: 'text', text }] })
    const { transport, requests } = scripted([[failure()], [failure()], say('ok', 'a')])
    const h4b = await setup(transport)
    once('news', 'v1')
    once('profile', 'dev')
    await h4b.ask('hello')
    expect(h4b.context).toHaveLength(0)

    once('news', 'v2')
    await retried(h4b)
    expect(requests[1]!.context.map((s) => textOf(s.parts)).sort()).toEqual(['dev', 'v2'])

    // The second retry carries what the first one carried.
    await retried(h4b)
    expect(requests[2]!.context.map((s) => textOf(s.parts)).sort()).toEqual(['dev', 'v2'])
    expect(h4b.context).toHaveLength(0)
  })

  it('keeps the first turn of the chain in retryOf', async () => {
    const { transport, requests } = scripted([[failure()], [failure()], say('ok', 'a')])
    const h4b = await setup(transport)
    const first = await h4b.ask('hello')
    const second = await retried(h4b)
    expect(second).toMatchObject({ phase: 'error', retryOf: first.status.turnId })
    const third = await retried(h4b)
    expect(third).toMatchObject({ phase: 'done', retryOf: first.status.turnId })
    expect(requests.map((r) => r.retryOf)).toEqual([undefined, first.status.turnId, first.status.turnId])
    expect(new Set(requests.map((r) => r.requestId)).size).toBe(3)
    expect(texts(h4b, 'user')).toEqual(['hello'])
  })

  it('an action that writes blocks the retry until forced; a readOnly one does not', async () => {
    const saved: string[] = []
    const actions: ActionDefinition<any, any>[] = [
      { name: 'save_note', description: 'Saves a note', handler: (args: { text: string }) => saved.push(args.text) },
      { name: 'read_page', description: 'Reads the page', readOnly: true, handler: () => 'text' },
    ]
    const call = (callId: string, name: string): Stimulus => ({ type: 'action.call', callId, name, args: { text: 'a' } })

    const reading = scripted([[call('c1', 'read_page')], [failure()], say('ok', 'a')])
    const reader = await setup(reading.transport, actions)
    await reader.ask('read')
    expect(reader.retriable).toBe(true)
    expect((await retried(reader)).phase).toBe('done')

    const writing = scripted([[call('c1', 'save_note')], [failure()], [call('c2', 'save_note')], say('saved', 'a')])
    const writer = await setup(writing.transport, actions)
    const first = await writer.ask('save')
    expect(first.status.phase).toBe('error')
    expect(writer.getSnapshot().retriable).toBe(false)
    expect(writer.retry()).toBeUndefined()
    expect(writing.requests).toHaveLength(2)

    const status = await retried(writer, { force: true })
    expect(status).toMatchObject({ phase: 'done', retryOf: first.status.turnId })
    expect(saved).toEqual(['a', 'a'])
    expect(writer.messages.every((m) => m.turnId === status.turnId)).toBe(true)
  })

  it('an action refused before its handler does not block the retry', async () => {
    const { transport } = scripted([[{ type: 'action.call', callId: 'c1', name: 'missing', args: {} }], [failure()], say('ok', 'a')])
    const h4b = await setup(transport)
    await h4b.ask('hello')
    expect(h4b.retriable).toBe(true)
  })

  it('turns that did not go to the transport are not retried', async () => {
    const { transport } = scripted([])
    const h4b = await setup(transport)
    h4b.capture(() => {
      throw new Error('capture failed')
    })
    const { status } = await h4b.ask('hello')
    expect(status).toMatchObject({ phase: 'error', route: 'capture' })
    expect(h4b.retriable).toBe(false)
    expect(h4b.retry()).toBeUndefined()
  })

  it('reset() closes the window', async () => {
    const { transport } = scripted([[failure()]])
    const h4b = await setup(transport)
    await h4b.ask('hello')
    await h4b.reset()
    expect(h4b.getSnapshot().retriable).toBe(false)
    expect(h4b.retry()).toBeUndefined()
  })

  it('new input joins a retry that is running and keeps retryOf', async () => {
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    const requests: TurnRequest[] = []
    const transport: Transport = {
      name: 'gated',
      async *run(request) {
        requests.push(request)
        if (requests.length === 1) return yield failure()
        if (requests.length === 2) await gate
        yield* say('ok', `a${requests.length}`)
      },
    }
    const h4b = await setup(transport)
    // `ask()` triggers never merge: send it as plain input.
    const first = await finished(h4b, h4b.send('hello'))
    h4b.retry()
    await h4b.when('turn.status', (status) => status.phase === 'acting')
    const merged = h4b.when('signal.merged', (event) => event.resumed)
    h4b.signal({ modality: 'text', parts: [{ type: 'text', text: 'and more' }], source: 'test', whileBusy: 'merge' })
    const { signal } = await merged
    const done = finished(h4b, signal)
    open()
    expect(await done).toMatchObject({ phase: 'done', retryOf: first.turnId })
    expect(requests.at(-1)!.retryOf).toBe(first.turnId)
    expect(h4b.messages.filter((m) => m.role === 'user')).toHaveLength(1)
  })
})
