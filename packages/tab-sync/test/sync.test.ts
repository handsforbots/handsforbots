import { createH4B, textOf, type Transport } from '@handsforbots/core'
import { describe, expect, it } from 'vitest'
import { tabSync, type ChannelLike } from '../src/index.js'

/** In-memory BroadcastChannel: delivers to every other channel with the same name. */
function bus() {
  const channels = new Set<{ name: string; listeners: Set<(e: { data: any }) => void> }>()
  return (name: string): ChannelLike => {
    const self = { name, listeners: new Set<(e: { data: any }) => void>() }
    channels.add(self)
    return {
      postMessage: (data) => {
        for (const other of channels) {
          if (other !== self && other.name === name) other.listeners.forEach((l) => l({ data: structuredClone(data) }))
        }
      },
      addEventListener: (_t, l) => void self.listeners.add(l),
      removeEventListener: (_t, l) => void self.listeners.delete(l),
      close: () => void channels.delete(self),
    }
  }
}

const echo: Transport = {
  name: 'echo',
  async *run(request) {
    yield { type: 'message.delta', messageId: `m-${request.turnId}`, delta: `eco ${textOf(request.messages.at(-1)!)}` }
  },
}

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

/** Polls until `check` passes (or rethrows its last failure after the deadline). */
async function eventually(check: () => void, timeout = 3000) {
  const deadline = Date.now() + timeout
  for (;;) {
    try {
      return check()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await wait(10)
    }
  }
}

describe('tab-sync', () => {
  it('mirrors the conversation to other tabs', async () => {
    const createChannel = bus()
    const tabA = await createH4B({ plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()
    const tabB = await createH4B({ plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()
    tabA.provide('transport', echo)
    await tabA.ask('oi')
    await eventually(() => expect(tabB.messages.map((m) => textOf(m as any))).toEqual(['oi', 'eco oi']))
    expect(tabB.conversation.threadId).toBe(tabA.conversation.threadId)
  })

  it('merges histories of the same thread, deferring while a turn runs', async () => {
    const createChannel = bus()
    const tabA = await createH4B({ threadId: 't1', plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()
    const tabB = await createH4B({ threadId: 't1', plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()
    let release!: () => void
    tabB.provide('transport', {
      name: 'slow',
      async *run() {
        await new Promise<void>((r) => (release = r))
        yield { type: 'message.delta', messageId: 'b', delta: 'resposta B' }
      },
    })
    tabA.provide('transport', echo)
    const turnB = tabB.ask('pergunta B')
    await wait(5)
    await tabA.ask('pergunta A')
    await wait()
    // B is busy: it keeps its own state for now.
    expect(tabB.messages.map((m) => textOf(m as any))).toEqual(['pergunta B'])
    release()
    await turnB
    const expected = ['pergunta B', 'pergunta A', 'eco pergunta A', 'resposta B']
    await eventually(() => {
      expect(tabA.messages.map((m) => textOf(m as any))).toEqual(expected)
      expect(tabB.messages.map((m) => textOf(m as any))).toEqual(expected)
    })
  })

  it('adopts another thread (e.g. reset in another tab)', async () => {
    const createChannel = bus()
    const tabA = await createH4B({ threadId: 'old', plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()
    const tabB = await createH4B({ threadId: 'old', plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()
    tabA.provide('transport', echo)
    await tabA.ask('oi')
    await wait()
    await tabA.reset('new')
    await tabA.ask('de novo')
    await eventually(() => {
      expect(tabB.conversation.threadId).toBe('new')
      expect(tabB.messages.map((m) => textOf(m as any))).toEqual(['de novo', 'eco de novo'])
    })
  })

  it('only syncs tabs on the same channel', async () => {
    const createChannel = bus()
    const a = await createH4B({ plugins: [tabSync({ createChannel, channel: 'shop', throttleMs: 0 })] }).start()
    const b = await createH4B({ plugins: [tabSync({ createChannel, channel: 'admin', throttleMs: 0 })] }).start()
    a.provide('transport', echo)
    await a.ask('oi')
    await wait()
    expect(b.messages).toEqual([])
  })

  it("'off' isolates tabs", async () => {
    const createChannel = bus()
    const a = await createH4B({ plugins: [tabSync({ createChannel, mode: 'off', throttleMs: 0 })] }).start()
    const b = await createH4B({ plugins: [tabSync({ createChannel, mode: 'off', throttleMs: 0 })] }).start()
    a.provide('transport', echo)
    await a.ask('oi')
    await wait()
    expect(b.messages).toEqual([])
  })

  it("'notify' shares unmatched turns (unmatched: 'drop')", async () => {
    const createChannel = bus()
    const a = await createH4B({ unmatched: 'drop', plugins: [tabSync({ createChannel, mode: 'notify' })] }).start()
    const b = await createH4B({ plugins: [tabSync({ createChannel, mode: 'notify' })] }).start()
    const seen: any[] = []
    b.on('tabs.activity', (activity) => seen.push(activity))
    await a.ask('nada casa')
    await eventually(() => expect(seen).toHaveLength(1))
    expect(seen[0]).toMatchObject({ kind: 'turn', phase: 'unmatched' })
  })

  it("'notify' keeps conversations apart but tells the others what happened", async () => {
    const createChannel = bus()
    const a = await createH4B({ plugins: [tabSync({ createChannel, mode: 'notify' })] }).start()
    const b = await createH4B({ plugins: [tabSync({ createChannel, mode: 'notify', context: { limit: 2 } })] }).start()
    a.actions.register({ name: 'filter_orders', description: 'Filters orders', exposeTo: ['user'], handler: () => 'ok' })
    a.provide('transport', echo)
    const seen: any[] = []
    b.on('tabs.activity', (activity) => seen.push(activity))
    await a.ask('oi')
    await a.runAction('filter_orders', { status: 'late' })
    await a.runAction('missing')
    await eventually(() => expect(seen).toHaveLength(3))
    expect(seen.map(({ kind, name, ok, phase, route }) => ({ kind, name, ok, phase, route }))).toEqual([
      { kind: 'turn', name: undefined, ok: undefined, phase: 'done', route: 'transport' },
      { kind: 'action', name: 'filter_orders', ok: true, phase: undefined, route: undefined },
      { kind: 'action', name: 'missing', ok: false, phase: undefined, route: undefined },
    ])
    expect(seen[0].tab).toMatch(/^tab_/)
    expect(b.messages).toEqual([])
    // The assistant in B sees the last activities as context.
    const [context] = b.context
    expect(context).toMatchObject({ key: 'tab-sync.activity', source: 'tab-sync' })
    expect((context!.parts[0] as any).value.map((v: any) => v.name ?? v.kind)).toEqual(['filter_orders', 'missing'])
    await a.reset()
    await eventually(() => expect(seen.at(-1).kind).toBe('reset'))
  })

  it('syncs plugin slots across tabs, merges concurrent keys on same thread, and propagates clear/reset', async () => {
    const createChannel = bus()
    const tabA = await createH4B({ threadId: 't1', memory: false, plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()
    const tabB = await createH4B({ threadId: 't1', memory: false, plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()

    const bEvents: Array<{ value: unknown; reason: string }> = []
    tabB.slot('topic-state').subscribe((value, reason) => bEvents.push({ value, reason }))

    // Set in Tab A -> synced to Tab B with 'restored'.
    tabA.slot('topic-state').set({ active: 'billing' })
    await eventually(() => expect(tabB.slot('topic-state').get()).toEqual({ active: 'billing' }))
    expect(bEvents).toEqual([{ value: { active: 'billing' }, reason: 'restored' }])

    // Concurrent writes to different plugin slots on same thread merge without clobbering.
    tabA.slot('plugin-a').set({ from: 'A' })
    tabB.slot('plugin-b').set({ from: 'B' })
    await eventually(() => {
      expect(tabA.slot('plugin-a').get()).toEqual({ from: 'A' })
      expect(tabA.slot('plugin-b').get()).toEqual({ from: 'B' })
      expect(tabB.slot('plugin-a').get()).toEqual({ from: 'A' })
      expect(tabB.slot('plugin-b').get()).toEqual({ from: 'B' })
    })

    // Clear in Tab A -> cleared in Tab B.
    tabA.slot('topic-state').clear()
    await eventually(() => expect(tabB.slot('topic-state').get()).toBeUndefined())

    // Reset in Tab A -> clears remaining slots in Tab B.
    await tabA.reset('t2')
    await eventually(() => {
      expect(tabB.conversation.threadId).toBe('t2')
      expect(tabB.slot('plugin-a').get()).toBeUndefined()
      expect(tabB.slot('plugin-b').get()).toBeUndefined()
    })
  })
  it("carries a slot kept on reset (reset: 'keep') to the other tabs with the new thread", async () => {
    const createChannel = bus()
    const tabA = await createH4B({ threadId: 't1', memory: false, plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()
    const tabB = await createH4B({ threadId: 't1', memory: false, plugins: [tabSync({ createChannel, throttleMs: 0 })] }).start()
    tabA.slot('lens', { reset: 'keep' }).set('expert')
    tabA.slot('focus').set('pricing')
    await eventually(() => expect(tabB.slot('focus').get()).toBe('pricing'))

    await tabA.reset('t2')
    await eventually(() => {
      expect(tabB.conversation.threadId).toBe('t2')
      expect(tabB.slot('lens').get()).toBe('expert')
      expect(tabB.slot('focus').get()).toBeUndefined()
    })
  })
})
