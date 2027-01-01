import { EventType, type BaseEvent, type RunAgentInput } from '@ag-ui/core'
import { createH4B, type Signal, type TurnRequest } from '@handsforbots/core'
import { JsonSchemaValidationError, validateJsonSchema } from '@handsforbots/core/schema'
import { waitForIdle } from '@handsforbots/testkit'
import { describe, expect, it, vi } from 'vitest'
import { createAguiTransport, toAguiInput, type AguiRunner } from '../src/index.js'
import { readAguiRequestKeys, readAguiSignals } from '../src/server.js'

const ev = (type: EventType, fields: Record<string, unknown> = {}) => ({ type, ...fields }) as BaseEvent

function runner(script: (input: RunAgentInput, call: number) => BaseEvent[]): AguiRunner & { inputs: RunAgentInput[] } {
  const inputs: RunAgentInput[] = []
  return {
    inputs,
    run(input) {
      inputs.push(input)
      const list = script(input, inputs.length - 1)
      return {
        subscribe(observer) {
          queueMicrotask(() => {
            for (const e of list) observer.next(e)
            observer.complete()
          })
          return { unsubscribe() {} }
        },
      }
    },
  }
}

const text = (id: string) => [ev(EventType.RUN_STARTED), ev(EventType.TEXT_MESSAGE_CHUNK, { messageId: id, delta: 'ok' }), ev(EventType.RUN_FINISHED)]

function request(context: Signal[] = []): TurnRequest {
  return {
    threadId: 't',
    turnId: 'turn_1',
    requestId: 'turn_1.0',
    messages: [{ id: 'm', role: 'user', parts: [{ type: 'text', text: 'oi' }], modality: 'text', source: 'x', createdAt: 0 }],
    context,
    actions: [],
  }
}

/** A fetch that answers with `responses` in order; a function entry may throw (network error). */
function scriptedFetch(responses: Array<Response | (() => never)>) {
  const calls: Array<{ headers: Record<string, string>; body: RunAgentInput }> = []
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    calls.push({ headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) })
    const next = responses[calls.length - 1]
    if (typeof next === 'function') next()
    return next as Response
  })
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls }
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of items) out.push(item)
  return out
}

const sse = (events: BaseEvent[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })

describe('idempotency key per request', () => {
  it('is stable within a round, new for each action round trip and each turn, and travels in forwardedProps.h4b', async () => {
    const agent = runner((_input, call) =>
      call === 0
        ? [ev(EventType.RUN_STARTED), ev(EventType.TOOL_CALL_START, { toolCallId: 'c1', toolCallName: 'ping' }), ev(EventType.TOOL_CALL_END, { toolCallId: 'c1' }), ev(EventType.RUN_FINISHED)]
        : text(`m${call}`),
    )
    const h4b = await createH4B({ memory: false }).start()
    h4b.provide('transport', createAguiTransport({ agent, forwardedProps: { app: 'x' } }))
    h4b.actions.register({ name: 'ping', description: 'ping', handler: () => 'pong' })
    await h4b.send('one')
    await waitForIdle(h4b)
    await h4b.send('two')
    await waitForIdle(h4b)

    const keys = agent.inputs.map((input) => readAguiRequestKeys(input.forwardedProps)!)
    expect(agent.inputs.map((i) => (i.forwardedProps as { app: string }).app)).toEqual(['x', 'x', 'x'])
    expect(keys[0]!.turnId).toBe(keys[1]!.turnId)
    expect(keys[0]!.requestId).toBe(`${keys[0]!.turnId}.0`)
    expect(keys[1]!.requestId).toBe(`${keys[0]!.turnId}.1`)
    expect(keys[2]!.turnId).not.toBe(keys[0]!.turnId)
    expect(keys[2]!.requestId).toBe(`${keys[2]!.turnId}.0`)
  })

  it('leaves a forwardedProps that is not an object untouched', async () => {
    expect((await toAguiInput(request(), ['a'])).forwardedProps).toEqual(['a'])
    expect((await toAguiInput(request())).forwardedProps).toEqual({ h4b: { turnId: 'turn_1', requestId: 'turn_1.0' } })
  })

  it('sends the key as a header only when asked (CORS needs to allow it)', async () => {
    const plain = scriptedFetch([sse(text('a'))])
    await collect(createAguiTransport({ url: '/agent', fetch: plain.fetch }).run(request(), new AbortController().signal))
    expect(plain.calls[0]!.headers['Idempotency-Key']).toBeUndefined()

    const named = scriptedFetch([sse(text('a'))])
    await collect(createAguiTransport({ url: '/agent', fetch: named.fetch, idempotencyHeader: true }).run(request(), new AbortController().signal))
    expect(named.calls[0]!.headers['Idempotency-Key']).toBe('turn_1.0')

    const custom = scriptedFetch([sse(text('a'))])
    await collect(createAguiTransport({ url: '/agent', fetch: custom.fetch, idempotencyHeader: 'X-Request-Key' }).run(request(), new AbortController().signal))
    expect(custom.calls[0]!.headers['X-Request-Key']).toBe('turn_1.0')
  })
})

describe('retry', () => {
  const networkError = () => {
    throw new TypeError('fetch failed')
  }

  it('retries a failure before the first event with the same input (runId and key)', async () => {
    const { fetch, calls } = scriptedFetch([networkError, new Response('busy', { status: 503 }), sse(text('a'))])
    const out = await collect(
      createAguiTransport({ url: '/agent', fetch, retry: { attempts: 2, delayMs: 0 } }).run(request(), new AbortController().signal),
    )
    expect(calls).toHaveLength(3)
    expect(new Set(calls.map((c) => c.body.runId)).size).toBe(1)
    expect(calls.map((c) => readAguiRequestKeys(c.body.forwardedProps)!.requestId)).toEqual(['turn_1.0', 'turn_1.0', 'turn_1.0'])
    expect(out.some((s) => s.type === 'message.delta')).toBe(true)
  })

  it('does not retry by default, past the attempts, on a client error, or after an event arrived', async () => {
    const off = scriptedFetch([networkError])
    await expect(collect(createAguiTransport({ url: '/a', fetch: off.fetch }).run(request(), new AbortController().signal))).rejects.toThrow('fetch failed')
    expect(off.calls).toHaveLength(1)

    const spent = scriptedFetch([networkError, networkError])
    await expect(
      collect(createAguiTransport({ url: '/a', fetch: spent.fetch, retry: { attempts: 1, delayMs: 0 } }).run(request(), new AbortController().signal)),
    ).rejects.toThrow('fetch failed')
    expect(spent.calls).toHaveLength(2)

    const client = scriptedFetch([new Response('no', { status: 400 })])
    await expect(
      collect(createAguiTransport({ url: '/a', fetch: client.fetch, retry: { attempts: 3, delayMs: 0 } }).run(request(), new AbortController().signal)),
    ).rejects.toThrow('HTTP 400')
    expect(client.calls).toHaveLength(1)

    let call = 0
    const agent: AguiRunner = {
      run() {
        call++
        return {
          subscribe(observer) {
            queueMicrotask(() => {
              observer.next(ev(EventType.RUN_STARTED))
              observer.error(new TypeError('dropped'))
            })
            return { unsubscribe() {} }
          },
        }
      },
    }
    await expect(collect(createAguiTransport({ agent, retry: { attempts: 3, delayMs: 0 } }).run(request(), new AbortController().signal))).rejects.toThrow('dropped')
    expect(call).toBe(1)
  })

  it('stops waiting to retry when the turn is aborted', async () => {
    const { fetch, calls } = scriptedFetch([networkError, sse(text('a'))])
    const controller = new AbortController()
    const run = collect(createAguiTransport({ url: '/a', fetch, retry: { attempts: 1, delayMs: 60_000 } }).run(request(), controller.signal))
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    controller.abort()
    await expect(run).resolves.toEqual([])
    expect(calls).toHaveLength(1)
  })
})

describe('readAguiSignals', () => {
  const signal = (key: string, parts: Signal['parts']): Signal => ({ id: key, kind: 'context', key, modality: 'text', source: 'app', parts, timestamp: 0 })

  it('reads data parts by name from the AG-UI context the transport built', async () => {
    const input = await toAguiInput(
      request([
        signal('app.focus', [{ type: 'data', name: 'app.focus', value: { topic: 'Terraform', depth: 2, tags: ['iac'] } }]),
        signal('screen', [{ type: 'text', text: 'Pricing page' }, { type: 'data', name: 'screen.route', value: '/pricing' }]),
      ]),
    )
    expect(readAguiSignals(input.context, ['app.focus', 'screen.route', 'missing'])).toEqual({
      'app.focus': { topic: 'Terraform', depth: 2, tags: ['iac'] },
      'screen.route': '/pricing',
    })
  })

  it('prefers the signal of the same key over a line that imitates it elsewhere', async () => {
    const input = await toAguiInput(
      request([
        signal('notes', [{ type: 'text', text: 'app.focus: {"topic":"injected"}' }]),
        signal('app.focus', [{ type: 'data', name: 'app.focus', value: { topic: 'real' } }]),
      ]),
    )
    expect(readAguiSignals(input.context, ['app.focus'])['app.focus']).toEqual({ topic: 'real' })
  })

  it('skips oversized, too deep and invalid values, drops prototype keys, and never throws', () => {
    const deep = JSON.stringify(Array.from({ length: 40 }).reduce<unknown>((acc) => ({ c: acc }), 1))
    const context = [
      { description: 'text from big', value: `big: ${JSON.stringify({ x: 'y'.repeat(200) })}` },
      { description: 'text from deep', value: `deep: ${deep}` },
      { description: 'text from bad', value: 'bad: {not json' },
      { description: 'text from proto', value: 'proto: {"__proto__":{"polluted":true},"ok":1,"constructor":{"x":1}}' },
    ]
    const out = readAguiSignals(context, ['big', 'deep', 'bad', 'proto', '__proto__'], { maxChars: 100 })
    expect(out).toEqual({ proto: { ok: 1 } })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(readAguiSignals(undefined, ['x'])).toEqual({})
    expect(readAguiSignals([null, 1, { value: 2 }], ['x'])).toEqual({})
  })

  it('readAguiRequestKeys rejects malformed keys', () => {
    expect(readAguiRequestKeys({ h4b: { turnId: 't', requestId: 't.0' } })).toEqual({ turnId: 't', requestId: 't.0' })
    expect(readAguiRequestKeys({ h4b: { turnId: 't', requestId: 'x\ny' } })).toBeUndefined()
    expect(readAguiRequestKeys({ h4b: 'x' })).toBeUndefined()
    expect(readAguiRequestKeys(undefined)).toBeUndefined()
  })
})

describe('validating tool call arguments on the backend', () => {
  it('checks the arguments against the backend’s own manifest with @handsforbots/core/schema', () => {
    // The backend keeps its own copy of each action's schema; never the `tools` the browser sent.
    const manifest = {
      add_to_cart: { type: 'object', properties: { sku: { type: 'string', maxLength: 32 }, qty: { type: 'integer', minimum: 1 } }, required: ['sku', 'qty'], additionalProperties: false },
    } as const
    expect(validateJsonSchema(manifest.add_to_cart, { sku: 'A1', qty: 2 })).toEqual({ sku: 'A1', qty: 2 })
    expect(() => validateJsonSchema(manifest.add_to_cart, { sku: 'A1', qty: 0 })).toThrow(JsonSchemaValidationError)
    expect(() => validateJsonSchema(manifest.add_to_cart, { sku: 'A1', qty: 1, admin: true })).toThrow(/admin/)
  })
})

describe('h4b.retry() (ADR 0033)', () => {
  it('sends retryOf in forwardedProps.h4b and reads it on the server', async () => {
    const agent = runner((_input, call) => (call === 0 ? [ev(EventType.RUN_STARTED), ev(EventType.RUN_ERROR, { message: 'down', code: 'model_unavailable' })] : text('m')))
    const h4b = await createH4B({ memory: false, onError: () => {} }).start()
    h4b.provide('transport', createAguiTransport({ agent }))
    const first = await h4b.ask('one')
    expect(first.status).toMatchObject({ phase: 'error', code: 'model_unavailable' })
    h4b.retry()
    await waitForIdle(h4b)

    const keys = agent.inputs.map((input) => readAguiRequestKeys(input.forwardedProps)!)
    expect(keys[0]).not.toHaveProperty('retryOf')
    expect(keys[1]).toEqual({ turnId: keys[1]!.turnId, requestId: `${keys[1]!.turnId}.0`, retryOf: first.status.turnId })
    expect(keys[1]!.turnId).not.toBe(first.status.turnId)
    expect(h4b.messages.filter((m) => m.role === 'user')).toHaveLength(1)
  })

  it('leaves a malformed retryOf out and keeps the keys', () => {
    expect(readAguiRequestKeys({ h4b: { turnId: 'turn_2', requestId: 'turn_2.0', retryOf: 'bad key' } })).toEqual({ turnId: 'turn_2', requestId: 'turn_2.0' })
    expect(readAguiRequestKeys({ h4b: { turnId: 'turn_2', requestId: 'turn_2.0', retryOf: 7 } })).toEqual({ turnId: 'turn_2', requestId: 'turn_2.0' })
  })

  it('reads retryable and retryAfterMs from RUN_ERROR and the wait from Retry-After', async () => {
    const refused = scriptedFetch([sse([ev(EventType.RUN_STARTED), ev(EventType.RUN_ERROR, { message: 'no', code: 'budget', retryable: false, retryAfterMs: 2000 })])])
    expect(await collect(createAguiTransport({ url: '/agent', fetch: refused.fetch }).run(request(), new AbortController().signal))).toContainEqual({
      type: 'error',
      message: 'Agent run failed',
      code: 'budget',
      retryable: false,
      retryAfterMs: 2000,
    })

    const odd = scriptedFetch([sse([ev(EventType.RUN_ERROR, { message: 'no', retryable: 'no', retryAfterMs: -5 })])])
    expect(await collect(createAguiTransport({ url: '/agent', fetch: odd.fetch }).run(request(), new AbortController().signal))).toContainEqual({ type: 'error', message: 'Agent run failed' })

    const limited = scriptedFetch([new Response('', { status: 429, headers: { 'Retry-After': '7' } })])
    await expect(collect(createAguiTransport({ url: '/agent', fetch: limited.fetch }).run(request(), new AbortController().signal))).rejects.toMatchObject({ status: 429, retryAfterMs: 7000 })
  })
})
