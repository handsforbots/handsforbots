import { afterEach, describe, expect, it, vi } from 'vitest'
import { whisperSTT, type AsrPipeline } from '../src/index.js'
import type { VadSession, VoiceActivityDetector } from '@handsforbots/voice'

type FakeProcessor = {
  onaudioprocess: ((event: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}

function installAudioMocks(sampleRate = 16000) {
  const tracks: { stop: ReturnType<typeof vi.fn> }[] = []
  const processors: FakeProcessor[] = []
  const contexts: { close: ReturnType<typeof vi.fn>; sampleRate: number }[] = []
  const getUserMedia = vi.fn(async () => {
    const track = { stop: vi.fn() }
    tracks.push(track)
    return { getTracks: () => [track] } as unknown as MediaStream
  })

  class FakeAudioContext {
    sampleRate = sampleRate
    destination = {}
    close = vi.fn(async () => {})
    constructor() {
      contexts.push(this)
    }
    createMediaStreamSource = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
    }))
    createScriptProcessor = vi.fn(() => {
      const processor: FakeProcessor = {
        onaudioprocess: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
      processors.push(processor)
      return processor
    })
  }

  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('AudioContext', FakeAudioContext)

  const emitFrame = (samples: Float32Array) => {
    const proc = processors[processors.length - 1]!
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } })
  }

  return { getUserMedia, tracks, processors, contexts, emitFrame }
}

async function waitFor(condition: () => boolean, limit = 50): Promise<void> {
  for (let i = 0; i < limit; i++) {
    if (condition()) return
    await Promise.resolve()
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('whisperSTT', () => {
  it('transcribes speech segments with custom VAD, primary language subtag, and stops on single utterance', async () => {
    const audio = installAudioMocks(16000)
    const calls: [Float32Array, Record<string, unknown> | undefined][] = []
    let vadEnd: ((segment: { samples: Float32Array; sampleRate: number }) => void) | undefined
    const vadUnload = vi.fn()

    const customVad: VoiceActivityDetector = {
      name: 'mock-vad',
      unload: vadUnload,
      createSession(handlers): VadSession {
        vadEnd = handlers.onSpeechEnd
        return {
          push: vi.fn(),
          flush: vi.fn(),
          reset: vi.fn(),
          close: vi.fn(),
        }
      },
    }

    const stt = whisperSTT({
      vad: customVad,
      deviceId: 'mic-1',
      pipeline: async () =>
        (async (samples, opts) => {
          calls.push([samples, opts])
          return { text: ' Olá mundo ' }
        }) as AsrPipeline,
    })

    expect(stt.isSupported()).toBe(true)
    expect(stt.capabilities).toEqual({ partials: false, continuous: true, offline: true, audio: true })
    expect(stt.remote).toBe(false)

    const finals: string[] = []
    const onAudio = vi.fn()
    const onEnd = vi.fn()
    const onError = vi.fn()

    stt.listen({ language: 'pt-BR', continuous: false }, { onFinal: (t) => finals.push(t), onAudio, onError, onEnd })
    await waitFor(() => audio.processors.length > 0)

    expect(audio.getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: 'mic-1' } } })

    const frame = new Float32Array(512).fill(0.2)
    audio.emitFrame(frame)
    expect(onAudio).toHaveBeenCalledTimes(1)

    // Trigger speech segment from VAD
    vadEnd!({ samples: new Float32Array(3200).fill(0.3), sampleRate: 16000 })
    await waitFor(() => onEnd.mock.calls.length > 0)

    expect(finals).toEqual(['Olá mundo'])
    expect(calls[0]![1]).toEqual({ task: 'transcribe', language: 'pt' })
    expect(onError).not.toHaveBeenCalled()
    expect(audio.tracks[0]!.stop).toHaveBeenCalledTimes(1)
  })

  it('works out of the box with the built-in energy VAD in continuous mode and flushes on stop()', async () => {
    const audio = installAudioMocks(16000)
    let count = 0
    const stt = whisperSTT({
      silenceMs: 200,
      language: false,
      pipeline: async () =>
        (async (_samples, opts) => {
          expect(opts).toEqual({ task: 'transcribe' })
          return { text: `utterance-${++count}` }
        }) as AsrPipeline,
    })

    const finals: string[] = []
    const onEnd = vi.fn()
    const session = await stt.listen(
      { language: 'en-US', continuous: true },
      { onFinal: (t) => finals.push(t), onError: vi.fn(), onEnd },
    )
    await waitFor(() => audio.processors.length > 0)

    // Utterance 1: 4000 loud samples (250 ms) + 4000 silent samples (250 ms >= 200 ms)
    audio.emitFrame(new Float32Array(4000).fill(0.5))
    audio.emitFrame(new Float32Array(4000).fill(0.0))
    await waitFor(() => finals.length === 1)
    expect(finals).toEqual(['utterance-1'])
    expect(onEnd).not.toHaveBeenCalled()

    // Utterance 2 without trailing silence, flushed via stop()
    audio.emitFrame(new Float32Array(4000).fill(0.5))
    session.stop()
    await waitFor(() => onEnd.mock.calls.length === 1)
    expect(finals).toEqual(['utterance-1', 'utterance-2'])
  })

  it('discards pending transcription and stops stream immediately on abort()', async () => {
    const audio = installAudioMocks(16000)
    let resolveAsr!: (value: { text: string }) => void
    let vadEnd: ((segment: { samples: Float32Array; sampleRate: number }) => void) | undefined

    const stt = whisperSTT({
      vad: {
        name: 'mock',
        createSession(handlers) {
          vadEnd = handlers.onSpeechEnd
          return { push: () => {}, flush: () => {}, reset: () => {}, close: () => {} }
        },
      },
      pipeline: async () =>
        (() =>
          new Promise<{ text: string }>((resolve) => {
            resolveAsr = resolve
          })) as AsrPipeline,
    })

    const onFinal = vi.fn()
    const onEnd = vi.fn()
    const session = await stt.listen({ language: 'en-US', continuous: true }, { onFinal, onError: vi.fn(), onEnd })
    await waitFor(() => audio.processors.length > 0)

    vadEnd!({ samples: new Float32Array(1600), sampleRate: 16000 })
    await waitFor(() => typeof resolveAsr === 'function')

    session.abort()
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(audio.tracks[0]!.stop).toHaveBeenCalledTimes(1)

    // Resolving after abort must not emit onFinal
    resolveAsr({ text: 'late result' })
    await Promise.resolve()
    await Promise.resolve()
    expect(onFinal).not.toHaveBeenCalled()
  })

  it('unloads pipeline and VAD on unload() and idleUnloadMs', async () => {
    vi.useFakeTimers()
    const audio = installAudioMocks(16000)
    let disposes = 0
    const vadUnload = vi.fn()

    const stt = whisperSTT({
      idleUnloadMs: 600,
      vad: {
        name: 'mock-vad',
        unload: vadUnload,
        createSession: () => ({ push: () => {}, flush: () => {}, reset: () => {}, close: () => {} }),
      },
      pipeline: async () => {
        return Object.assign(
          (async () => ({ text: 'ok' })) as AsrPipeline,
          {
            dispose: async () => {
              disposes++
            },
          },
        )
      },
    })

    const onEnd = vi.fn()
    const session = await stt.listen({ language: 'en-US', continuous: true }, { onFinal: vi.fn(), onError: vi.fn(), onEnd })
    await waitFor(() => audio.processors.length > 0)

    // Active session does not idle-unload
    await vi.advanceTimersByTimeAsync(1000)
    expect(disposes).toBe(0)
    expect(vadUnload).not.toHaveBeenCalled()

    session.stop()
    await waitFor(() => onEnd.mock.calls.length === 1)

    await vi.advanceTimersByTimeAsync(600)
    expect(disposes).toBe(1)
    expect(vadUnload).toHaveBeenCalledTimes(1)
  })
})
