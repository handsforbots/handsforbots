import { describe, expect, it } from 'vitest'
import {
  createH4B,
  inlineCitations,
  inlineMedia,
  isMediaPart,
  mediaOf,
  parseSessionSnapshot,
  safeMediaUrl,
  storableSnapshot,
  stripInlineMedia,
  textOf,
  toMediaPart,
  type AssistantMessage,
  type MediaPart,
  type SessionSnapshot,
  type Stimulus,
  type TextPart,
  type Transport,
} from '../src/index.js'

const transportOf = (stimuli: Stimulus[]): Transport => ({
  name: 'scripted',
  async *run() {
    yield* stimuli
  },
})

async function answer(stimuli: Stimulus[]) {
  const errors: Array<{ source: string }> = []
  const h4b = createH4B({ onError: () => {} })
  h4b.on('error', (e) => errors.push(e))
  await h4b.start()
  h4b.provide('transport', transportOf(stimuli))
  const result = await h4b.ask('hi')
  const message = result.messages.find((m) => m.role === 'assistant') as AssistantMessage
  return { message, errors, h4b }
}

const image = (url: string, extra: Partial<MediaPart> = {}): MediaPart => ({
  type: 'image',
  mimeType: 'image/png',
  source: { kind: 'url', url },
  ...extra,
})

describe('media in the kernel', () => {
  it('keeps media arriving before or during text without splitting the text part or citations', async () => {
    const { message } = await answer([
      { type: 'message.start', messageId: 'm' },
      { type: 'message.part', messageId: 'm', part: image('https://cdn.example.com/a.png', { id: 'm1', alt: 'Chart A' }) },
      { type: 'message.delta', messageId: 'm', delta: 'See the chart ' },
      { type: 'message.part', messageId: 'm', part: image('https://cdn.example.com/b.png', { id: 'm2', caption: 'Sales' }) },
      { type: 'message.delta', messageId: 'm', delta: 'for details.' },
      { type: 'message.citations', messageId: 'm', citations: [{ start: 0, end: 26, sourceIds: ['c1'] }] },
      { type: 'message.end', messageId: 'm' },
    ])
    expect(message.parts.map((p) => p.type)).toEqual(['image', 'text', 'image'])
    expect(textOf(message)).toBe('See the chart for details.')
    expect(mediaOf(message).map((m) => m.id)).toEqual(['m1', 'm2'])
    expect((message.parts[1] as TextPart).citations).toEqual([{ start: 0, end: 26, sourceIds: ['c1'] }])
  })

  it('replaces a media part with the same id in place and keeps un-id media separate', async () => {
    const { message } = await answer([
      { type: 'message.part', messageId: 'm', part: image('https://cdn.example.com/1.png', { id: 'm1', alt: 'Old' }) },
      { type: 'message.part', messageId: 'm', part: image('https://cdn.example.com/no-id-1.png') },
      { type: 'message.part', messageId: 'm', part: image('https://cdn.example.com/no-id-2.png') },
      {
        type: 'message.part',
        messageId: 'm',
        part: image('https://cdn.example.com/1-hd.png', { id: 'm1', alt: 'HD', caption: 'Updated', width: 800, height: 600 }),
      },
      { type: 'message.delta', messageId: 'm', delta: 'Done.' },
    ])
    expect(mediaOf(message)).toEqual([
      image('https://cdn.example.com/1-hd.png', { id: 'm1', alt: 'HD', caption: 'Updated', width: 800, height: 600 }),
      image('https://cdn.example.com/no-id-1.png'),
      image('https://cdn.example.com/no-id-2.png'),
    ])
  })

  it('round-trips media metadata through session snapshots and rejects malformed metadata', () => {
    const valid: SessionSnapshot = {
      threadId: 't1',
      messages: [
        {
          id: 'a1',
          role: 'assistant',
          createdAt: 1,
          parts: [
            image('https://cdn.example.com/a.png', { id: 'm1', alt: 'A', caption: 'Cap', width: 640, height: 480 }),
            { type: 'text', text: 'Here it is.' },
          ],
        },
      ],
    }
    const parsed = parseSessionSnapshot(valid)
    expect(parsed?.messages[0]).toEqual(valid.messages[0])

    const withInvalid = {
      threadId: 't1',
      messages: [
        {
          id: 'a1',
          role: 'assistant',
          createdAt: 1,
          parts: [
            { ...image('https://cdn.example.com/a.png'), id: '' },
            { ...image('https://cdn.example.com/b.png'), width: -10 },
            { ...image('https://cdn.example.com/c.png'), height: Number.NaN },
            { ...image('https://cdn.example.com/d.png'), alt: 42 },
            { ...image('https://cdn.example.com/e.png'), caption: true },
            image('https://cdn.example.com/ok.png', { id: 'ok', width: 100, height: 50 }),
          ],
        },
      ],
    }
    const cleaned = parseSessionSnapshot(withInvalid)
    expect(cleaned?.messages[0] && mediaOf(cleaned.messages[0])).toEqual([
      image('https://cdn.example.com/ok.png', { id: 'ok', width: 100, height: 50 }),
    ])
  })

  it('preserves optional media metadata in omitted_media placeholders', () => {
    const snapshot: SessionSnapshot = {
      threadId: 't1',
      messages: [
        {
          id: 'u1',
          role: 'user',
          modality: 'image',
          source: 'camera',
          createdAt: 1,
          parts: [
            {
              type: 'image',
              id: 'm1',
              mimeType: 'image/png',
              source: { kind: 'blob', blob: new Blob(['x']) },
              name: 'photo.png',
              alt: 'Front label',
              caption: 'Uploaded',
              width: 320,
              height: 240,
            },
          ],
        },
      ],
    }
    const storable = storableSnapshot(snapshot)
    expect(storable.messages[0]?.role === 'user' && storable.messages[0].parts[0]).toEqual({
      type: 'data',
      name: 'omitted_media',
      value: {
        type: 'image',
        mimeType: 'image/png',
        name: 'photo.png',
        id: 'm1',
        alt: 'Front label',
        caption: 'Uploaded',
        width: 320,
        height: 240,
      },
    })
  })
})

describe('mediaOf, isMediaPart and toMediaPart', () => {
  it('extracts all media types in order from a message or part array', () => {
    const parts: AssistantMessage['parts'] = [
      { type: 'text', text: 'hi' },
      image('https://cdn.example.com/a.png', { id: 'm1' }),
      { type: 'source', id: 'c1', title: 'Doc' },
      { type: 'audio', id: 'm2', mimeType: 'audio/mpeg', source: { kind: 'url', url: 'https://cdn.example.com/a.mp3' } },
      { type: 'video', id: 'm3', mimeType: 'video/mp4', source: { kind: 'url', url: 'https://cdn.example.com/a.mp4' } },
      { type: 'file', id: 'm4', mimeType: 'application/pdf', source: { kind: 'url', url: 'https://cdn.example.com/a.pdf' }, name: 'a.pdf' },
      { type: 'data', name: 'x', value: 1 },
    ]
    expect(parts.filter(isMediaPart).map((p) => p.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(mediaOf(parts).map((p) => p.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(mediaOf({ id: 'a', role: 'assistant', parts, createdAt: 0 }).map((p) => p.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(mediaOf({ id: 't', role: 'tool', toolCallId: '1', name: 'x', createdAt: 0 })).toEqual([])
  })

  it('sanitizes wire payloads with toMediaPart', () => {
    expect(
      toMediaPart({
        type: 'image',
        id: 'm1',
        mimeType: 'image/webp',
        source: { kind: 'url', url: 'https://cdn.example.com/p.webp', extra: 'dropped' },
        name: 'p.webp',
        alt: 'Photo',
        caption: 'Nice view',
        width: 1200,
        height: 800,
        __proto__: { polluted: true },
        unknown: 123,
      }),
    ).toEqual({
      type: 'image',
      id: 'm1',
      mimeType: 'image/webp',
      source: { kind: 'url', url: 'https://cdn.example.com/p.webp' },
      name: 'p.webp',
      alt: 'Photo',
      caption: 'Nice view',
      width: 1200,
      height: 800,
    })

    // Drops wrong optional types without rejecting the valid media item.
    expect(
      toMediaPart({
        type: 'image',
        id: '',
        mimeType: 'image/png',
        source: { kind: 'base64', data: 'iVBORw0KGgo=' },
        alt: 99,
        caption: null,
        width: 0,
        height: -1,
      }),
    ).toEqual({
      type: 'image',
      mimeType: 'image/png',
      source: { kind: 'base64', data: 'iVBORw0KGgo=' },
    })

    // Rejects missing or invalid required fields.
    expect(toMediaPart(null)).toBeUndefined()
    expect(toMediaPart({ type: 'text', mimeType: 'text/plain', source: { kind: 'url', url: 'https://a.com/x' } })).toBeUndefined()
    expect(toMediaPart({ type: 'image', mimeType: '', source: { kind: 'url', url: 'https://a.com/x' } })).toBeUndefined()
    expect(toMediaPart({ type: 'image', mimeType: 'image/png', source: { kind: 'url', url: '   ' } })).toBeUndefined()
    expect(toMediaPart({ type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: '' } })).toBeUndefined()
    expect(toMediaPart({ type: 'image', mimeType: 'image/png', source: { kind: 'other' } })).toBeUndefined()
  })
})

describe('safeMediaUrl', () => {
  it('accepts absolute http(s) URLs and applies host allowlists', () => {
    expect(safeMediaUrl('https://cdn.example.com/img.png')).toBe('https://cdn.example.com/img.png')
    expect(safeMediaUrl('  http://example.com/pic.jpg?w=400  ')).toBe('http://example.com/pic.jpg?w=400')
    expect(safeMediaUrl('https://cdn.example.com/img.png', { hosts: ['cdn.example.com'] })).toBe('https://cdn.example.com/img.png')
    expect(safeMediaUrl('https://a.cdn.example.com/img.png', { hosts: ['*.example.com'] })).toBe('https://a.cdn.example.com/img.png')
    expect(safeMediaUrl('https://example.com/img.png', { hosts: ['*.example.com'] })).toBeUndefined()
    expect(safeMediaUrl('https://evil-example.com/img.png', { hosts: ['example.com', '*.example.com'] })).toBeUndefined()
  })

  it('rejects anchors, relative paths, credentials and non-http(s) schemes', () => {
    expect(safeMediaUrl('#section')).toBeUndefined()
    expect(safeMediaUrl('/images/a.png')).toBeUndefined()
    expect(safeMediaUrl('./a.png')).toBeUndefined()
    expect(safeMediaUrl('//cdn.example.com/a.png')).toBeUndefined()
    expect(safeMediaUrl('javascript:alert(1)')).toBeUndefined()
    expect(safeMediaUrl('data:image/svg+xml,<svg/>')).toBeUndefined()
    expect(safeMediaUrl('blob:https://example.com/123')).toBeUndefined()
    expect(safeMediaUrl('ftp://example.com/a.png')).toBeUndefined()
    expect(safeMediaUrl('https://user:pass@example.com/a.png')).toBeUndefined()
    expect(safeMediaUrl('')).toBeUndefined()
    expect(safeMediaUrl(undefined)).toBeUndefined()
  })

  it('fails closed when the runtime URL throws on reading its parts (ADR 0029)', () => {
    const OriginalURL = globalThis.URL
    class BrokenURL {
      get protocol(): string {
        throw new Error('not implemented')
      }
    }
    globalThis.URL = BrokenURL as unknown as typeof URL
    try {
      expect(safeMediaUrl('https://cdn.example.com/a.png')).toBeUndefined()
    } finally {
      globalThis.URL = OriginalURL
    }
  })
})

describe('inlineMedia and stripInlineMedia', () => {
  it('strips allowed media markers across arbitrary chunk boundaries and deduplicates ids in order', () => {
    const text = 'Veja o painel [m1] e o mapa [m2]. Repetindo [m1].'
    for (let step = 1; step <= 7; step++) {
      const stream = inlineMedia({ known: ['m1', 'm2'] })
      let out = ''
      const ids: string[] = []
      for (let i = 0; i < text.length; i += step) {
        const chunk = stream.push(text.slice(i, i + step))
        out += chunk.text
        ids.push(...chunk.mediaIds)
      }
      const end = stream.end()
      out += end.text
      ids.push(...end.mediaIds)
      expect(out).toBe('Veja o painel e o mapa. Repetindo.')
      expect(ids).toEqual(['m1', 'm2'])
    }
  })

  it('strips hallucinated/unknown media markers without leaking them and leaves normal brackets intact', () => {
    const result = stripInlineMedia('Confira [m1], ignore [m99], veja [docs](https://example.com) e [c1] ou [nota].', {
      known: ['m1'],
    })
    expect(result.text).toBe('Confira, ignore, veja [docs](https://example.com) e [c1] ou [nota].')
    expect(result.mediaIds).toEqual(['m1'])
  })

  it('supports custom allowlist ids and custom regex patterns (including stateful g flag)', () => {
    const withCustomId = stripInlineMedia('Foto [hero-1] e alucinacao [m42] e [texto].', {
      known: ['hero-1'],
    })
    expect(withCustomId).toEqual({
      text: 'Foto e alucinacao e [texto].',
      mediaIds: ['hero-1'],
    })

    const withCustomPattern = stripInlineMedia('Item [img:1] e [img:99] e [m1].', {
      known: (id) => id === 'img:1',
      pattern: /^img:\d+$/g,
    })
    expect(withCustomPattern).toEqual({
      text: 'Item e e [m1].',
      mediaIds: ['img:1'],
    })
  })

  it('drops horizontal spaces after a marker removed at line start without eating indentation when no marker exists', () => {
    expect(stripInlineMedia('[m1] Veja o grafico.\n[m2] Outro grafico.', { known: ['m1', 'm2'] })).toEqual({
      text: 'Veja o grafico.\nOutro grafico.',
      mediaIds: ['m1', 'm2'],
    })
    expect(stripInlineMedia('  Sem marcador.', { known: ['m1'] })).toEqual({
      text: '  Sem marcador.',
      mediaIds: [],
    })
  })

  it('accepts pattern-matching markers when known is omitted and supports custom delimiters', () => {
    expect(stripInlineMedia('Antes {{m1}} e {{c1}}.', { delimiters: ['{{', '}}'] })).toEqual({
      text: 'Antes e {{c1}}.',
      mediaIds: ['m1'],
    })
  })

  it('flushes unclosed bracket text on end()', () => {
    const stream = inlineMedia({ known: ['m1'] })
    const a = stream.push('Texto [m1')
    const b = stream.end()
    expect(a.text + b.text).toBe('Texto [m1')
    expect([...a.mediaIds, ...b.mediaIds]).toEqual([])
  })

  it('composes cleanly before inlineCitations so citation offsets stay exact', () => {
    const raw = 'A frota cresceu 20% [m1] [c1] no trimestre [m99].'
    const mediaStream = inlineMedia({ known: ['m1'] })
    const citeStream = inlineCitations({ known: ['c1'] })
    let clean = ''
    const mediaIds: string[] = []
    const citations = []

    for (let i = 0; i < raw.length; i += 3) {
      const m = mediaStream.push(raw.slice(i, i + 3))
      mediaIds.push(...m.mediaIds)
      if (m.text) {
        const c = citeStream.push(m.text)
        clean += c.text
        citations.push(...c.citations)
      }
    }
    const mEnd = mediaStream.end()
    mediaIds.push(...mEnd.mediaIds)
    if (mEnd.text) {
      const c = citeStream.push(mEnd.text)
      clean += c.text
      citations.push(...c.citations)
    }
    const cEnd = citeStream.end()
    clean += cEnd.text
    citations.push(...cEnd.citations)

    expect(clean).toBe('A frota cresceu 20% no trimestre.')
    expect(mediaIds).toEqual(['m1'])
    expect(citations).toEqual([{ start: 19, end: 19, sourceIds: ['c1'] }])
    expect(clean.slice(0, citations[0]!.end)).toBe('A frota cresceu 20%')
  })
})
