import { createH4B, type Stimulus, type TurnRequest } from '@handsforbots/core'
import { reply, scriptedTransport, waitForIdle } from '@handsforbots/testkit'
import { createAguiTransport, createEventMapper, toAguiInput } from '@handsforbots/transport-agui'
import { describe, expect, it } from 'vitest'
import { conversationState, DEFAULT_SECTIONS, STATE_KEY, type ConversationStateOptions, type StateView } from '../src/index.js'
import {
  conversationStatePatch,
  conversationStatePrompt,
  defineSections,
  readConversationState,
  STATE_SERVER_EFFECT,
  stateUpdateSchema,
  type StateUpdate,
} from '../src/server.js'

const sections = defineSections({
  ...DEFAULT_SECTIONS,
  searchFocus: { kind: 'value', writer: 'server', description: 'Subject of the active search.', maxChars: 80 },
  seen: { kind: 'list', writer: 'server', description: 'Sections already shown.', max: 3, maxChars: 40 },
  flow: { kind: 'value', writer: 'server', description: 'Flow step.', values: ['intro', 'exploring', 'closing'] },
})

const server = (update: StateUpdate): Stimulus => ({ type: 'ui.effect', name: STATE_SERVER_EFFECT, value: update })
const model = (update: StateUpdate): Stimulus => ({ type: 'ui.effect', name: STATE_KEY, value: update })

const sent = (request: TurnRequest | undefined): StateView | undefined => {
  const part = request?.context.find((s) => s.key === STATE_KEY)?.parts[0]
  return part?.type === 'data' ? (part.value as StateView) : undefined
}

async function setup(script: (request: TurnRequest, round: number) => Stimulus[], options: ConversationStateOptions = {}) {
  const transport = scriptedTransport(script)
  const h4b = await createH4B({ memory: false, plugins: [conversationState({ sections, ...options })] }).start()
  h4b.provide('transport', transport)
  const say = async (text: string) => {
    await h4b.send(text)
    await waitForIdle(h4b)
  }
  return { h4b, transport, say, service: h4b.get('conversationState')! }
}

describe('server sections (writer: server)', () => {
  it('applies a server write as soon as it arrives, without evidence, with origin server and high confidence', async () => {
    let seenMidRun: unknown
    const { h4b, say, service } = await setup((_r, round) => {
      if (round > 0) return reply('ok')
      return [server({ ops: [{ op: 'set', section: 'searchFocus', text: 'Terraform', scope: 'acme', attrs: { topK: 5 } }] }), ...reply('Buscando.')]
    })
    h4b.on('stimulus', ({ stimulus }) => {
      if (stimulus.type === 'message.delta') seenMidRun ??= service.getState().items.searchFocus?.[0]?.text
    })
    await say('fale do terraform')
    expect(seenMidRun).toBe('Terraform') // applied before the turn ended
    expect(service.getState().items.searchFocus).toEqual([
      expect.objectContaining({ text: 'Terraform', scope: 'acme', attrs: { topK: 5 }, origin: 'server', confidence: 'high', by: 'server' }),
    ])
    expect(service.history().at(-1)).toMatchObject({ by: 'server', changes: [expect.objectContaining({ section: 'searchFocus' })] })
  })

  it('the next request of the same turn already carries a server write', async () => {
    const { h4b, transport, say } = await setup((_r, round) =>
      round === 0
        ? [server({ ops: [{ op: 'set', section: 'flow', text: 'exploring' }] }), { type: 'action.call', callId: 'c1', name: 'ping', args: {} }]
        : reply('done'),
    )
    h4b.actions.register({ name: 'ping', description: 'ping', handler: () => 'pong' })
    await say('oi')
    expect(transport.requests).toHaveLength(2)
    expect(transport.requests[1]!.turnId).toBe(transport.requests[0]!.turnId)
    expect(sent(transport.requests[1])!.sections.flow).toMatchObject({ text: 'exploring', origin: 'server' })
  })

  it('works together with a StateUpdater, which keeps writing the model sections', async () => {
    const { transport, say, service } = await setup(
      (_r, round) => (round === 0 ? [server({ ops: [{ op: 'add', section: 'seen', id: 'intro', text: 'Intro', attrs: { depth: 1 } }] }), ...reply('ok')] : reply('ok')),
      { updates: ({ messages }) => ({ ops: [{ op: 'set', section: 'topic', text: `about ${messages.length}` }] }) },
    )
    await say('oi')
    await service.settled()
    await say('de novo')
    const view = sent(transport.requests[1])!
    expect(view.sections.seen).toEqual([expect.objectContaining({ id: 'intro', attrs: { depth: 1 }, origin: 'server' })])
    expect(view.sections.topic).toMatchObject({ text: 'about 2' })
  })

  it('the model cannot write a server section, and the server cannot write a model section', async () => {
    const { transport, say, service } = await setup((_r, round) =>
      round === 0
        ? [
            model({ ops: [{ op: 'set', section: 'searchFocus', text: 'hijack' }] }),
            server({ ops: [{ op: 'add', section: 'facts', text: 'server fact' }, { op: 'set', section: 'flow', text: 'intro' }] }),
            ...reply('ok'),
          ]
        : reply('ok'),
    )
    await say('oi')
    expect(service.getState().items.searchFocus).toBeUndefined()
    expect(service.getState().items.facts).toBeUndefined()
    expect(service.getState().items.flow?.[0]?.text).toBe('intro')
    await say('a')
    const view = sent(transport.requests[1])!
    // The model hears about its own rejection; the server's goes apart, once.
    expect(view.rejected).toEqual([expect.objectContaining({ reason: 'server-owned', section: 'searchFocus' })])
    expect(view.serverRejected).toEqual([expect.objectContaining({ reason: 'model-owned', section: 'facts' })])
    await say('b')
    expect(sent(transport.requests[2])!.serverRejected).toBeUndefined()
  })

  it('keeps the guarantees: stale against base, values, section max, screen and locked', async () => {
    const { h4b, service } = await setup(() => reply('ok'), { screen: (text, { by }) => (by === 'server' && text.includes('secret') ? false : text) })
    service.update({ ops: [{ op: 'set', section: 'searchFocus', text: 'Terraform' }] }, { by: 'server' }) // rev 1
    service.update({ ops: [{ op: 'set', section: 'searchFocus', text: 'OpenTofu' }] }, { by: 'server' }) // rev 2
    const stale = service.update({ base: 1, ops: [{ op: 'set', section: 'searchFocus', text: 'Pulumi' }] }, { by: 'server' })
    expect(stale.rejected[0]!.reason).toBe('stale')
    expect(service.update({ ops: [{ op: 'set', section: 'flow', text: 'nope' }] }, { by: 'server' }).rejected[0]!.reason).toBe('not-allowed-value')
    expect(service.update({ ops: [{ op: 'set', section: 'searchFocus', text: 'a secret' }] }, { by: 'server' }).rejected[0]!.reason).toBe('screened')
    const full = service.update({ ops: ['a', 'b', 'c', 'd'].map((id) => ({ op: 'add' as const, section: 'seen', id, text: id })) }, { by: 'server' })
    expect(full.rejected).toEqual([expect.objectContaining({ index: 3, reason: 'section-full' })])
    service.update({ ops: [{ op: 'set', section: 'searchFocus', text: 'Fixo', locked: true }] }) // the page locks it
    expect(service.update({ ops: [{ op: 'set', section: 'searchFocus', text: 'x' }] }, { by: 'server' }).rejected[0]!.reason).toBe('locked')
    // Removals are deterministic: no maxRemovals cap for the server.
    expect(service.update({ ops: ['a', 'b', 'c'].map((id) => ({ op: 'remove' as const, section: 'seen', id, reason: 'reset' })) }, { by: 'server' }).applied).toHaveLength(3)
    expect(h4b.conversation.conversationState).toBeDefined() // stored with the conversation like the rest
  })

  it('server sections do not count against maxChars, so the model filling the state never blocks them', async () => {
    const { service } = await setup(() => reply('ok'), { maxChars: 30 })
    expect(service.update({ ops: [{ op: 'set', section: 'goal', text: 'x'.repeat(30) }] }).applied).toHaveLength(1)
    expect(service.update({ ops: [{ op: 'set', section: 'searchFocus', text: 'y'.repeat(80) }] }, { by: 'server' }).applied).toHaveLength(1)
    expect(service.getState().size).toBe(30)
    expect(service.update({ ops: [{ op: 'add', section: 'pending', text: 'more' }] }).rejected[0]!.reason).toBe('over-budget')
  })

  it('leaves server sections out of the model schema and lists them as read only in the prompt', () => {
    const schema = stateUpdateSchema(sections) as { properties: { ops: { items: { properties: { section: { enum: string[] } } } } } }
    expect(schema.properties.ops.items.properties.section.enum).not.toContain('searchFocus')
    expect(schema.properties.ops.items.properties.section.enum).toContain('facts')
    const prompt = conversationStatePrompt(sections)
    expect(prompt).toContain('Set by the server (read only, never write them):\n- searchFocus')
    expect(prompt).not.toMatch(/- searchFocus: .*value: set, remove/)
  })

  it('end to end over AG-UI: the server emits conversationStatePatch and reads it back typed', async () => {
    const turns: Array<(input: Awaited<ReturnType<typeof toAguiInput>>) => unknown[]> = [
      (input) => {
        const state = readConversationState(input.context, { sections })!
        return [
          { type: 'RUN_STARTED' },
          conversationStatePatch({ base: state.revision, ops: [{ op: 'set', section: 'searchFocus', text: 'Terraform' }, { op: 'add', section: 'seen', id: 'pricing', text: 'Preços', attrs: { depth: 2 } }] }),
          { type: 'TEXT_MESSAGE_CHUNK', messageId: 'm1', delta: 'ok' },
          { type: 'RUN_FINISHED' },
        ]
      },
      () => [{ type: 'RUN_STARTED' }, { type: 'TEXT_MESSAGE_CHUNK', messageId: 'm2', delta: 'ok' }, { type: 'RUN_FINISHED' }],
    ]
    const inputs: Array<Awaited<ReturnType<typeof toAguiInput>>> = []
    const agent = {
      run(input: Awaited<ReturnType<typeof toAguiInput>>) {
        inputs.push(input)
        const events = turns[inputs.length - 1]!(input)
        return {
          subscribe(observer: { next: (e: any) => void; complete: () => void }) {
            queueMicrotask(() => {
              for (const event of events) observer.next(event)
              observer.complete()
            })
            return { unsubscribe() {} }
          },
        }
      },
    }
    const h4b = await createH4B({ memory: false, plugins: [conversationState({ sections, updates: 'manual' })] }).start()
    h4b.provide('transport', createAguiTransport({ agent }))
    await h4b.send('preços')
    await waitForIdle(h4b)
    await h4b.send('e?')
    await waitForIdle(h4b)

    const typed = readConversationState(inputs[1]!.context, { sections })!
    expect(typed.sections.searchFocus?.text).toBe('Terraform')
    expect(typed.sections.seen.map((i) => i.id)).toEqual(['pricing'])
    expect(typed.sections.seen[0]!.attrs).toEqual({ depth: 2 })
    expect(typed.sections.flow).toBeNull()
    expect(typed.sections.facts).toEqual([])
    // The transport maps the event to the effect the plugin listens to.
    expect(createEventMapper()(conversationStatePatch({ ops: [] }) as any)).toEqual([{ type: 'ui.effect', name: STATE_SERVER_EFFECT, value: { ops: [] } }])
  })

  it('a typed read drops values of the wrong kind or outside the vocabulary', () => {
    const view = readConversationState(
      { revision: 3, sections: { flow: { id: 'flow', text: 'hacked', origin: 'server', confidence: 'high' }, seen: { id: 'x', text: 'not a list', origin: 'server', confidence: 'high' }, extra: [] } },
      { sections },
    )!
    expect(view.sections.flow).toBeNull()
    expect(view.sections.seen).toEqual([])
    expect('extra' in view.sections).toBe(false)
    expect(Object.keys(view.sections)).toEqual(expect.arrayContaining(Object.keys(sections)))
  })
})
