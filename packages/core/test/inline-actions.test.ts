import { describe, expect, it } from 'vitest'
import {
  composeInline,
  createH4B,
  inlineActions,
  isInlineAction,
  stripInlineActions,
  toInlineAction,
  type Stimulus,
} from '../src/index.js'

function feedByChar(
  stream: { push(delta: string): { text: string; actions: any[]; rejected: any[] }; end(): { text: string; actions: any[]; rejected: any[] } },
  input: string,
) {
  let text = ''
  const actions: any[] = []
  const rejected: any[] = []
  for (let i = 0; i < input.length; i++) {
    const chunk = stream.push(input[i]!)
    text += chunk.text
    actions.push(...chunk.actions)
    rejected.push(...chunk.rejected)
  }
  const end = stream.end()
  text += end.text
  actions.push(...end.actions)
  rejected.push(...end.rejected)
  return { text, actions, rejected }
}

describe('inlineActions / stripInlineActions', () => {
  it('extracts argumentless and JSON-argument actions with exact UTF-16 offsets', () => {
    const input = 'Olha só [[wink]] como ficou [[open_gallery {"id":"autotrac"}]] legal!'
    const result = stripInlineActions(input)
    expect(result.text).toBe('Olha só como ficou legal!')
    expect(result.actions).toEqual([
      { at: 7, name: 'wink', args: {} },
      { at: 18, name: 'open_gallery', args: { id: 'autotrac' } },
    ])
    expect(result.rejected).toEqual([])
  })

  it('produces identical output when streamed 1 character at a time', () => {
    const input = '[[start]] Olá 👋 [[character.express {"preset":"happy","score":0.9}]] mundo! [[end]]'
    const whole = stripInlineActions(input)
    const streamed = feedByChar(inlineActions(), input)
    expect(streamed).toEqual(whole)
    expect(whole.text).toBe('Olá 👋 mundo!')
    // 'Olá 👋' = 4 + 2 (surrogate pair) = 6 UTF-16 code units
    expect(whole.actions).toEqual([
      { at: 0, name: 'start', args: {} },
      { at: 6, name: 'character.express', args: { preset: 'happy', score: 0.9 } },
      { at: 13, name: 'end', args: {} },
    ])
  })

  it('does not collide with citations, media markers, Markdown links, or plain brackets', () => {
    const input = 'Veja [c1] e [m1] em [nosso site](https://example.com) [opcional] [[wink]] fim.'
    const result = stripInlineActions(input)
    expect(result.text).toBe('Veja [c1] e [m1] em [nosso site](https://example.com) [opcional] fim.')
    expect(result.actions).toEqual([{ at: 64, name: 'wink', args: {} }])
    expect(result.rejected).toEqual([])
  })

  it('handles closing delimiters inside JSON string values without truncating', () => {
    const input = 'Antes [[notify {"text":"valor [[interno]] e \\"]]\\" ok"}]] depois.'
    const whole = stripInlineActions(input)
    const streamed = feedByChar(inlineActions(), input)
    expect(streamed).toEqual(whole)
    expect(whole.text).toBe('Antes depois.')
    expect(whole.actions).toEqual([
      { at: 5, name: 'notify', args: { text: 'valor [[interno]] e "]]" ok' } },
    ])
  })

  it('drops leading spaces after a marker at start of text or after a newline', () => {
    const input = '[[intro]] Primeira linha\n[[beat]]   Segunda linha'
    const result = stripInlineActions(input)
    expect(result.text).toBe('Primeira linha\nSegunda linha')
    expect(result.actions).toEqual([
      { at: 0, name: 'intro', args: {} },
      { at: 15, name: 'beat', args: {} },
    ])
  })

  it('strips unknown, malformed, unsafe, and over-limit markers so nothing leaks to text', () => {
    const input = [
      'A [[allowed]]',
      'B [[hallucinated]]',
      'C [[allowed {broken json]]',
      'D [[allowed {"__proto__":{"polluted":true}}]]',
      'E [[allowed {"a":{"b":{"c":{"d":1}}}}]]',
      'F [[allowed]]',
      'G [[allowed]]',
    ].join(' ')

    const result = stripInlineActions(input, {
      known: ['allowed'],
      maxPerMessage: 2,
      maxDepth: 2,
    })

    expect(result.text).toBe('A B C D E F G')
    expect(result.actions).toHaveLength(2)
    expect(result.actions.map((a) => a.at)).toEqual([1, 11])
    expect(result.rejected.map((r) => ({ reason: r.reason, name: r.name }))).toEqual([
      { reason: 'unknown', name: 'hallucinated' },
      { reason: 'malformed', name: 'allowed' },
      { reason: 'unsafe', name: 'allowed' },
      { reason: 'unsafe', name: 'allowed' },
      { reason: 'limit', name: 'allowed' },
    ])
  })

  it('supports legacy v1 delimiters and JSON payload when legacyV1 is enabled', () => {
    const input = 'Olá [•{"action":"myPlugin.alert","params":"My alert message."}•] mundo!'
    const result = stripInlineActions(input, {
      delimiters: ['[•', '•]'],
      legacyV1: true,
    })
    expect(result.text).toBe('Olá mundo!')
    expect(result.actions).toEqual([
      { at: 3, name: 'myPlugin.alert', args: 'My alert message.' },
    ])
    expect(result.rejected).toEqual([])
  })

  it('rejects v1 JSON payload when legacyV1 is false (default)', () => {
    const input = 'Olá [[{"action":"myPlugin.alert","params":"hi"}]] mundo!'
    const result = stripInlineActions(input)
    expect(result.text).toBe('Olá mundo!')
    expect(result.actions).toEqual([])
    expect(result.rejected).toHaveLength(1)
    expect(result.rejected[0]?.reason).toBe('malformed')
  })

  it('flushes unclosed opening delimiter as plain text on end()', () => {
    const stream = inlineActions()
    const a = stream.push('Oi [[sem fechar')
    const b = stream.end()
    expect(a.text + b.text).toBe('Oi [[sem fechar')
    expect(a.actions).toEqual([])
    expect(b.actions).toEqual([])
  })

  it('validates wire payloads with isInlineAction and toInlineAction', () => {
    expect(isInlineAction({ at: 0, name: 'wink', args: {} })).toBe(true)
    expect(isInlineAction({ at: -1, name: 'wink', args: {} })).toBe(false)
    expect(isInlineAction({ at: 1.5, name: 'wink', args: {} })).toBe(false)
    expect(isInlineAction({ at: 0, name: 'bad name!', args: {} })).toBe(false)
    expect(toInlineAction({ at: 3, name: 'wink', args: undefined })).toEqual({ at: 3, name: 'wink', args: {} })
    const polluted = JSON.parse('{"at":0,"name":"wink","args":{"__proto__":{"x":1}}}')
    expect(toInlineAction(polluted)).toBeUndefined()
  })
})

describe('composeInline (media + inlineActions + citations)', () => {
  it('keeps exact UTF-16 offsets for both citations and inline actions across 1-char streaming', () => {
    const input =
      '[[intro]] Veja [m1] o projeto 👋 [c1] [[open_gallery {"id":"p1"}]] e os dados [c2] [m99] finais! [[outro]]'

    const run = (chunkSize: number) => {
      const pipe = composeInline({
        media: { known: ['m1'] },
        actions: { known: ['intro', 'open_gallery', 'outro'] },
        citations: { known: ['c1', 'c2'] },
      })
      let text = ''
      const mediaIds: string[] = []
      const actions: any[] = []
      const citations: any[] = []
      const rejected: any[] = []
      for (let i = 0; i < input.length; i += chunkSize) {
        const c = pipe.push(input.slice(i, i + chunkSize))
        text += c.text
        mediaIds.push(...c.mediaIds)
        actions.push(...c.actions)
        citations.push(...c.citations)
        rejected.push(...c.rejected)
      }
      const end = pipe.end()
      text += end.text
      mediaIds.push(...end.mediaIds)
      actions.push(...end.actions)
      citations.push(...end.citations)
      rejected.push(...end.rejected)
      return { text, mediaIds, actions, citations, rejected }
    }

    const whole = run(input.length)
    const byChar = run(1)
    expect(byChar).toEqual(whole)
    expect(whole.text).toBe('Veja o projeto 👋 e os dados finais!')
    expect(whole.mediaIds).toEqual(['m1'])
    expect(whole.rejected).toEqual([])

    // Verify exact UTF-16 offsets in the clean text:
    // "Veja o projeto 👋" -> length 17
    expect(whole.text.slice(0, 17)).toBe('Veja o projeto 👋')
    // "Veja o projeto 👋 e os dados" -> length 28
    expect(whole.text.slice(0, 28)).toBe('Veja o projeto 👋 e os dados')

    expect(whole.citations).toEqual([
      { start: 17, end: 17, sourceIds: ['c1'] },
      { start: 28, end: 28, sourceIds: ['c2'] },
    ])
    expect(whole.actions).toEqual([
      { at: 0, name: 'intro', args: {} },
      { at: 17, name: 'open_gallery', args: { id: 'p1' } },
      { at: whole.text.length, name: 'outro', args: {} },
    ])
  })
})

describe('kernel message.inline_actions stimulus and stimulus.before array expansion', () => {
  it('delivers message.inline_actions without mutating history and drops malformed items', async () => {
    const errors: string[] = []
    const received: Stimulus[] = []
    const h4b = createH4B({
      memory: false,
      onError: (_, source) => errors.push(source),
    })
    h4b.on('stimulus', ({ stimulus }) => received.push(stimulus))
    await h4b.start()

    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Hello world' },
      {
        type: 'message.inline_actions',
        messageId: 'm1',
        actions: [
          { at: 5, name: 'wink', args: {} },
          { at: -1, name: 'bad', args: {} } as any,
        ],
      },
      { type: 'message.end', messageId: 'm1' },
    ])

    expect(errors).toEqual(['message.inline_actions'])
    expect(received.find((s) => s.type === 'message.inline_actions')).toEqual({
      type: 'message.inline_actions',
      messageId: 'm1',
      actions: [{ at: 5, name: 'wink', args: {} }],
    })
    // Not stored as toolCalls in the assistant message
    const msg = h4b.conversation.find('m1')
    expect(msg?.role).toBe('assistant')
    expect((msg as any).toolCalls).toBeUndefined()
  })

  it('allows stimulus.before to expand one stimulus into several', async () => {
    const received: Stimulus[] = []
    const h4b = createH4B({ memory: false })
    h4b.intercept('stimulus.before', (s) => {
      if (s.type === 'message.delta' && s.delta.includes('[[wink]]')) {
        return [
          { type: 'message.delta', messageId: s.messageId, delta: s.delta.replace(' [[wink]]', '') },
          { type: 'message.inline_actions', messageId: s.messageId, actions: [{ at: 2, name: 'wink', args: {} }] },
        ]
      }
      return undefined
    })
    h4b.on('stimulus', ({ stimulus }) => received.push(stimulus))
    await h4b.start()

    await h4b.push([
      { type: 'message.start', messageId: 'm1' },
      { type: 'message.delta', messageId: 'm1', delta: 'Hi [[wink]] there' },
      { type: 'message.end', messageId: 'm1' },
    ])

    expect(received.map((s) => s.type)).toEqual([
      'message.start',
      'message.delta',
      'message.inline_actions',
      'message.end',
    ])
    const msg = h4b.conversation.find('m1')
    expect(msg && msg.role === 'assistant' && msg.parts[0]?.type === 'text' ? msg.parts[0].text : '').toBe('Hi there')
  })
})
