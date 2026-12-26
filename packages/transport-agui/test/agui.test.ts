import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { EventType, type BaseEvent, type RunAgentInput } from '@ag-ui/core'
import { EventEncoder } from '@ag-ui/encoder'
import { createH4B, mediaOf, textOf, type Message } from '@handsforbots/core'
import { afterEach, describe, expect, it } from 'vitest'
import {
  A2UI_ACTIVITY_TYPE,
  agui,
  CUSTOM_EVENTS,
  createEventMapper,
  toAguiMessages,
  type AguiRunner,
} from '../src/index.js'

const ev = (type: EventType, fields: Record<string, unknown> = {}) => ({ type, ...fields }) as BaseEvent

function runner(events: BaseEvent[] | ((input: RunAgentInput) => BaseEvent[])): AguiRunner & { inputs: RunAgentInput[] } {
  const inputs: RunAgentInput[] = []
  return {
    inputs,
    run(input) {
      inputs.push(input)
      const list = typeof events === 'function' ? events(input) : events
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

async function idle(h4b: ReturnType<typeof createH4B>) {
  await new Promise((r) => setTimeout(r, 0))
  const deadline = Date.now() + 5000
  while (h4b.busy && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2))
}

describe('event mapper', () => {
  it('maps text, tool calls, state, custom and errors', () => {
    const map = createEventMapper()
    const out = [
      ev(EventType.TEXT_MESSAGE_START, { messageId: 'm', role: 'assistant' }),
      ev(EventType.TEXT_MESSAGE_CONTENT, { messageId: 'm', delta: 'Oi' }),
      ev(EventType.TEXT_MESSAGE_END, { messageId: 'm' }),
      ev(EventType.TOOL_CALL_START, { toolCallId: 't', toolCallName: 'highlight', parentMessageId: 'm' }),
      ev(EventType.TOOL_CALL_ARGS, { toolCallId: 't', delta: '{"selector":' }),
      ev(EventType.TOOL_CALL_ARGS, { toolCallId: 't', delta: '"#save"}' }),
      ev(EventType.TOOL_CALL_END, { toolCallId: 't' }),
      ev(EventType.STATE_DELTA, { delta: [{ op: 'add', path: '/a', value: 1 }] }),
      ev(EventType.CUSTOM, { name: 'h4b.ui.effect', value: { name: 'scroll', value: '#top' } }),
      ev(EventType.RUN_ERROR, { message: 'nope' }),
    ].flatMap(map)

    expect(out).toEqual([
      { type: 'message.start', messageId: 'm' },
      { type: 'message.delta', messageId: 'm', delta: 'Oi' },
      { type: 'message.end', messageId: 'm' },
      { type: 'action.call', callId: 't', name: 'highlight', args: { selector: '#save' }, messageId: 'm' },
      { type: 'state.patch', patch: [{ op: 'add', path: '/a', value: 1 }] },
      { type: 'ui.effect', name: 'scroll', value: '#top' },
      { type: 'error', message: 'Agent run failed' },
    ])
  })

  it('expands chunk events and flushes them when the run finishes', () => {
    const map = createEventMapper()
    const out = [
      ev(EventType.TEXT_MESSAGE_CHUNK, { messageId: 'm', delta: 'a' }),
      ev(EventType.TEXT_MESSAGE_CHUNK, { delta: 'b' }),
      ev(EventType.TOOL_CALL_CHUNK, { toolCallId: 't', toolCallName: 'go', delta: '{"x"' }),
      ev(EventType.TOOL_CALL_CHUNK, { delta: ':1}' }),
      ev(EventType.RUN_FINISHED, { threadId: 'th', runId: 'r' }),
    ].flatMap(map)
    expect(out).toEqual([
      { type: 'message.start', messageId: 'm' },
      { type: 'message.delta', messageId: 'm', delta: 'a' },
      { type: 'message.delta', messageId: 'm', delta: 'b' },
      { type: 'action.call', callId: 't', name: 'go', args: { x: 1 }, messageId: undefined },
      { type: 'message.end', messageId: 'm' },
    ])
  })

  it('maps CUSTOM h4b.ui.surface to ui.surface', () => {
    const map = createEventMapper()
    const out = map(ev(EventType.CUSTOM, {
      name: 'h4b.ui.surface',
      value: {
        surfaceId: 's1',
        kind: 'mcp-app',
        op: 'snapshot',
        component: 'mcp-app',
        payload: { html: '<p>hi</p>' },
        slot: 'message',
        messageId: 'm1',
      },
    }))
    expect(out).toEqual([
      {
        type: 'ui.surface',
        surfaceId: 's1',
        kind: 'mcp-app',
        op: 'snapshot',
        component: 'mcp-app',
        payload: { html: '<p>hi</p>' },
        slot: 'message',
        messageId: 'm1',
      },
    ])
  })
})

describe('sources and citations', () => {
  const source = { id: 'c1', title: 'Autotrac', trail: ['Autotrac', 'Cap. 1'], url: 'https://example.com/autotrac#cap-1', excerpt: 'Trecho' }

  it('maps h4b.sources and h4b.citations to the message in progress or the one named', () => {
    const map = createEventMapper()
    const out = [
      ev(EventType.CUSTOM, { name: 'h4b.sources', value: { messageId: 'm', sources: [source, { id: 'c2', title: 'Outro', extra: 1, url: 7 }] } }),
      ev(EventType.TEXT_MESSAGE_START, { messageId: 'm', role: 'assistant' }),
      ev(EventType.TEXT_MESSAGE_CONTENT, { messageId: 'm', delta: 'Autotrac rastreia.' }),
      ev(EventType.CUSTOM, { name: 'h4b.sources', value: { sources: [{ id: 'c3', title: 'Mais' }, { title: 'sem id' }] } }),
      ev(EventType.TEXT_MESSAGE_END, { messageId: 'm' }),
      ev(EventType.CUSTOM, { name: 'h4b.citations', value: { citations: [{ start: 0, end: 18, sourceIds: ['c1'] }] } }),
    ].flatMap(map)
    expect(out).toEqual([
      { type: 'message.part', messageId: 'm', part: { type: 'source', ...source } },
      { type: 'message.part', messageId: 'm', part: { type: 'source', id: 'c2', title: 'Outro' } },
      { type: 'message.start', messageId: 'm' },
      { type: 'message.delta', messageId: 'm', delta: 'Autotrac rastreia.' },
      { type: 'message.part', messageId: 'm', part: { type: 'source', id: 'c3', title: 'Mais' } },
      { type: 'message.end', messageId: 'm' },
      { type: 'message.citations', messageId: 'm', citations: [{ start: 0, end: 18, sourceIds: ['c1'] }] },
    ])
  })

  it('does not send sources back in the history', async () => {
    const messages: Message[] = [
      {
        id: 'a1',
        role: 'assistant',
        createdAt: 0,
        parts: [
          { type: 'source', id: 'c1', title: 'Autotrac' },
          { type: 'text', text: 'Autotrac rastreia.', citations: [{ start: 0, end: 18, sourceIds: ['c1'] }] },
        ],
      },
    ]
    expect(await toAguiMessages(messages)).toEqual([{ id: 'a1', role: 'assistant', content: 'Autotrac rastreia.' }])
  })
})

describe('media (h4b.media)', () => {
  const pic = {
    type: 'image' as const,
    id: 'm1',
    mimeType: 'image/png',
    source: { kind: 'url' as const, url: 'https://cdn.example.com/chart.png' },
    alt: 'Fleet chart',
    caption: 'Q4 deliveries',
    width: 800,
    height: 450,
  }

  it('exposes CUSTOM_EVENTS.media and maps h4b.media to message.part stimuli', () => {
    expect(CUSTOM_EVENTS.media).toBe('h4b.media')
    const map = createEventMapper()
    const out = [
      ev(EventType.CUSTOM, {
        name: CUSTOM_EVENTS.media,
        value: { messageId: 'm', media: [pic, { type: 'image', mimeType: 'image/jpeg', source: { kind: 'url', url: 'https://cdn.example.com/2.jpg' }, extra: 1 }, { type: 'image' }] },
      }),
      ev(EventType.TEXT_MESSAGE_START, { messageId: 'm', role: 'assistant' }),
      ev(EventType.TEXT_MESSAGE_CONTENT, { messageId: 'm', delta: 'Veja o gráfico.' }),
      ev(EventType.CUSTOM, {
        name: CUSTOM_EVENTS.media,
        value: { media: [{ type: 'video', id: 'm3', mimeType: 'video/mp4', source: { kind: 'url', url: 'https://cdn.example.com/clip.mp4' } }] },
      }),
      ev(EventType.TEXT_MESSAGE_END, { messageId: 'm' }),
    ].flatMap(map)

    expect(out).toEqual([
      { type: 'message.part', messageId: 'm', part: pic },
      { type: 'message.part', messageId: 'm', part: { type: 'image', mimeType: 'image/jpeg', source: { kind: 'url', url: 'https://cdn.example.com/2.jpg' } } },
      { type: 'message.start', messageId: 'm' },
      { type: 'message.delta', messageId: 'm', delta: 'Veja o gráfico.' },
      { type: 'message.part', messageId: 'm', part: { type: 'video', id: 'm3', mimeType: 'video/mp4', source: { kind: 'url', url: 'https://cdn.example.com/clip.mp4' } } },
      { type: 'message.end', messageId: 'm' },
    ])
  })

  it('stores h4b.media in the assistant message and snapshot, deduplicates by id, and does not send assistant media back', async () => {
    let seq = 0
    const agent = runner(() => {
      const id = `a${++seq}`
      return [
        ev(EventType.TEXT_MESSAGE_START, { messageId: id, role: 'assistant' }),
        ev(EventType.TEXT_MESSAGE_CONTENT, { messageId: id, delta: 'Aqui está.' }),
        ev(EventType.CUSTOM, { name: CUSTOM_EVENTS.media, value: { media: [pic] } }),
        ev(EventType.CUSTOM, { name: CUSTOM_EVENTS.media, value: { messageId: id, media: [{ ...pic, caption: 'Updated Q4' }] } }),
        ev(EventType.TEXT_MESSAGE_END, { messageId: id }),
        ev(EventType.RUN_FINISHED, { threadId: 't', runId: `r${seq}` }),
      ]
    })
    const h4b = createH4B({ plugins: [agui({ agent })] })
    await h4b.start()
    try {
      await h4b.ask('me mostra o gráfico')
      const assistant = h4b.messages.find((m) => m.role === 'assistant')!
      expect(textOf(assistant)).toBe('Aqui está.')
      expect(mediaOf(assistant)).toEqual([{ ...pic, caption: 'Updated Q4' }])
      expect(mediaOf(h4b.conversation.snapshot().messages[1]!)).toEqual([{ ...pic, caption: 'Updated Q4' }])

      await h4b.ask('próximo')
      const secondRunAssistant = agent.inputs[1]!.messages.find((m) => m.role === 'assistant')
      expect(secondRunAssistant).toEqual({ id: assistant.id, role: 'assistant', content: 'Aqui está.' })
    } finally {
      await h4b.stop()
    }
  })
})

describe('message conversion', () => {
  it('converts history, tool calls and media to AG-UI messages', async () => {
    const messages: Message[] = [
      {
        id: 'u1',
        role: 'user',
        modality: 'image',
        source: 'camera',
        createdAt: 0,
        parts: [
          { type: 'text', text: 'o que é isso?' },
          { type: 'image', mimeType: 'image/png', source: { kind: 'blob', blob: new Blob([new Uint8Array([1, 2, 3])]) } },
        ],
      },
      { id: 'a1', role: 'assistant', parts: [], toolCalls: [{ id: 'c1', name: 'zoom', args: { level: 2 } }], createdAt: 0 },
      { id: 't1', role: 'tool', toolCallId: 'c1', name: 'zoom', result: { ok: true }, createdAt: 0 },
      { id: 'a2', role: 'assistant', parts: [], createdAt: 0 },
    ]
    expect(await toAguiMessages(messages)).toEqual([
      {
        id: 'u1',
        role: 'user',
        content: [
          { type: 'text', text: 'o que é isso?' },
          { type: 'image', source: { type: 'data', value: 'AQID', mimeType: 'image/png' } },
        ],
      },
      {
        id: 'a1',
        role: 'assistant',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'zoom', arguments: '{"level":2}' } }],
      },
      { id: 't1', role: 'tool', toolCallId: 'c1', content: '{"ok":true}' },
    ])
  })
})

describe('transport with injected agent', () => {
  it('sends actions as tools and context, and runs frontend tool round trips', async () => {
    const agent = runner((input) =>
      input.messages.at(-1)?.role === 'tool'
        ? [ev(EventType.TEXT_MESSAGE_CHUNK, { messageId: 'done', delta: 'Destacado.' }), ev(EventType.RUN_FINISHED, {})]
        : [
            ev(EventType.TOOL_CALL_START, { toolCallId: 'c1', toolCallName: 'highlight' }),
            ev(EventType.TOOL_CALL_ARGS, { toolCallId: 'c1', delta: '{"selector":"#save"}' }),
            ev(EventType.TOOL_CALL_END, { toolCallId: 'c1' }),
            ev(EventType.RUN_FINISHED, {}),
          ],
    )
    const highlighted: string[] = []
    const h4b = await createH4B({
      plugins: [agui({ agent })],
      actions: [
        {
          name: 'highlight',
          description: 'Highlight an element',
          parameters: { type: 'object', properties: { selector: { type: 'string' } } },
          handler: ({ selector }: { selector: string }) => {
            highlighted.push(selector)
            return { ok: true }
          },
        },
      ],
    }).start()
    h4b.signal({ kind: 'context', key: 'page', modality: 'gui-event', parts: [{ type: 'data', name: 'page', value: '/editor' }], source: 'host' })
    h4b.send('onde salvo?')
    await idle(h4b)

    expect(highlighted).toEqual(['#save'])
    expect(agent.inputs).toHaveLength(2)
    expect(agent.inputs[0]!.tools[0]!.name).toBe('highlight')
    expect(agent.inputs[0]!.context).toEqual([{ description: 'gui-event from page', value: 'page: "/editor"' }])
    expect(agent.inputs[1]!.messages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'c1', content: '{"ok":true}' })
    expect(textOf(h4b.messages.at(-1)!)).toBe('Destacado.')
  })
})

describe('transport over HTTP (HttpAgent + SSE)', () => {
  let server: Server | undefined
  afterEach(() => server?.close())

  it('streams from a real AG-UI endpoint', async () => {
    const received: RunAgentInput[] = []
    server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const input = JSON.parse(body) as RunAgentInput
      received.push(input)
      const encoder = new EventEncoder({ accept: req.headers.accept })
      res.writeHead(200, { 'Content-Type': encoder.getContentType() })
      const send = (e: BaseEvent) => res.write(encoder.encode(e))
      send(ev(EventType.RUN_STARTED, { threadId: input.threadId, runId: input.runId }))
      send(ev(EventType.TEXT_MESSAGE_START, { messageId: 'm1', role: 'assistant' }))
      for (const word of ['Olá', ' do', ' servidor']) send(ev(EventType.TEXT_MESSAGE_CONTENT, { messageId: 'm1', delta: word }))
      send(ev(EventType.TEXT_MESSAGE_END, { messageId: 'm1' }))
      send(ev(EventType.RUN_FINISHED, { threadId: input.threadId, runId: input.runId }))
      res.end()
    })
    await new Promise<void>((resolve) => server!.listen(0, resolve))
    const { port } = server.address() as AddressInfo

    const h4b = await createH4B({ plugins: [agui({ url: `http://127.0.0.1:${port}/agent` })] }).start()
    h4b.send('oi')
    await idle(h4b)

    expect(received[0]!.messages).toEqual([{ id: expect.any(String), role: 'user', content: 'oi' }])
    expect(h4b.getSnapshot().turn?.phase).toBe('done')
    expect(textOf(h4b.messages.at(-1)!)).toBe('Olá do servidor')
  })

  const sseServer = (blocks: string[]) =>
    createServer(async (req, res) => {
      for await (const _ of req) void _
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const block of blocks) res.write(`${block}\n\n`)
      res.end()
    })

  it('ignores a closing data: [DONE]', async () => {
    const event = (e: BaseEvent) => `data: ${JSON.stringify(e)}`
    server = sseServer([
      event(ev(EventType.RUN_STARTED, { threadId: 't', runId: 'r' })),
      event(ev(EventType.TEXT_MESSAGE_CHUNK, { messageId: 'm', delta: 'fim' })),
      event(ev(EventType.RUN_FINISHED, { threadId: 't', runId: 'r' })),
      'data: [DONE]',
    ])
    await new Promise<void>((resolve) => server!.listen(0, resolve))
    const { port } = server.address() as AddressInfo
    const h4b = await createH4B({ plugins: [agui({ url: `http://127.0.0.1:${port}/agent` })] }).start()
    const result = await h4b.ask('oi')
    expect(result.status.phase).toBe('done')
    expect(textOf(result.messages.at(-1)!)).toBe('fim')
  })

  it('fails the turn with a clear error when an event is not JSON', async () => {
    server = sseServer(['data: oops'])
    await new Promise<void>((resolve) => server!.listen(0, resolve))
    const { port } = server.address() as AddressInfo
    const h4b = await createH4B({ plugins: [agui({ url: `http://127.0.0.1:${port}/agent` })], onError: () => {} }).start()
    const result = await h4b.ask('oi')
    expect(result.status).toMatchObject({ phase: 'error', error: expect.stringContaining('not JSON') })
  })
})

describe('interop with @ag-ui/client', () => {
  let server: Server | undefined
  afterEach(() => server?.close())

  it('accepts the official HttpAgent as an injected agent', async () => {
    const { HttpAgent } = await import('@ag-ui/client')
    server = createServer(async (req, res) => {
      for await (const _ of req) void _
      const encoder = new EventEncoder({ accept: req.headers.accept })
      res.writeHead(200, { 'Content-Type': encoder.getContentType() })
      res.write(encoder.encode(ev(EventType.RUN_STARTED, { threadId: 't', runId: 'r' })))
      res.write(encoder.encode(ev(EventType.TEXT_MESSAGE_CHUNK, { messageId: 'm', delta: 'via HttpAgent' })))
      res.write(encoder.encode(ev(EventType.RUN_FINISHED, { threadId: 't', runId: 'r' })))
      res.end()
    })
    await new Promise<void>((resolve) => server!.listen(0, resolve))
    const { port } = server.address() as AddressInfo
    const url = `http://127.0.0.1:${port}/agent`
    const h4b = await createH4B({ plugins: [agui({ agent: () => new HttpAgent({ url }) })] }).start()
    const result = await h4b.ask('oi')
    expect(textOf(result.messages.at(-1)!)).toBe('via HttpAgent')
  })

  it('reports HTTP errors from the endpoint', async () => {
    server = createServer((_req, res) => {
      res.writeHead(503)
      res.end()
    })
    await new Promise<void>((resolve) => server!.listen(0, resolve))
    const { port } = server.address() as AddressInfo
    const h4b = await createH4B({
      plugins: [agui({ url: `http://127.0.0.1:${port}/agent` })],
      onError: () => {},
    }).start()
    const result = await h4b.ask('oi')
    expect(result.status).toMatchObject({ phase: 'error', error: 'Agent request failed (HTTP 503)' })
  })
})

describe('A2UI activity events', () => {
  it('maps A2UI ACTIVITY_SNAPSHOT to ui.surface and defaults replace to true', () => {
    const map = createEventMapper()
    const content = { surfaceId: 'main', components: [] }
    const omittedReplace = map(ev(EventType.ACTIVITY_SNAPSHOT, {
      messageId: 'm1',
      activityType: A2UI_ACTIVITY_TYPE,
      content,
    }))
    const explicitFalse = map(ev(EventType.ACTIVITY_SNAPSHOT, {
      messageId: 'm2',
      activityType: 'a2ui-surface',
      content,
      replace: false,
    }))

    expect(omittedReplace).toEqual([
      {
        type: 'ui.surface',
        surfaceId: 'm1',
        kind: 'a2ui',
        op: 'snapshot',
        payload: { content, replace: true },
      },
    ])
    expect(explicitFalse).toEqual([
      {
        type: 'ui.surface',
        surfaceId: 'm2',
        kind: 'a2ui',
        op: 'snapshot',
        payload: { content, replace: false },
      },
    ])
  })

  it('maps A2UI ACTIVITY_DELTA to ui.surface and defaults non-array patch to []', () => {
    const map = createEventMapper()
    const patch = [{ op: 'replace', path: '/title', value: 'Updated' }]
    const validPatch = map(ev(EventType.ACTIVITY_DELTA, {
      messageId: 'm1',
      activityType: A2UI_ACTIVITY_TYPE,
      patch,
    }))
    const invalidPatch = map(ev(EventType.ACTIVITY_DELTA, {
      activityType: 'a2ui-surface',
      patch: { op: 'replace' },
    }))

    expect(validPatch).toEqual([
      {
        type: 'ui.surface',
        surfaceId: 'm1',
        kind: 'a2ui',
        op: 'delta',
        payload: { patch },
      },
    ])
    expect(invalidPatch).toEqual([
      {
        type: 'ui.surface',
        surfaceId: undefined,
        kind: 'a2ui',
        op: 'delta',
        payload: { patch: [] },
      },
    ])
  })

  it('falls back to agui.<type> for non-A2UI activity events', () => {
    const map = createEventMapper()
    const snapshot = ev(EventType.ACTIVITY_SNAPSHOT, {
      messageId: 'm1',
      activityType: 'progress',
      content: { percent: 50 },
    })
    const delta = ev(EventType.ACTIVITY_DELTA, {
      messageId: 'm1',
      activityType: 'progress',
      patch: [{ op: 'replace', path: '/percent', value: 100 }],
    })

    expect(map(snapshot)).toEqual([{ type: 'custom', name: 'agui.ACTIVITY_SNAPSHOT', value: snapshot }])
    expect(map(delta)).toEqual([{ type: 'custom', name: 'agui.ACTIVITY_DELTA', value: delta }])
  })
})

describe('CUSTOM h4b.inline.actions', () => {
  it('maps h4b.inline.actions to message.inline_actions, defaulting to the last seen message and filtering invalid items', () => {
    const map = createEventMapper()
    map(ev(EventType.TEXT_MESSAGE_START, { messageId: 'm1', role: 'assistant' }))
    const out = map(
      ev(EventType.CUSTOM, {
        name: CUSTOM_EVENTS.inlineActions,
        value: {
          actions: [
            { at: 0, name: 'wink', args: {} },
            { at: 12, name: 'open_gallery', args: { id: 'autotrac' } },
            { at: -1, name: 'bad', args: {} },
            { at: 5, name: 'bad name!', args: {} },
          ],
        },
      }),
    )
    expect(out).toEqual([
      {
        type: 'message.inline_actions',
        messageId: 'm1',
        actions: [
          { at: 0, name: 'wink', args: {} },
          { at: 12, name: 'open_gallery', args: { id: 'autotrac' } },
        ],
      },
    ])
  })
})
