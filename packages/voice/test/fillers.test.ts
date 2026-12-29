// @vitest-environment jsdom
import { createH4B, type Transport } from '@handsforbots/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  textEchoFilter,
  voice,
  webAudioPlayer,
  type AudioPlayer,
  type PlayOptions,
  type SpeechAudio,
  type SpeechEffects,
  type SpeechToText,
  type SttHandlers,
  type TextToSpeech,
  type VoiceFillerEvent,
  type VoiceService,
  SpeechError,
} from '../src/index.js'

type PlayRecord = {
  audio: SpeechAudio
  options: PlayOptions
  abortedReason?: unknown
  finish(): void
}

function fakePlayer(opts: { blockNext?: boolean } = {}) {
  const plays: PlayRecord[] = []
  let block = !!opts.blockNext
  const player: AudioPlayer = {
    isSupported: () => true,
    unlock: vi.fn(),
    play(audio, options) {
      if (block) {
        block = false
        return Promise.reject(new SpeechError('output-blocked', 'blocked', 'speak'))
      }
      return new Promise<void>((resolve) => {
        const record: PlayRecord = { audio, options, finish: resolve }
        plays.push(record)
        options.signal?.addEventListener(
          'abort',
          () => {
            record.abortedReason = options.signal?.reason
            resolve()
          },
          { once: true },
        )
      })
    },
    stop: vi.fn(),
  }
  return { player, plays, blockNext: () => (block = true) }
}

const makeAudio = (durationMs: number, sampleRate = 16000, tag = 0.5): SpeechAudio => {
  const samples = new Float32Array(Math.round((durationMs / 1000) * sampleRate))
  samples[0] = tag
  return { samples, sampleRate }
}

function fakeModel(
  name = 'piper',
  opts: {
    needLoad?: boolean
    manualSynth?: boolean
    failText?: string
    consent?: string
    prosody?: TextToSpeech['prosody']
  } = {},
) {
  const calls: Array<{ text: string; language: string; rate?: number }> = []
  const pendingSynths: Array<{ text: string; resolve: (a: SpeechAudio) => void; reject: (e: Error) => void }> = []
  let resolveLoad: (() => void) | undefined

  const provider: TextToSpeech = {
    name,
    consent: opts.consent,
    prosody: opts.prosody ?? { rate: true },
    isSupported: () => true,
    load: opts.needLoad
      ? () =>
          new Promise<void>((resolve) => {
            resolveLoad = resolve
          })
      : undefined,
    synthesize(text, speakOptions) {
      calls.push({ text, language: speakOptions.language, rate: speakOptions.prosody?.rate })
      if (opts.failText && text === opts.failText) {
        return Promise.reject(new Error(`failed: ${text}`))
      }
      if (opts.manualSynth) {
        return new Promise<SpeechAudio>((resolve, reject) => {
          pendingSynths.push({ text, resolve, reject })
        })
      }
      return Promise.resolve(makeAudio(500))
    },
  }
  return {
    provider,
    calls,
    pendingSynths,
    finishLoad: () => resolveLoad?.(),
  }
}

function fakeSTT() {
  const sessions: Array<{ handlers: SttHandlers; abort: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = []
  const provider: SpeechToText = {
    name: 'fake-stt',
    capabilities: { partials: true, continuous: true },
    isSupported: () => true,
    listen(_options, handlers) {
      const abort = vi.fn(() => handlers.onEnd())
      const stop = vi.fn(() => handlers.onEnd())
      sessions.push({ handlers, abort, stop })
      return { abort, stop }
    },
  }
  return { provider, last: () => sessions.at(-1)!.handlers, sessions }
}

function controlledTransport() {
  let deliverDelta: ((text: string) => void) | undefined
  let finishTurn: (() => void) | undefined
  let failTurn: ((err: Error) => void) | undefined
  const receivedRequests: unknown[] = []

  const transport: Transport = {
    name: 'controlled',
    async *run(request, signal) {
      receivedRequests.push(request)
      const messageId = `m-${request.turnId}`
      let started = false
      const queue: Array<string | null | Error> = []
      let wake: (() => void) | undefined

      const push = (item: string | null | Error) => {
        queue.push(item)
        wake?.()
        wake = undefined
      }
      deliverDelta = (text) => push(text)
      finishTurn = () => push(null)
      failTurn = (err) => push(err)

      signal.addEventListener('abort', () => push(null), { once: true })

      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((r) => {
            wake = r
          })
        }
        const next = queue.shift()!
        if (next instanceof Error) throw next
        if (next === null) break
        if (!started) {
          started = true
          yield { type: 'message.start', messageId }
        }
        yield { type: 'message.delta', messageId, delta: next }
      }
      if (started) yield { type: 'message.end', messageId }
    },
  }

  return {
    transport,
    receivedRequests,
    sendText: (text: string) => deliverDelta?.(text),
    finish: () => finishTurn?.(),
    fail: (err = new Error('transport error')) => failTurn?.(err),
  }
}

const flush = async (n = 20) => {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('voice fillers (ADR 0032)', () => {
  it('does nothing when fillers are not configured', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel()
    const ctrl = controlledTransport()
    const h4b = createH4B({
      plugins: [voice({ language: 'pt-BR', output: 'voice', tts: model.provider, player })],
    })
    h4b.provide('transport', ctrl.transport)
    const events: VoiceFillerEvent[] = []
    h4b.on('voice.filler', (e) => events.push(e))
    await h4b.start()
    const v = h4b.get('voice') as VoiceService

    const turn = h4b.ask('oi')
    await vi.advanceTimersByTimeAsync(2000)

    expect(events).toEqual([])
    expect(plays).toEqual([])
    expect(v.getState().filling).toBe(false)
    expect(v.getState().phase).toBe('idle')

    ctrl.sendText('Olá.')
    ctrl.finish()
    await flush()
    plays[0]?.finish()
    await turn
  })

  it('plays thinking filler after delayMs and exposes botFilling state without setting speaking', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel()
    const ctrl = controlledTransport()
    const recorded = makeAudio(600, 16000, 0.11)
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          fillers: {
            sounds: { 'pt-BR': [{ id: 'eee', moment: 'thinking', audio: recorded }] },
            probability: 1,
            thinking: { delayMs: 700 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const events: VoiceFillerEvent[] = []
    h4b.on('voice.filler', (e) => events.push(e))
    await h4b.start()
    await flush()
    const v = h4b.get('voice') as VoiceService

    const turn = h4b.ask('qual o prazo?')
    await vi.advanceTimersByTimeAsync(699)
    expect(plays).toHaveLength(0)
    expect(v.getState().filling).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(plays).toHaveLength(1)
    expect(plays[0]!.audio).toBe(recorded)
    expect(v.getState().filling).toBe(true)
    expect(v.getState().speaking).toBe(false)
    expect(v.getState().phase).toBe('botFilling')
    expect(events).toEqual([{ phase: 'start', moment: 'thinking', sound: 'eee', source: 'recorded' }])

    plays[0]!.finish()
    await flush()
    expect(v.getState().filling).toBe(false)
    expect(v.getState().phase).toBe('idle')
    expect(events[1]).toMatchObject({ phase: 'end', moment: 'thinking', sound: 'eee', source: 'recorded' })

    ctrl.sendText('Dois dias.')
    ctrl.finish()
    await flush()
    plays[1]?.finish()
    await turn
  })

  it('cancels thinking filler if the reply arrives before delayMs', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel()
    const ctrl = controlledTransport()
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          fillers: {
            sounds: { pt: [{ id: 'eee', moment: 'thinking', audio: makeAudio(400) }] },
            probability: 1,
            thinking: { delayMs: 700 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const events: VoiceFillerEvent[] = []
    h4b.on('voice.filler', (e) => events.push(e))
    await h4b.start()
    await flush()

    const turn = h4b.ask('oi')
    await vi.advanceTimersByTimeAsync(300)
    ctrl.sendText('Resposta rápida.')
    ctrl.finish()
    await flush()

    expect(events).toContainEqual({ phase: 'skip', moment: 'thinking', reason: 'reply-arrived' })
    // Only the reply played, never the filler.
    expect(plays).toHaveLength(1)
    plays[0]!.finish()
    await turn
  })

  it('plays opening filler while the first reply sentence is still synthesizing', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel('piper', { manualSynth: true })
    const ctrl = controlledTransport()
    const openingAudio = makeAudio(300, 16000, 0.22)
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          fillers: {
            sounds: { 'pt-BR': [{ id: 'bom', moment: 'opening', audio: openingAudio }] },
            probability: 1,
            thinking: { delayMs: 700 },
            opening: { delayMs: 400 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const events: VoiceFillerEvent[] = []
    h4b.on('voice.filler', (e) => events.push(e))
    await h4b.start()
    await flush()

    const turn = h4b.ask('explica isso')
    await vi.advanceTimersByTimeAsync(200)
    ctrl.sendText('Aqui está a explicação.')
    ctrl.finish()
    await flush()

    // Synthesis is still pending: after 400ms, opening filler plays.
    await vi.advanceTimersByTimeAsync(400)
    expect(plays).toHaveLength(1)
    expect(plays[0]!.audio).toBe(openingAudio)
    expect(events).toContainEqual({ phase: 'start', moment: 'opening', sound: 'bom', source: 'recorded' })

    // Finish filler and synthesis.
    plays[0]!.finish()
    model.pendingSynths[0]!.resolve(makeAudio(1000, 16000, 0.99))
    await flush()
    expect(plays).toHaveLength(2)
    plays[1]!.finish()
    await turn
  })

  it('fades out a running filler when reply is ready with more than graceMs left, and lets it finish within graceMs', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel('piper', { manualSynth: true })
    const ctrl = controlledTransport()
    const longFiller = makeAudio(1000, 16000, 0.33)
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          fillers: {
            sounds: { 'pt-BR': [{ id: 'long', moment: 'thinking', audio: longFiller }] },
            probability: 1,
            thinking: { delayMs: 200 },
            graceMs: 200,
            fadeOutMs: 80,
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const events: VoiceFillerEvent[] = []
    h4b.on('voice.filler', (e) => events.push(e))
    await h4b.start()
    await flush()

    // Turn 1: reply ready after 100ms of a 1000ms filler (900ms left > 200ms grace) -> fade out.
    const t1 = h4b.ask('primeira')
    await vi.advanceTimersByTimeAsync(200)
    expect(plays).toHaveLength(1)
    expect(plays[0]!.options.fadeOutMs).toBe(80)

    await vi.advanceTimersByTimeAsync(100)
    ctrl.sendText('Pronto.')
    ctrl.finish()
    await flush()
    model.pendingSynths.shift()!.resolve(makeAudio(400, 16000, 0.88))
    await flush()

    expect(plays[0]!.abortedReason).toBe('fade')
    expect(events.find((e) => e.phase === 'end')).toMatchObject({ phase: 'end', sound: 'long', cut: 'reply' })
    expect(plays).toHaveLength(2)
    plays[1]!.finish()
    await t1

    // Turn 2: reply ready after 850ms of a 1000ms filler (150ms left <= 200ms grace) -> finish naturally.
    events.length = 0
    const t2 = h4b.ask('segunda')
    await vi.advanceTimersByTimeAsync(200)
    expect(plays).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(850)
    ctrl.sendText('Segunda pronta.')
    ctrl.finish()
    await flush()
    model.pendingSynths.shift()!.resolve(makeAudio(400, 16000, 0.77))
    await flush()

    // Not aborted yet: waiting for filler to finish naturally.
    expect(plays[2]!.abortedReason).toBeUndefined()
    expect(plays).toHaveLength(3)
    plays[2]!.finish()
    await flush()
    expect(plays).toHaveLength(4)
    expect(events.find((e) => e.phase === 'end')).not.toHaveProperty('cut')
    plays[3]!.finish()
    await t2
  })

  it('respects probability (global and per-moment), weights, and never repeats the last sound', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel()
    const ctrl = controlledTransport()
    const rolls = [0.8, 0.0, 0.0, 0.0] // first roll skips (0.8 >= 0.5), next rolls pick from pool
    let rollIdx = 0
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          fillers: {
            sounds: {
              'pt-BR': [
                { id: 'heavy', moment: 'thinking', audio: makeAudio(300), weight: 10 },
                { id: 'light', moment: 'thinking', audio: makeAudio(300), weight: 1 },
              ],
            },
            probability: 0.5,
            thinking: { delayMs: 100 },
            random: () => rolls[rollIdx++] ?? 0,
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const events: VoiceFillerEvent[] = []
    h4b.on('voice.filler', (e) => events.push(e))
    await h4b.start()
    await flush()

    // Turn 1: roll 0.8 >= 0.5 -> skipped by probability.
    const t1 = h4b.ask('um')
    await vi.advanceTimersByTimeAsync(100)
    expect(events).toContainEqual({ phase: 'skip', moment: 'thinking', reason: 'probability', probability: 0.5 })
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    plays.at(-1)?.finish()
    await t1

    // Turn 2: roll 0.0 -> passes prob (0.0 < 0.5), picks 'heavy' (roll 0.0).
    const t2 = h4b.ask('dois')
    await vi.advanceTimersByTimeAsync(100)
    expect(events.filter((e) => e.phase === 'start').at(-1)).toMatchObject({ sound: 'heavy' })
    plays.at(-1)?.finish()
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    plays.at(-1)?.finish()
    await t2

    // Turn 3: roll 0.0 again -> 'heavy' is excluded so 'light' MUST be chosen (no repeat).
    const t3 = h4b.ask('três')
    await vi.advanceTimersByTimeAsync(100)
    expect(events.filter((e) => e.phase === 'start').at(-1)).toMatchObject({ sound: 'light' })
    plays.at(-1)?.finish()
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    plays.at(-1)?.finish()
    await t3

    // Per-moment probability 0 overrides global 0.5.
    const v = h4b.get('voice') as VoiceService
    v.setFillers({
      sounds: { 'pt-BR': [{ id: 'a', moment: 'thinking', audio: makeAudio(300) }] },
      probability: 1,
      thinking: { delayMs: 100, probability: 0 },
    })
    await flush()
    events.length = 0
    const t4 = h4b.ask('quatro')
    await vi.advanceTimersByTimeAsync(100)
    expect(events).toContainEqual({ phase: 'skip', moment: 'thinking', reason: 'probability', probability: 0 })
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    plays.at(-1)?.finish()
    await t4
  })

  it('enforces maxPerTurn (default 1, configurable to 2)', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel('piper', { manualSynth: true })
    const ctrl = controlledTransport()
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          fillers: {
            sounds: {
              'pt-BR': [
                { id: 'think', moment: 'thinking', audio: makeAudio(200) },
                { id: 'open', moment: 'opening', audio: makeAudio(200) },
              ],
            },
            probability: 1,
            thinking: { delayMs: 100 },
            opening: { delayMs: 100 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const events: VoiceFillerEvent[] = []
    h4b.on('voice.filler', (e) => events.push(e))
    await h4b.start()
    await flush()

    // Default maxPerTurn: 1 -> thinking plays, opening is skipped with turn-limit.
    const t1 = h4b.ask('lento')
    await vi.advanceTimersByTimeAsync(100)
    plays.at(-1)!.finish()
    await flush()
    ctrl.sendText('Chegou.')
    ctrl.finish()
    await flush()
    await vi.advanceTimersByTimeAsync(200)
    expect(events).toContainEqual({ phase: 'skip', moment: 'opening', reason: 'turn-limit' })
    model.pendingSynths.shift()!.resolve(makeAudio(300))
    await flush()
    plays.at(-1)!.finish()
    await t1

    // With maxPerTurn: 2 -> both thinking and opening can play in the same turn.
    const v = h4b.get('voice') as VoiceService
    v.setFillers({
      sounds: {
        'pt-BR': [
          { id: 'think', moment: 'thinking', audio: makeAudio(200) },
          { id: 'open', moment: 'opening', audio: makeAudio(200) },
        ],
      },
      probability: 1,
      maxPerTurn: 2,
      thinking: { delayMs: 100 },
      opening: { delayMs: 100 },
    })
    await flush()
    events.length = 0

    const t2 = h4b.ask('lento 2')
    await vi.advanceTimersByTimeAsync(100)
    expect(events).toContainEqual({ phase: 'start', moment: 'thinking', sound: 'think', source: 'recorded' })
    plays.at(-1)!.finish()
    await flush()
    ctrl.sendText('Chegou 2.')
    ctrl.finish()
    await flush()
    await vi.advanceTimersByTimeAsync(100)
    expect(events).toContainEqual({ phase: 'start', moment: 'opening', sound: 'open', source: 'recorded' })
    plays.at(-1)!.finish()
    model.pendingSynths.shift()!.resolve(makeAudio(300))
    await flush()
    plays.at(-1)!.finish()
    await t2
  })

  it('never plays in text mode and supports runtime setFillers toggle', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel()
    const ctrl = controlledTransport()
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'text',
          tts: model.provider,
          player,
          fillers: {
            sounds: { 'pt-BR': [{ id: 'eee', moment: 'thinking', audio: makeAudio(300) }] },
            probability: 1,
            thinking: { delayMs: 100 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const events: VoiceFillerEvent[] = []
    h4b.on('voice.filler', (e) => events.push(e))
    await h4b.start()
    await flush()
    const v = h4b.get('voice') as VoiceService

    const t1 = h4b.ask('modo texto')
    await vi.advanceTimersByTimeAsync(500)
    expect(plays).toHaveLength(0)
    expect(events).toContainEqual({ phase: 'skip', moment: 'thinking', reason: 'not-speaking-replies' })
    ctrl.sendText('Só texto.')
    ctrl.finish()
    await t1

    // Turn output to voice, then disable fillers at runtime.
    v.setOutput('voice')
    v.setFillers(false)
    events.length = 0
    const t2 = h4b.ask('desligado')
    await vi.advanceTimersByTimeAsync(500)
    expect(plays).toHaveLength(0)
    expect(events).toEqual([])
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    plays.at(-1)!.finish()
    await t2
  })

  it('stops immediately when user speaks again without counting as an interrupted reply', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel()
    const stt = fakeSTT()
    const ctrl = controlledTransport()
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          mode: 'hands-free',
          output: 'voice',
          stt: stt.provider,
          tts: model.provider,
          player,
          fillers: {
            sounds: { 'pt-BR': [{ id: 'eee', moment: 'thinking', audio: makeAudio(1000) }] },
            probability: 1,
            thinking: { delayMs: 100 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const interrupted: unknown[] = []
    const decisions: unknown[] = []
    const fillerEvents: VoiceFillerEvent[] = []
    h4b.on('turn.interrupted', (e) => interrupted.push(e))
    h4b.on('voice.decision', (e) => decisions.push(e))
    h4b.on('voice.filler', (e) => fillerEvents.push(e))
    await h4b.start()
    await flush()
    const v = h4b.get('voice') as VoiceService

    await v.listen()
    const turn = h4b.ask('espera')
    await vi.advanceTimersByTimeAsync(100)
    expect(v.getState().filling).toBe(true)

    // User speaks while filler is playing.
    stt.last().onPartial?.('aliás muda a pergunta')
    await flush()

    expect(plays[0]!.abortedReason).toBe('immediate')
    expect(v.getState().filling).toBe(false)
    expect(v.getState().interrupted).toBe(false)
    expect(interrupted).toEqual([])
    expect(decisions.filter((d: any) => d.kind === 'interrupt')).toEqual([])
    expect(fillerEvents.find((e) => e.phase === 'end')).toMatchObject({ cut: 'user' })

    ctrl.sendText('Certo.')
    ctrl.finish()
    await flush()
    plays.at(-1)?.finish()
    await turn
  })

  it('keeps fillers out of history, captions, speech events, model requests, and spoken count', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel()
    const ctrl = controlledTransport()
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          fillers: {
            sounds: { 'pt-BR': [{ id: 'deixa', moment: 'thinking', text: 'deixa eu ver' }] },
            probability: 1,
            thinking: { delayMs: 100 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const speechEvents: unknown[] = []
    const wordEvents: unknown[] = []
    const trackEvents: unknown[] = []
    h4b.on('voice.speech', (e) => speechEvents.push(e))
    h4b.on('voice.word', (e) => wordEvents.push(e))
    h4b.on('voice.track', (e) => trackEvents.push(e))
    await h4b.start()
    await flush()
    const v = h4b.get('voice') as VoiceService

    const turn = h4b.ask('oi')
    await vi.advanceTimersByTimeAsync(100)
    expect(v.getState().filling).toBe(true)
    expect(v.getSpeechPosition()).toBeUndefined()
    expect(speechEvents).toEqual([])
    expect(wordEvents).toEqual([])
    expect(trackEvents).toEqual([])
    expect(h4b.messages.map((m) => m.role)).toEqual(['user'])

    plays[0]!.finish()
    await flush()
    ctrl.sendText('Resposta.')
    ctrl.finish()
    await flush()
    plays[1]!.finish()
    await turn

    expect(JSON.stringify(h4b.messages)).not.toContain('deixa eu ver')
    expect(JSON.stringify(ctrl.receivedRequests)).not.toContain('deixa eu ver')
  })

  it('feeds the echo filter with text (generated) and echoText (recorded)', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel()
    const stt = fakeSTT()
    const ctrl = controlledTransport()
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          mode: 'hands-free',
          output: 'voice',
          stt: stt.provider,
          tts: model.provider,
          player,
          echo: textEchoFilter({ tail: 2000 }),
          fillers: {
            sounds: {
              'pt-BR': [{ id: 'rec', moment: 'thinking', audio: makeAudio(800), echoText: 'deixa eu ver' }],
            },
            probability: 1,
            thinking: { delayMs: 100 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const decisions: unknown[] = []
    h4b.on('voice.decision', (e) => decisions.push(e))
    await h4b.start()
    await flush()
    const v = h4b.get('voice') as VoiceService

    await v.listen()
    const turn = h4b.ask('pergunta')
    await vi.advanceTimersByTimeAsync(100)
    expect(v.getState().filling).toBe(true)

    // Mic hears the recorded filler's words back -> dropped as echo, filler keeps playing!
    stt.last().onFinal('deixa eu ver')
    await flush()
    expect(decisions).toContainEqual({ kind: 'ignore', text: 'deixa eu ver', reason: 'echo' })
    expect(v.getState().filling).toBe(true)

    plays[0]!.finish()
    ctrl.sendText('Pronto.')
    ctrl.finish()
    await flush()
    plays[1]!.finish()
    await turn
  })

  it('applies effects to fillers by default and skips them on recorded fillers when effectsOnRecorded is false', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel()
    const ctrl = controlledTransport()
    const effects: SpeechEffects = {
      name: 'radio',
      connect: (_ctx, source) => ({ output: source }),
    }
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          effects,
          fillers: {
            sounds: { 'pt-BR': [{ id: 'rec', moment: 'thinking', audio: makeAudio(300) }] },
            probability: 1,
            thinking: { delayMs: 100 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    await h4b.start()
    await flush()
    const v = h4b.get('voice') as VoiceService

    const t1 = h4b.ask('um')
    await vi.advanceTimersByTimeAsync(100)
    expect(plays[0]!.options.effects).toBe(effects)
    plays[0]!.finish()
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    plays[1]!.finish()
    await t1

    v.setFillers({
      sounds: { 'pt-BR': [{ id: 'rec', moment: 'thinking', audio: makeAudio(300) }] },
      probability: 1,
      thinking: { delayMs: 100 },
      effectsOnRecorded: false,
    })
    await flush()

    const t2 = h4b.ask('dois')
    await vi.advanceTimersByTimeAsync(100)
    expect(plays[2]!.options.effects).toBeUndefined()
    plays[2]!.finish()
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    plays[3]!.finish()
    await t2
  })

  it('preloads generated fillers with custom rate, regenerates on setTTS/setLanguage, and skips broken sounds silently', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const first = fakeModel('piper-1', { needLoad: true, failText: 'quebrado' })
    const second = fakeModel('piper-2')
    const ctrl = controlledTransport()
    const errors: unknown[] = []
    const fillerEvents: VoiceFillerEvent[] = []
    const h4b = createH4B({
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: first.provider,
          player,
          fillers: {
            sounds: {
              'pt-BR': [
                { id: 'broken', moment: 'thinking', text: 'quebrado' },
                { id: 'slow', moment: 'thinking', text: 'ééé', rate: 0.7 },
              ],
              'en-US': [{ id: 'en-um', moment: 'thinking', text: 'uhh', rate: 0.8 }],
            },
            probability: 1,
            thinking: { delayMs: 100 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    h4b.on('error', (e) => errors.push(e))
    h4b.on('voice.filler', (e) => fillerEvents.push(e))
    await h4b.start()
    const v = h4b.get('voice') as VoiceService

    // Model still loading -> nothing synthesized yet.
    expect(first.calls).toEqual([])
    first.finishLoad()
    await flush(10)

    expect(first.calls).toEqual([
      { text: 'quebrado', language: 'pt-BR', rate: undefined },
      { text: 'ééé', language: 'pt-BR', rate: 0.7 },
    ])
    expect(errors).toEqual([])
    expect(v.getState().error).toBeUndefined()
    expect(fillerEvents).toContainEqual({
      phase: 'load-error',
      sound: 'broken',
      source: 'generated',
      message: 'failed: quebrado',
    })

    // Swapping TTS regenerates generated fillers on the new provider.
    await v.setTTS(second.provider)
    await flush(10)
    expect(second.calls.map((c) => c.text)).toEqual(['quebrado', 'ééé'])

    // Swapping language regenerates for en-US.
    v.setLanguage('en-US')
    await flush(10)
    expect(second.calls.at(-1)).toEqual({ text: 'uhh', language: 'en-US', rate: 0.8 })

    // Turn plays the cached en-US sound.
    const turn = h4b.ask('hello')
    await vi.advanceTimersByTimeAsync(100)
    expect(fillerEvents.filter((e) => e.phase === 'start').at(-1)).toMatchObject({ sound: 'en-um', source: 'generated' })
    plays.at(-1)?.finish()
    ctrl.sendText('Hi.')
    ctrl.finish()
    await flush()
    plays.at(-1)?.finish()
    await turn
  })

  it('respects consent, browser output-blocked, and unload()', async () => {
    vi.useFakeTimers()
    const { player, plays, blockNext } = fakePlayer()
    const model = fakeModel('cloud-tts', { consent: 'voice-cloud' })
    const ctrl = controlledTransport()
    const h4b = createH4B({
      consent: { initial: { 'voice-cloud': true }, channel: false },
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          fillers: {
            sounds: { 'pt-BR': [{ id: 'gen', moment: 'thinking', text: 'bom' }] },
            probability: 1,
            thinking: { delayMs: 100 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    const errors: unknown[] = []
    const fillerEvents: VoiceFillerEvent[] = []
    h4b.on('error', (e) => errors.push(e))
    h4b.on('voice.filler', (e) => fillerEvents.push(e))
    await h4b.start()
    await flush()
    const v = h4b.get('voice') as VoiceService

    // Output blocked -> skipped cleanly, no error emitted to user.
    blockNext()
    const t1 = h4b.ask('bloqueado')
    await vi.advanceTimersByTimeAsync(100)
    await flush()
    expect(fillerEvents).toContainEqual({ phase: 'skip', moment: 'thinking', reason: 'output-blocked', sound: 'gen' })
    expect(errors).toEqual([])
    expect(v.getState().error).toBeUndefined()
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    plays.at(-1)?.finish()
    await t1

    // Unload('fillers') clears cache -> next turn has no audio until warmed up again.
    await v.unload('fillers')
    fillerEvents.length = 0
    const t2 = h4b.ask('descarregado')
    await vi.advanceTimersByTimeAsync(100)
    expect(fillerEvents).toContainEqual({ phase: 'skip', moment: 'thinking', reason: 'no-audio' })
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    plays.at(-1)?.finish()
    await t2

    // Consent revoked cancels active filler and clears generated cache.
    v.setFillers({
      sounds: { 'pt-BR': [{ id: 'gen', moment: 'thinking', text: 'bom' }] },
      probability: 1,
      thinking: { delayMs: 100 },
    })
    await flush()
    const t3 = h4b.ask('consent')
    await vi.advanceTimersByTimeAsync(100)
    expect(v.getState().filling).toBe(true)
    await h4b.consent.set({ 'voice-cloud': false })
    await flush()
    expect(v.getState().filling).toBe(false)
    ctrl.sendText('Ok.')
    ctrl.finish()
    await flush()
    await t3
  })

  it('webAudioPlayer ramps gain on fade abort and stops immediately on immediate abort', async () => {
    vi.useFakeTimers()
    const linearRampToValueAtTime = vi.fn()
    const setValueAtTime = vi.fn()
    const cancelScheduledValues = vi.fn()
    const stop = vi.fn()
    const disconnect = vi.fn()
    const fakeCtx = {
      state: 'running',
      currentTime: 1,
      destination: {},
      resume: vi.fn().mockResolvedValue(undefined),
      createBuffer: (_channels: number, length: number) => ({ getChannelData: () => new Float32Array(length) }),
      createBufferSource: () => ({
        buffer: null,
        playbackRate: { value: 1 },
        connect: (n: unknown) => n,
        start: vi.fn(),
        stop,
        onended: null,
      }),
      createGain: () => ({
        gain: { value: 1, linearRampToValueAtTime, setValueAtTime, cancelScheduledValues },
        connect: (n: unknown) => n,
        disconnect,
      }),
    } as unknown as AudioContext

    const player = webAudioPlayer({ context: fakeCtx })
    const c1 = new AbortController()
    const p1 = player.play(makeAudio(500), { signal: c1.signal, fadeOutMs: 80 })
    await flush()
    c1.abort('fade')
    expect(linearRampToValueAtTime).toHaveBeenCalledWith(0, 1.08)
    expect(stop).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(80)
    await p1
    expect(stop).toHaveBeenCalledTimes(1)

    // Immediate abort skips the fade ramp and stops right away.
    linearRampToValueAtTime.mockClear()
    stop.mockClear()
    const c2 = new AbortController()
    const p2 = player.play(makeAudio(500), { signal: c2.signal, fadeOutMs: 80 })
    await flush()
    c2.abort('immediate')
    await p2
    expect(linearRampToValueAtTime).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('skips recorded URLs on fetch error or denied fillers.consent without emitting user errors, and cancels opening on fast synthesis', async () => {
    vi.useFakeTimers()
    const { player, plays } = fakePlayer()
    const model = fakeModel('piper', { manualSynth: true })
    const ctrl = controlledTransport()
    const customFetch = vi.fn().mockResolvedValue({ ok: false, status: 404 })
    const errors: unknown[] = []
    const fillerEvents: VoiceFillerEvent[] = []

    const h4b = createH4B({
      consent: { initial: { cdn: false }, channel: false },
      plugins: [
        voice({
          language: 'pt-BR',
          output: 'voice',
          tts: model.provider,
          player,
          fillers: {
            sounds: {
              'pt-BR': [
                { id: 'remote', moment: 'thinking', url: 'https://cdn.example/eee.ogg' },
                { id: 'open', moment: 'opening', audio: makeAudio(300) },
              ],
            },
            consent: 'cdn',
            fetch: customFetch as unknown as typeof fetch,
            probability: 1,
            thinking: { delayMs: 100 },
            opening: { delayMs: 400 },
          },
        }),
      ],
    })
    h4b.provide('transport', ctrl.transport)
    h4b.on('error', (e) => errors.push(e))
    h4b.on('voice.filler', (e) => fillerEvents.push(e))
    await h4b.start()
    await flush()

    // Consent denied: URL was never fetched.
    expect(customFetch).not.toHaveBeenCalled()

    // Grant consent: URL fetches and gets 404 -> load-error event, zero user error.
    await h4b.consent.set({ cdn: true })
    await flush()
    expect(customFetch).toHaveBeenCalledTimes(1)
    expect(fillerEvents).toContainEqual({
      phase: 'load-error',
      sound: 'remote',
      source: 'recorded',
      message: 'Filler audio request failed with 404',
    })
    expect(errors).toEqual([])

    // Fast synthesis (< 400ms) cancels opening with reply-ready.
    const turn = h4b.ask('rápido')
    await vi.advanceTimersByTimeAsync(50)
    ctrl.sendText('Rápido.')
    ctrl.finish()
    await flush()
    await vi.advanceTimersByTimeAsync(100)
    model.pendingSynths.shift()!.resolve(makeAudio(300))
    await flush()

    expect(fillerEvents).toContainEqual({ phase: 'skip', moment: 'opening', reason: 'reply-ready' })
    expect(plays).toHaveLength(1)
    plays[0]!.finish()
    await turn
  })
})
