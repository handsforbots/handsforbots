import { describe, expect, it, vi } from 'vitest'
import { createH4B, textOf, type SessionSnapshot, type Storage } from '@handsforbots/core'
import { captions } from '@handsforbots/captions'
import { inlineActionsPlugin } from '../src/index.js'

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('@handsforbots/inline-actions', () => {
  it('executes inline actions through ActionRegistry without writing toolCalls to history', async () => {
    const calls: Array<{ name: string; args: unknown; origin: string }> = []
    const invoked: unknown[] = []
    const h4b = createH4B({
      memory: false,
      actions: [
        {
          name: 'open_gallery',
          description: 'Open gallery',
          parameters: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
          handler: (args, call) => {
            calls.push({ name: 'open_gallery', args, origin: call.origin })
            return { opened: args.id }
          },
        },
      ],
      plugins: [inlineActionsPlugin()],
    })
    h4b.on('inline-action.invoked', (e) => invoked.push(e))
    await h4b.start()

    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Olha aqui como ficou.' },
      {
        type: 'message.inline_actions',
        messageId: 'm1',
        actions: [{ at: 5, name: 'open_gallery', args: { id: 'autotrac' } }],
      },
      { type: 'message.end', messageId: 'm1' },
    ])
    await flush()

    expect(calls).toEqual([{ name: 'open_gallery', args: { id: 'autotrac' }, origin: 'assistant' }])
    expect(invoked).toHaveLength(1)
    expect(invoked[0]).toMatchObject({
      messageId: 'm1',
      name: 'open_gallery',
      args: { id: 'autotrac' },
      at: 5,
      result: { opened: 'autotrac' },
    })
    // No synthetic toolCalls or tool messages in history
    expect(h4b.messages.every((m) => m.role !== 'tool')).toBe(true)
    const msg = h4b.conversation.find('m1')
    expect(msg?.role === 'assistant' && msg.toolCalls).toBeUndefined()
  })

  it('enforces security: allowlist, exposeTo, action.before, JSON Schema validation, destructive, confirm:always, and maxPerMessage', async () => {
    const ran: string[] = []
    const rejected: Array<{ name?: string; reason: string }> = []
    const h4b = createH4B({
      memory: false,
      onError: () => {},
      actions: [
        {
          name: 'wink',
          description: 'Wink',
          handler: () => ran.push('wink'),
        },
        {
          name: 'user_only',
          description: 'User only',
          exposeTo: ['user'],
          handler: () => ran.push('user_only'),
        },
        {
          name: 'delete_all',
          description: 'Destructive',
          destructive: true,
          handler: () => ran.push('delete_all'),
        },
        {
          name: 'must_confirm',
          description: 'Always confirm',
          confirm: 'always',
          handler: () => ran.push('must_confirm'),
        },
        {
          name: 'typed',
          description: 'Typed args',
          parameters: {
            type: 'object',
            properties: { count: { type: 'number' } },
            required: ['count'],
          },
          handler: () => ran.push('typed'),
        },
        {
          name: 'vetoed',
          description: 'Vetoed by action.before',
          handler: () => ran.push('vetoed'),
        },
        {
          name: 'not_in_allowlist',
          description: 'Blocked by allow',
          handler: () => ran.push('not_in_allowlist'),
        },
      ],
      plugins: [
        inlineActionsPlugin({
          allow: ['wink', 'user_only', 'delete_all', 'must_confirm', 'typed', 'vetoed', 'missing'],
          maxPerMessage: 7,
        }),
      ],
    })
    h4b.intercept('action.before', (inv) => (inv.name === 'vetoed' ? null : undefined))
    h4b.on('inline-action.rejected', (e) => rejected.push({ name: e.name, reason: e.reason }))
    await h4b.start()

    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Test' },
      {
        type: 'message.inline_actions',
        messageId: 'm1',
        actions: [
          { at: 0, name: 'wink', args: {} },
          { at: 0, name: 'user_only', args: {} },
          { at: 0, name: 'delete_all', args: {} },
          { at: 0, name: 'must_confirm', args: {} },
          { at: 0, name: 'typed', args: { count: 'not-a-number' } },
          { at: 0, name: 'vetoed', args: {} },
          { at: 0, name: 'not_in_allowlist', args: {} },
          { at: 0, name: 'wink', args: {} }, // 8th exceeds maxPerMessage: 7
        ],
      },
      { type: 'message.end', messageId: 'm1' },
    ])
    await flush()

    expect(ran).toEqual(['wink'])
    expect(rejected).toEqual([
      { name: 'user_only', reason: 'forbidden' },
      { name: 'delete_all', reason: 'destructive' },
      { name: 'must_confirm', reason: 'destructive' },
      { name: 'not_in_allowlist', reason: 'unknown' },
      { name: 'wink', reason: 'limit' },
      { name: 'typed', reason: 'invalid_args' },
      { name: 'vetoed', reason: 'declined' },
    ])
  })

  it('extracts markers on the client for legacy text-only backends without leaking to text or history', async () => {
    const ran: Array<{ name: string; args: unknown }> = []
    const h4b = createH4B({
      memory: false,
      onError: () => {},
      actions: [
        { name: 'wink', description: 'Wink', handler: (args) => ran.push({ name: 'wink', args }) },
        { name: 'open_gallery', description: 'Gallery', handler: (args) => ran.push({ name: 'open_gallery', args }) },
      ],
      plugins: [inlineActionsPlugin({ extract: true })],
    })
    await h4b.start()

    // Stream split across awkward chunk boundaries, including an unknown marker
    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Olha [@' },
      { type: 'message.delta', messageId: 'm1', delta: 'wink] aqui [@open_gal' },
      { type: 'message.delta', messageId: 'm1', delta: 'lery {"id":"p1"}] [@ghost]!' },
      { type: 'message.end', messageId: 'm1' },
    ])
    await flush()

    const msg = h4b.conversation.find('m1')
    expect(msg && textOf(msg)).toBe('Olha aqui!')
    expect(ran).toEqual([
      { name: 'wink', args: {} },
      { name: 'open_gallery', args: { id: 'p1' } },
    ])
  })

  it('supports legacy v1 delimiters and JSON payloads in client extract mode', async () => {
    const ran: Array<{ name: string; args: unknown }> = []
    const h4b = createH4B({
      memory: false,
      actions: [
        { name: 'myPlugin.alert', description: 'Alert', handler: (args) => ran.push({ name: 'myPlugin.alert', args }) },
      ],
      plugins: [
        inlineActionsPlugin({
          extract: { delimiters: ['[•', '•]'], legacyV1: true },
        }),
      ],
    })
    await h4b.start()

    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Aviso [•{"action":"myPlugin.alert","params":"Oi"}•] pronto.' },
      { type: 'message.end', messageId: 'm1' },
    ])
    await flush()

    const msg = h4b.conversation.find('m1')
    expect(msg && textOf(msg)).toBe('Aviso pronto.')
    expect(ran).toEqual([{ name: 'myPlugin.alert', args: 'Oi' }])
  })

  it('syncs actions to voice.word offsets (start, mid-speech, end) and cancels pending on barge-in', async () => {
    const fired: string[] = []
    const cancelled: Array<{ name: string; reason: string }> = []
    const h4b = createH4B({
      memory: false,
      actions: [
        { name: 'intro', description: 'Intro', handler: () => fired.push('intro') },
        { name: 'gallery', description: 'Gallery', handler: () => fired.push('gallery') },
        { name: 'outro', description: 'Outro', handler: () => fired.push('outro') },
      ],
      plugins: [inlineActionsPlugin({ sync: 'speech' })],
    })
    // Register a minimal structural voice service
    h4b.provide('voice' as any, { willSpeakReplies: () => true } as any, 'voice')
    h4b.on('inline-action.cancelled', (e) => cancelled.push({ name: e.name, reason: e.reason }))
    await h4b.start()

    // Message: "Olha aqui agora" -> "Olha"[0,4), "aqui"[5,9), "agora"[10,15)
    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Olha aqui agora' },
      {
        type: 'message.inline_actions',
        messageId: 'm1',
        actions: [
          { at: 0, name: 'intro', args: {} },
          { at: 4, name: 'gallery', args: {} },
          { at: 15, name: 'outro', args: {} },
        ],
      },
      { type: 'message.end', messageId: 'm1' },
    ])
    await flush()

    // Nothing fired yet before voice starts speaking
    expect(fired).toEqual([])
    expect(h4b.get('inlineActions')?.pending('m1')).toHaveLength(3)

    // First word "Olha" [0, 4) becomes active -> only `at === 0` ('intro') fires
    h4b.emit('voice.word' as any, {
      messageId: 'm1',
      from: 0,
      to: 15,
      phase: 'word',
      index: 0,
      word: { text: 'Olha', from: 0, to: 4 },
    } as any)
    await flush()
    expect(fired).toEqual(['intro'])

    // Second word "aqui" [5, 9) becomes active -> `at === 4` (< 9) fires ('gallery')
    h4b.emit('voice.word' as any, {
      messageId: 'm1',
      from: 0,
      to: 15,
      phase: 'word',
      index: 1,
      word: { text: 'aqui', from: 5, to: 9 },
    } as any)
    await flush()
    expect(fired).toEqual(['intro', 'gallery'])

    // Barge-in interrupts speech before "agora" finishes -> 'outro' is cancelled
    h4b.emit('voice.word' as any, {
      messageId: 'm1',
      from: 0,
      to: 15,
      phase: 'end',
      reason: 'interrupted',
    } as any)
    await flush()

    expect(fired).toEqual(['intro', 'gallery'])
    expect(cancelled).toEqual([{ name: 'outro', reason: 'interrupted' }])
    expect(h4b.get('inlineActions')?.pending('m1')).toEqual([])
  })

  it('fires end-of-message actions (at >= text.length) when voice finishes normally', async () => {
    const fired: string[] = []
    const h4b = createH4B({
      memory: false,
      actions: [{ name: 'outro', description: 'Outro', handler: () => fired.push('outro') }],
      plugins: [inlineActionsPlugin({ sync: 'speech' })],
    })
    h4b.provide('voice' as any, { willSpeakReplies: () => true } as any, 'voice')
    await h4b.start()

    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Fim.' },
      { type: 'message.inline_actions', messageId: 'm1', actions: [{ at: 4, name: 'outro', args: {} }] },
      { type: 'message.end', messageId: 'm1' },
    ])
    await flush()
    expect(fired).toEqual([])

    h4b.emit('voice.word' as any, {
      messageId: 'm1',
      from: 0,
      to: 4,
      phase: 'end',
      reason: 'done',
    } as any)
    await flush()
    expect(fired).toEqual(['outro'])
  })

  it('syncs actions with captions reading cadence in silent mode (driver: text) and cancels on interrupt', async () => {
    let now = 0
    const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = []
    const schedule = (fn: () => void, ms: number) => {
      const t = { at: now + ms, fn, cancelled: false }
      timers.push(t)
      return t
    }
    const cancelSchedule = (handle: unknown) => {
      ;(handle as { cancelled: boolean }).cancelled = true
    }
    const advanceToNext = () => {
      const pending = timers.filter((t) => !t.cancelled).sort((a, b) => a.at - b.at)
      const next = pending[0]
      if (!next) return false
      next.cancelled = true
      now = next.at
      next.fn()
      return true
    }

    const fired: string[] = []
    const cancelled: string[] = []
    const h4b = createH4B({
      memory: false,
      actions: [
        { name: 'first', description: 'First', handler: () => fired.push('first') },
        { name: 'mid', description: 'Mid', handler: () => fired.push('mid') },
        { name: 'last', description: 'Last', handler: () => fired.push('last') },
      ],
      plugins: [
        captions({
          follow: 'text',
          reducedMotion: 'words',
          pace: { wordsPerMinute: 300, minWordMs: 100 },
          clock: () => now / 1000,
          schedule,
          cancelSchedule,
        }),
        inlineActionsPlugin({ sync: 'speech' }),
      ],
    })
    h4b.on('inline-action.cancelled', (e) => cancelled.push(e.name))
    await h4b.start()

    // "Um dois tres" -> "Um"[0,2), "dois"[3,7), "tres"[8,12)
    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Um dois tres' },
      {
        type: 'message.inline_actions',
        messageId: 'm1',
        actions: [
          { at: 0, name: 'first', args: {} },
          { at: 3, name: 'mid', args: {} },
          { at: 12, name: 'last', args: {} },
        ],
      },
      { type: 'message.end', messageId: 'm1' },
    ])
    await flush()

    // "Um" becomes active immediately in cadence -> 'first' fires, 'mid' and 'last' wait
    expect(fired).toEqual(['first'])

    // Advance to "dois" [3, 7) -> 'mid' (at: 3 < 7) fires
    advanceToNext()
    await flush()
    expect(fired).toEqual(['first', 'mid'])

    // Interrupt before "tres" finishes -> 'last' is cancelled
    h4b.emit('turn.interrupted', { messageId: 'm1', by: 'user' })
    await flush()
    expect(fired).toEqual(['first', 'mid'])
    expect(cancelled).toEqual(['last'])
  })

  it('supports per-action sync override (arrival vs speech)', async () => {
    const fired: string[] = []
    const h4b = createH4B({
      memory: false,
      actions: [
        { name: 'immediate', description: 'Immediate', handler: () => fired.push('immediate') },
        { name: 'synced', description: 'Synced', handler: () => fired.push('synced') },
      ],
      plugins: [
        inlineActionsPlugin({
          sync: (a) => (a.name === 'immediate' ? 'arrival' : 'speech'),
        }),
      ],
    })
    h4b.provide('voice' as any, { willSpeakReplies: () => true } as any, 'voice')
    await h4b.start()

    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Olá mundo' },
      {
        type: 'message.inline_actions',
        messageId: 'm1',
        actions: [
          { at: 4, name: 'immediate', args: {} },
          { at: 4, name: 'synced', args: {} },
        ],
      },
      { type: 'message.end', messageId: 'm1' },
    ])
    await flush()

    expect(fired).toEqual(['immediate'])
    expect(h4b.get('inlineActions')?.pending('m1').map((a) => a.name)).toEqual(['synced'])
  })

  it('never re-executes inline actions when history is restored from storage', async () => {
    const handler = vi.fn()
    const snapshot: SessionSnapshot = {
      threadId: 'thread-1',
      messages: [
        {
          id: 'u1',
          role: 'user',
          parts: [{ type: 'text', text: 'Oi' }],
          modality: 'text',
          source: 'ui',
          createdAt: 1,
        },
        {
          id: 'm1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Olha só [@wink] como ficou!' }],
          createdAt: 2,
        },
      ],
    }
    const storage: Storage = {
      load: () => snapshot,
      save: () => {},
      clear: () => {},
    }

    const h4b = createH4B({
      memory: false,
      actions: [{ name: 'wink', description: 'Wink', handler }],
      plugins: [inlineActionsPlugin({ extract: true })],
    })
    h4b.provide('storage', storage, 'test-storage')
    await h4b.start()
    await flush()

    expect(handler).not.toHaveBeenCalled()
    expect(h4b.messages).toHaveLength(2)
  })

  it('respects ActionDefinition.assistantChannels: runs inline-only actions without advertising them, and rejects tool-only actions', async () => {
    const calls: Array<{ name: string; channel?: string }> = []
    const rejected: Array<{ name?: string; reason: string }> = []
    const h4b = createH4B({
      memory: false,
      onError: () => {},
      actions: [
        {
          name: 'stage_show',
          description: 'Inline-only stage action',
          exposeTo: ['assistant'],
          assistantChannels: ['inline'],
          handler: (_args, call) => {
            calls.push({ name: 'stage_show', channel: call.channel })
            return 'ok'
          },
        },
        {
          name: 'roundtrip_tool',
          description: 'Tool-only action',
          exposeTo: ['assistant'],
          assistantChannels: ['tool'],
          handler: (_args, call) => {
            calls.push({ name: 'roundtrip_tool', channel: call.channel })
            return 'ok'
          },
        },
      ],
      plugins: [inlineActionsPlugin()],
    })
    h4b.on('inline-action.rejected', (e) => rejected.push({ name: e.name, reason: e.reason }))
    await h4b.start()

    // Inline-only action is omitted from describe('assistant') (transport tools)
    expect(h4b.actions.describe('assistant').map((a) => a.name)).toEqual(['roundtrip_tool'])

    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Veja isso.' },
      {
        type: 'message.inline_actions',
        messageId: 'm1',
        actions: [
          { at: 0, name: 'stage_show', args: {} },
          { at: 0, name: 'roundtrip_tool', args: {} },
        ],
      },
      { type: 'message.end', messageId: 'm1' },
    ])
    await flush()

    expect(calls).toEqual([{ name: 'stage_show', channel: 'inline' }])
    expect(rejected).toEqual([{ name: 'roundtrip_tool', reason: 'forbidden' }])
  })
})
