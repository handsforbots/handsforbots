import { describe, expect, it, vi } from 'vitest'
import {
  Conversation,
  createH4B,
  definePlugin,
  isJsonValue,
  isPluginSlotKey,
  MAX_PLUGIN_SLOTS,
  parseSessionSnapshot,
  type PluginSlot,
  type PluginSlotReason,
  type SessionSnapshot,
  type Storage,
  type Transport,
} from '../src/index.js'

function memoryStorage(initial: SessionSnapshot | null = null) {
  let saved: SessionSnapshot | null = initial ? structuredClone(initial) : null
  const saves: SessionSnapshot[] = []
  let cleared = 0
  const storage: Storage = {
    load: () => (saved ? structuredClone(saved) : null),
    save: (snapshot) => {
      saved = structuredClone(snapshot)
      saves.push(saved)
    },
    clear: () => {
      saved = null
      cleared++
    },
  }
  return {
    storage,
    saves,
    get saved() {
      return saved
    },
    get cleared() {
      return cleared
    },
  }
}

const echoTransport: Transport = {
  name: 'echo',
  async *run(request) {
    yield { type: 'message.delta', messageId: `m-${request.turnId}`, delta: 'ok' }
    yield { type: 'ui.effect', name: 'topic.set', value: { topic: 'billing' } }
    yield { type: 'message.end', messageId: `m-${request.turnId}` }
  },
}

describe('plugin slots (ADR 0024)', () => {
  it('supports get, set, clear, reference stability, and set(undefined)', async () => {
    const h4b = await createH4B({ memory: false }).start()
    const slot = h4b.slot<{ topic: string }>('topic-state')

    expect(slot.key).toBe('topic-state')
    expect(slot.get()).toBeUndefined()

    const events: Array<{ value: unknown; reason: PluginSlotReason }> = []
    slot.subscribe((value, reason) => events.push({ value, reason }))

    const initial = { topic: 'pricing' }
    slot.set(initial)
    expect(slot.get()).toBe(initial)
    expect(events).toEqual([{ value: initial, reason: 'set' }])

    // Setting the same reference is a no-op.
    slot.set(initial)
    expect(events).toHaveLength(1)

    // Setting undefined clears the slot.
    slot.set(undefined)
    expect(slot.get()).toBeUndefined()
    expect(events).toEqual([
      { value: initial, reason: 'set' },
      { value: undefined, reason: 'clear' },
    ])

    // Clearing an already-empty slot is a no-op.
    slot.clear()
    expect(events).toHaveLength(2)
  })

  it('defaults ctx.slot() key to plugin name and cleans up subscriptions on dispose', async () => {
    let slot!: PluginSlot<{ seen: string[] }>
    const notifications: Array<{ value: unknown; reason: PluginSlotReason }> = []

    const topicPlugin = definePlugin({
      name: 'topic-state',
      apply(ctx) {
        slot = ctx.slot<{ seen: string[] }>()
        slot.subscribe((value, reason) => notifications.push({ value, reason }))
      },
    })

    const h4b = await createH4B({ memory: false }).start()
    const dispose = await h4b.use(topicPlugin())

    expect(slot.key).toBe('topic-state')
    slot.set({ seen: ['intro'] })
    expect(notifications).toEqual([{ value: { seen: ['intro'] }, reason: 'set' }])

    await dispose()
    h4b.slot('topic-state').set({ seen: ['intro', 'pricing'] })
    // Subscription was automatically cleaned up on plugin dispose.
    expect(notifications).toHaveLength(1)
  })

  it('includes plugins in snapshot(), restores them, and notifies only affected slots', () => {
    const changes: Array<{ key: string; value: unknown; reason: PluginSlotReason }> = []
    const conv = new Conversation(
      't1',
      () => {},
      () => {},
      () => {},
      (key, value, reason) => changes.push({ key, value, reason }),
    )

    expect(conv.snapshot().plugins).toBeUndefined()

    conv.setPluginState('topic-state', { active: 'a' })
    conv.setPluginState('search-subject', { query: 'q1' })
    const snap = conv.snapshot()
    expect(snap.plugins).toEqual({
      'topic-state': { active: 'a' },
      'search-subject': { query: 'q1' },
    })

    changes.length = 0
    // Restore with topic-state updated, search-subject removed, and new-plugin added.
    conv.restore({
      threadId: 't1',
      messages: [],
      plugins: {
        'topic-state': { active: 'b' },
        'new-plugin': { count: 2 },
      },
    })

    expect(conv.getPluginState('topic-state')).toEqual({ active: 'b' })
    expect(conv.getPluginState('search-subject')).toBeUndefined()
    expect(conv.getPluginState('new-plugin')).toEqual({ count: 2 })
    expect(changes).toEqual([
      { key: 'topic-state', value: { active: 'b' }, reason: 'restored' },
      { key: 'search-subject', value: undefined, reason: 'restored' },
      { key: 'new-plugin', value: { count: 2 }, reason: 'restored' },
    ])

    // Reset clears all slots and notifies each previously populated key.
    changes.length = 0
    conv.reset('t2')
    expect(conv.snapshot().plugins).toBeUndefined()
    expect(changes).toEqual([
      { key: 'topic-state', value: undefined, reason: 'reset' },
      { key: 'new-plugin', value: undefined, reason: 'reset' },
    ])
  })

  it('persists through h4b.persist() (including storage.before) outside turns and once at end of turn', async () => {
    const store = memoryStorage()
    const storageBefore = vi.fn((snap: SessionSnapshot) => snap)

    const topicPlugin = definePlugin({
      name: 'topic-state',
      apply(ctx) {
        const slot = ctx.slot<{ topic: string }>()
        ctx.on('stimulus', ({ stimulus }) => {
          if (stimulus.type === 'ui.effect' && stimulus.name === 'topic.set') {
            slot.set(stimulus.value as { topic: string })
          }
        })
      },
    })

    const h4b = await createH4B({
      memory: false,
      plugins: [topicPlugin()],
    }).start()
    h4b.provide('storage', store.storage)
    h4b.provide('transport', echoTransport)
    h4b.intercept('storage.before', storageBefore)

    // Write outside a turn -> persists automatically via h4b.persist() + storage.before.
    h4b.slot('topic-state').set({ topic: 'intro' })
    await vi.waitFor(() => expect(store.saves).toHaveLength(1))
    expect(storageBefore).toHaveBeenCalledTimes(1)
    expect(store.saved?.plugins).toEqual({ 'topic-state': { topic: 'intro' } })

    // Write during a turn (via stimulus listener) -> saved once at the end of the turn.
    const savesBeforeTurn = store.saves.length
    await h4b.ask('tell me about billing')
    await vi.waitFor(() => expect(store.saves).toHaveLength(savesBeforeTurn + 1))
    expect(store.saved?.plugins).toEqual({ 'topic-state': { topic: 'billing' } })

    // Clear outside a turn -> persists removal automatically.
    const savesBeforeClear = store.saves.length
    h4b.slot('topic-state').clear()
    await vi.waitFor(() => expect(store.saves).toHaveLength(savesBeforeClear + 1))
    expect(store.saved?.plugins).toBeUndefined()
  })

  it('notifies plugin subscribers on storage restore and h4b.reset()', async () => {
    const store = memoryStorage({
      threadId: 't-restored',
      messages: [],
      plugins: { 'topic-state': { active: 'pricing' } },
    })

    const events: Array<{ value: unknown; reason: PluginSlotReason }> = []
    const topicPlugin = definePlugin({
      name: 'topic-state',
      apply(ctx) {
        ctx.slot<{ active: string }>().subscribe((value, reason) => events.push({ value, reason }))
      },
    })

    const h4b = await createH4B({
      memory: false,
      plugins: [
        definePlugin({
          name: 'mem-storage',
          provides: ['storage'],
          apply(ctx) {
            ctx.provide('storage', store.storage)
          },
        })(),
        topicPlugin(),
      ],
    }).start()

    expect(h4b.slot('topic-state').get()).toEqual({ active: 'pricing' })
    expect(events).toEqual([{ value: { active: 'pricing' }, reason: 'restored' }])

    await h4b.reset()
    expect(h4b.slot('topic-state').get()).toBeUndefined()
    expect(store.cleared).toBe(1)
    expect(events).toEqual([
      { value: { active: 'pricing' }, reason: 'restored' },
      { value: undefined, reason: 'reset' },
    ])
  })

  it("reset: 'keep' carries a slot into the new conversation and saves it; the default clears", async () => {
    const store = memoryStorage()
    const events: Array<{ key: string; reason: PluginSlotReason }> = []
    const h4b = await createH4B({
      memory: false,
      plugins: [
        definePlugin({
          name: 'mem-storage',
          provides: ['storage'],
          apply(ctx) {
            ctx.provide('storage', store.storage)
          },
        })(),
        definePlugin({
          name: 'lens',
          apply(ctx) {
            ctx.slot<string>('lens', { reset: 'keep' }).set('expert')
            ctx.slot<string>('focus').set('pricing')
          },
        })(),
      ],
    }).start()
    h4b.on('plugin.state', ({ key, reason }) => events.push({ key, reason }))
    const before = h4b.conversation.threadId

    await h4b.reset()

    expect(h4b.conversation.threadId).not.toBe(before)
    expect(h4b.slot('lens').get()).toBe('expert')
    expect(h4b.slot('focus').get()).toBeUndefined()
    expect(events).toEqual([{ key: 'focus', reason: 'reset' }])
    expect(store.cleared).toBe(1)
    expect(store.saved).toMatchObject({ threadId: h4b.conversation.threadId, messages: [], plugins: { lens: 'expert' } })
  })

  it('the first reset policy given for a key wins; a different one is reported', async () => {
    const errors: string[] = []
    const h4b = await createH4B({ memory: false, onError: (error, source) => errors.push(`${source}: ${(error as Error).message}`) }).start()
    h4b.slot('lens', { reset: 'keep' }).set('a')
    h4b.slot('lens', { reset: 'clear' })
    h4b.slot('lens') // no policy given: just reads and writes
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("already uses reset: 'keep'")
    await h4b.reset()
    expect(h4b.slot('lens').get()).toBe('a')
  })

  it('on revoking persistence a kept slot leaves storage and stays in memory until reload (ADR 0010)', async () => {
    const store = memoryStorage()
    const storagePlugin = definePlugin({
      name: 'gated-storage',
      provides: ['storage'],
      consent: 'persistence',
      apply(ctx) {
        ctx.provide('storage', store.storage)
      },
    })
    const h4b = await createH4B({ memory: false, consent: { channel: false }, plugins: [storagePlugin()] }).start()
    await h4b.consent.set({ persistence: true })
    h4b.slot('lens', { reset: 'keep' }).set('expert')
    await vi.waitFor(() => expect(store.saved?.plugins).toEqual({ lens: 'expert' }))

    await h4b.consent.set({ persistence: false })
    await vi.waitFor(() => expect(store.saved).toBeNull())
    expect(h4b.slot('lens').get()).toBe('expert')
    await h4b.reset()
    expect(store.saved).toBeNull()
  })

  it('persists pre-existing plugin slots when storage is adopted after consent is granted', async () => {
    const store = memoryStorage()
    const storagePlugin = definePlugin({
      name: 'gated-storage',
      provides: ['storage'],
      consent: 'persistence',
      apply(ctx) {
        ctx.provide('storage', store.storage)
      },
    })

    const h4b = await createH4B({
      memory: false,
      consent: {
        channel: false,
      },
      plugins: [storagePlugin()],
    }).start()

    // Written before consent is granted and before any messages exist.
    h4b.slot('topic-state').set({ active: 'welcome' })
    expect(store.saved).toBeNull()

    await h4b.consent.set({ persistence: true })
    expect(store.saved?.plugins).toEqual({ 'topic-state': { active: 'welcome' } })
  })

  it('validates keys, JSON-serializability, depth, and slot count on write', async () => {
    const errors: Array<{ error: unknown; source: string }> = []
    const h4b = await createH4B({
      memory: false,
      onError: (error, source) => errors.push({ error, source }),
    }).start()

    // Invalid keys.
    for (const badKey of ['', '__proto__', 'constructor', 'prototype', 'BadKey', 'with space', '1starts-with-digit']) {
      expect(isPluginSlotKey(badKey)).toBe(false)
      h4b.slot(badKey).set({ ok: true })
    }
    expect(errors.every((e) => e.source === 'plugin.state')).toBe(true)
    expect(errors).toHaveLength(7)

    // Non-JSON values.
    errors.length = 0
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const deep = Array.from({ length: 35 }).reduce<unknown>((acc) => ({ child: acc }), 'leaf')
    const protoPolluting = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>

    const invalidValues: unknown[] = [
      () => {},
      Symbol('x'),
      BigInt(1),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      new Date(),
      new Map(),
      new Set(),
      circular,
      deep,
      protoPolluting,
      { constructor: { bad: true } },
    ]
    for (const badValue of invalidValues) {
      expect(isJsonValue(badValue)).toBe(false)
      h4b.slot('valid-key').set(badValue)
    }
    expect(errors).toHaveLength(invalidValues.length)
    expect(h4b.slot('valid-key').get()).toBeUndefined()

    // Slot count limit.
    errors.length = 0
    for (let i = 0; i < MAX_PLUGIN_SLOTS; i++) {
      h4b.slot(`slot-${i}`).set(i)
    }
    expect(errors).toHaveLength(0)
    h4b.slot('slot-overflow').set(999)
    expect(errors).toHaveLength(1)
    expect(errors[0]!.source).toBe('plugin.state')
    expect(h4b.slot('slot-overflow').get()).toBeUndefined()
  })

  it('defensively validates plugins in parseSessionSnapshot and reports rejected entries early', () => {
    // Missing plugins field -> valid snapshot.
    const withoutPlugins = parseSessionSnapshot({ threadId: 't1', messages: [], memory: { summary: 's' }, conversationState: { rev: 1 } })
    expect(withoutPlugins).toEqual({
      threadId: 't1',
      messages: [],
      memory: { summary: 's' },
      conversationState: { rev: 1 },
    })

    // Non-plain-object plugins -> whole snapshot rejected.
    expect(parseSessionSnapshot({ threadId: 't1', messages: [], plugins: null })).toBeUndefined()
    expect(parseSessionSnapshot({ threadId: 't1', messages: [], plugins: [] })).toBeUndefined()
    expect(parseSessionSnapshot({ threadId: 't1', messages: [], plugins: 'bad' })).toBeUndefined()
    expect(parseSessionSnapshot({ threadId: 't1', messages: [], plugins: new Date() })).toBeUndefined()

    // Plain object with mix of valid and invalid entries -> invalid entries dropped + callback fired.
    const rejected: string[] = []
    const parsed = parseSessionSnapshot(
      {
        threadId: 't1',
        messages: [],
        plugins: {
          'topic-state': { active: 'pricing' },
          BadKey: { x: 1 },
          'bad-value': { fn: () => {} },
          'bad-number': Number.NaN,
        },
      },
      { onRejectedPluginSlots: (keys) => rejected.push(...keys) },
    )
    expect(parsed?.plugins).toEqual({ 'topic-state': { active: 'pricing' } })
    expect(rejected).toEqual(['BadKey', 'bad-value', 'bad-number'])
  })

  it('emits plugin.state error early when restoreFromStorage drops invalid plugin entries', async () => {
    const errors: Array<{ error: unknown; source: string }> = []
    const rawSnapshot = {
      threadId: 't1',
      messages: [],
      plugins: {
        'topic-state': { active: 'ok' },
        InvalidKey: { x: 1 },
      },
    }
    const h4b = await createH4B({
      memory: false,
      onError: (error, source) => errors.push({ error, source }),
      plugins: [
        definePlugin({
          name: 'raw-storage',
          provides: ['storage'],
          apply(ctx) {
            ctx.provide('storage', {
              load: () => rawSnapshot as unknown as SessionSnapshot,
              save: () => {},
              clear: () => {},
            })
          },
        })(),
      ],
    }).start()

    expect(h4b.slot('topic-state').get()).toEqual({ active: 'ok' })
    expect(errors.some((e) => e.source === 'plugin.state')).toBe(true)
  })
})
