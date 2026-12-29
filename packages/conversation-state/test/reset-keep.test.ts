import { createH4B, type SessionSnapshot, type Stimulus, type Storage, type TurnRequest } from '@handsforbots/core'
import { reply, scriptedTransport, waitForIdle } from '@handsforbots/testkit'
import { describe, expect, it } from 'vitest'
import { conversationState, DEFAULT_SECTIONS, STATE_KEY, type ConversationStateOptions, type StateView } from '../src/index.js'
import { defineSections, STATE_SERVER_EFFECT, type StateUpdate } from '../src/server.js'

const sections = defineSections({
  ...DEFAULT_SECTIONS,
  profile: {
    kind: 'value',
    writer: 'server',
    reset: 'keep',
    description: 'Declared visitor profile.',
    values: ['dev', 'designer', 'hr'],
  },
  preferences: {
    kind: 'list',
    reset: 'keep',
    description: 'Visitor preferences kept across resets.',
    max: 5,
    maxChars: 120,
    evidence: 'message',
  },
  activeTopic: {
    kind: 'value',
    writer: 'server',
    description: 'Transient topic cleared on reset.',
    maxChars: 80,
  },
})

const server = (update: StateUpdate): Stimulus => ({ type: 'ui.effect', name: STATE_SERVER_EFFECT, value: update })

const sent = (request: TurnRequest | undefined): StateView | undefined => {
  const part = request?.context.find((s) => s.key === STATE_KEY)?.parts[0]
  return part?.type === 'data' ? (part.value as StateView) : undefined
}

function memoryStorage(initial?: SessionSnapshot): Storage & { saved: SessionSnapshot | undefined; clears: number } {
  const store = {
    saved: initial,
    clears: 0,
    load: async () => (store.saved ? structuredClone(store.saved) : null),
    save: async (snapshot: SessionSnapshot) => {
      store.saved = structuredClone(snapshot)
    },
    clear: async () => {
      store.clears++
      store.saved = undefined
    },
  }
  return store
}

async function setup(script: (request: TurnRequest, round: number) => Stimulus[], options: ConversationStateOptions & { storage?: Storage } = {}) {
  const { storage, ...stateOptions } = options
  const transport = scriptedTransport(script)
  const h4b = await createH4B({ memory: false, plugins: [conversationState({ sections, ...stateOptions })] }).start()
  h4b.provide('transport', transport)
  if (storage) h4b.provide('storage', storage)
  const say = async (text: string) => {
    await h4b.send(text)
    await waitForIdle(h4b)
  }
  return { h4b, transport, say, service: h4b.get('conversationState')! }
}

describe('section reset policy (reset: keep)', () => {
  it('carries keep sections across h4b.reset(), strips old evidence/turnId, and clears default sections', async () => {
    const { h4b, transport, say, service } = await setup((_r, round) =>
      round === 0
        ? [
            server({
              ops: [
                { op: 'set', section: 'profile', text: 'dev', attrs: { seniority: 'senior' } },
                { op: 'set', section: 'activeTopic', text: 'architecture' },
              ],
            }),
            ...reply('Oi dev!'),
          ]
        : reply('ok'),
    )
    const events: Array<{ reason: string; revision: number }> = []
    h4b.on('conversation.state', (e) => events.push({ reason: e.reason, revision: e.revision }))

    await say('sou dev')
    const userMsgId = h4b.messages.find((m) => m.role === 'user')!.id
    // Model section with reset: 'keep' backed by evidence from the old thread
    service.update(
      {
        ops: [
          {
            op: 'add',
            section: 'preferences',
            id: 'concise',
            text: 'Prefers concise answers',
            evidence: [{ messageId: userMsgId }],
          },
          { op: 'set', section: 'topic', text: 'H4B v2' },
        ],
      },
      { by: 'backend', turnId: 'turn-1' },
    )
    expect(service.getState().items.preferences?.[0]?.evidence).toHaveLength(1)

    await h4b.reset()

    // Reset emitted with carried revision 1
    expect(events.at(-1)).toEqual({ reason: 'reset', revision: 1 })
    // Default sections cleared
    expect(service.getState().items.activeTopic).toBeUndefined()
    expect(service.getState().items.topic).toBeUndefined()
    // Keep sections carried over without stale evidence/turnId
    expect(service.getState().items.profile).toEqual([
      expect.objectContaining({
        text: 'dev',
        attrs: { seniority: 'senior' },
        origin: 'server',
        confidence: 'high',
        rev: 1,
        since: 1,
      }),
    ])
    expect(service.getState().items.profile?.[0]?.turnId).toBeUndefined()
    expect(service.getState().items.preferences).toEqual([
      expect.objectContaining({
        id: 'concise',
        text: 'Prefers concise answers',
        origin: 'user',
        confidence: 'high',
        rev: 1,
        since: 1,
      }),
    ])
    expect(service.getState().items.preferences?.[0]?.evidence).toBeUndefined()
    expect(service.getState().items.preferences?.[0]?.turnId).toBeUndefined()

    // Next TurnRequest already carries the kept sections
    await say('nova conversa')
    const view = sent(transport.requests.at(-1))!
    expect(view.sections.profile).toMatchObject({ text: 'dev', attrs: { seniority: 'senior' }, origin: 'server' })
    expect(view.sections.preferences).toEqual([expect.objectContaining({ id: 'concise', text: 'Prefers concise answers' })])
    expect(view.sections.activeTopic).toBeNull()
  })

  it('persists kept sections to storage on reset and survives a page reload and multiple resets', async () => {
    const storage = memoryStorage()
    const { h4b, service } = await setup(() => reply('ok'), { storage })

    service.update({ ops: [{ op: 'set', section: 'profile', text: 'designer' }] }, { by: 'server' })
    await h4b.persist()

    await h4b.reset()
    expect(storage.clears).toBe(1)
    expect(storage.saved).toBeDefined()
    expect(service.getState().items.profile?.[0]?.text).toBe('designer')

    // Second consecutive reset still carries it
    await h4b.reset()
    expect(service.getState().items.profile?.[0]?.text).toBe('designer')

    // Reload into a fresh H4B instance from the same storage
    const reloaded = createH4B({ memory: false, plugins: [conversationState({ sections })] })
    reloaded.provide('storage', storage)
    await reloaded.start()
    expect(reloaded.get('conversationState')!.getState().items.profile?.[0]?.text).toBe('designer')
  })

  it('clears the kept slot when the kept item is removed before reset', async () => {
    const storage = memoryStorage()
    const { h4b, service } = await setup(() => reply('ok'), { storage })

    service.update({ ops: [{ op: 'set', section: 'profile', text: 'hr' }] }, { by: 'server' })
    service.update({ ops: [{ op: 'remove', section: 'profile', reason: 'user cleared profile' }] }, { by: 'server' })
    await h4b.reset()

    expect(service.getState().revision).toBe(0)
    expect(service.getState().items.profile).toBeUndefined()
    expect(h4b.conversation.pluginStates['conversation-state.kept']).toBeUndefined()
  })

  it('keeps reset: keep sections in memory when persist is false without writing plugin slots', async () => {
    const { h4b, service } = await setup(() => reply('ok'), { persist: false })

    service.update({ ops: [{ op: 'set', section: 'profile', text: 'dev' }] }, { by: 'server' })
    service.update({ ops: [{ op: 'set', section: 'activeTopic', text: 'temp' }] }, { by: 'server' })
    expect(h4b.conversation.pluginStates['conversation-state.kept']).toBeUndefined()

    await h4b.reset()
    expect(service.getState().items.profile?.[0]?.text).toBe('dev')
    expect(service.getState().items.activeTopic).toBeUndefined()
    expect(h4b.conversation.pluginStates['conversation-state.kept']).toBeUndefined()
  })

  it('does not overwrite a restored conversation from another thread with kept items', async () => {
    const { h4b, service } = await setup(() => reply('ok'))
    service.update({ ops: [{ op: 'set', section: 'profile', text: 'dev' }] }, { by: 'server' })

    const otherSnapshot: SessionSnapshot = {
      threadId: 'other-thread',
      messages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }], modality: 'text', source: 'ui', createdAt: 1 },
      ],
    }
    h4b.conversation.restore(otherSnapshot)
    expect(service.getState().items.profile).toBeUndefined()
    expect(service.getState().revision).toBe(0)
  })
})
