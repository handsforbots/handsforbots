// @vitest-environment jsdom
import { createH4B } from '@handsforbots/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyDeviceTier,
  httpSTT,
  httpTTS,
  matchesDevice,
  openMicrophone,
  readDeviceCapabilities,
  resampleToWav,
  selectByDevice,
  SpeechError,
  voice,
  webAudioPlayer,
  type AudioPlayer,
  type SpeechAudioStream,
  type SpeechToText,
  type TextToSpeech,
  type VadSession,
  type VoiceActivityDetector,
  type WordAligner,
} from '../src/index.js'

function createFakeStreamAudioContext() {
  const scheduled: {
    startAt: number
    samples: Float32Array
    sampleRate: number
    playbackRate: number
    gain: number
    stopped: boolean
    finish: () => void
  }[] = []

  const ctx = {
    state: 'running' as AudioContextState,
    currentTime: 1,
    destination: { kind: 'destination' },
    resume: vi.fn(async () => {
      ctx.state = 'running'
    }),
    createBuffer: vi.fn((_channels: number, length: number, sampleRate: number) => {
      const data = new Float32Array(length)
      return {
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: () => data,
      }
    }),
    createGain: vi.fn(() => {
      const gainNode = {
        gain: { value: 1 },
        connect: vi.fn(() => gainNode),
        disconnect: vi.fn(),
      }
      return gainNode
    }),
    createBufferSource: vi.fn(() => {
      let connectedGain: { gain: { value: number } } | undefined
      const source = {
        buffer: undefined as { getChannelData: () => Float32Array; sampleRate: number } | undefined,
        playbackRate: { value: 1 },
        onended: null as (() => void) | null,
        connect: vi.fn((target: { gain: { value: number } }) => {
          connectedGain = target
          return target
        }),
        start: vi.fn((when = 0) => {
          const entry = {
            startAt: when,
            samples: source.buffer!.getChannelData().slice(),
            sampleRate: source.buffer!.sampleRate,
            playbackRate: source.playbackRate.value,
            gain: connectedGain?.gain.value ?? 1,
            stopped: false,
            finish: () => source.onended?.(),
          }
          scheduled.push(entry)
        }),
        stop: vi.fn(() => {
          const last = scheduled.find((s) => !s.stopped)
          if (last) last.stopped = true
        }),
      }
      return source
    }),
  }

  return { ctx: ctx as unknown as AudioContext, raw: ctx, scheduled }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('capabilities re-export from @handsforbots/voice', () => {
  it('re-exports device capability helpers from @handsforbots/core', () => {
    const device = readDeviceCapabilities({ mobile: true, memoryGb: 4, cores: 4, webGpu: false })
    expect(classifyDeviceTier(device)).toBe('low')
    expect(matchesDevice(device, { allowMobile: false })).toBe(false)
    expect(selectByDevice([{ provider: 'heavy', require: { minTier: 'high' } }, 'fallback'], device)).toEqual([
      'fallback',
    ])
  })
})

describe('webAudioPlayer.playStream', () => {
  it('schedules Float32, Int16, and split-byte pcm-s16le Uint8Array chunks back-to-back', async () => {
    const { ctx, raw, scheduled } = createFakeStreamAudioContext()
    const player = webAudioPlayer({ context: ctx })

    // Encode two Int16 samples [16384 (~0.5), -16384 (-0.5)] into 4 little-endian bytes,
    // then split across chunks at an odd byte boundary (1 byte + 3 bytes).
    const pcmBytes = new Uint8Array(4)
    const view = new DataView(pcmBytes.buffer)
    view.setInt16(0, 16384, true)
    view.setInt16(2, -16384, true)

    async function* chunks(): AsyncGenerator<Float32Array | Int16Array | Uint8Array> {
      yield pcmBytes.subarray(0, 1) // odd trailing byte carried over
      yield pcmBytes.subarray(1) // completes 2 samples
      yield new Int16Array([8192, -8192]) // 2 samples
      yield new Float32Array([0.1, -0.1]) // 2 samples
    }

    let clock: (() => number) | undefined
    const done = player.playStream!(chunks(), {
      sampleRate: 1000,
      onStart: (c) => {
        clock = c
      },
    })

    await vi.waitUntil(() => scheduled.length === 3)
    expect(scheduled[0]!.samples[0]).toBeCloseTo(0.5, 4)
    expect(scheduled[0]!.samples[1]).toBeCloseTo(-0.5, 4)
    expect(scheduled[1]!.samples[0]).toBeCloseTo(0.25, 4)
    expect(scheduled[2]!.samples[0]).toBeCloseTo(0.1, 4)

    // First chunk scheduled at currentTime + 0.03 (1.03); each chunk is 2 samples @ 1000Hz = 0.002s
    expect(scheduled[0]!.startAt).toBeCloseTo(1.03, 5)
    expect(scheduled[1]!.startAt).toBeCloseTo(1.032, 5)
    expect(scheduled[2]!.startAt).toBeCloseTo(1.034, 5)

    // Clock measures elapsed time since firstStart
    expect(clock).toBeDefined()
    raw.currentTime = 1.53
    expect(clock!()).toBeCloseTo(0.5, 4)

    for (const s of scheduled) s.finish()
    await done
  })

  it('uses the post-effects playbackRate for stream chunk scheduling and reports it to onStart', async () => {
    const { ctx, scheduled } = createFakeStreamAudioContext()
    const player = webAudioPlayer({ context: ctx })

    async function* chunks(): AsyncGenerator<Float32Array> {
      yield new Float32Array([0.1, 0.2, 0.3, 0.4]) // 4 samples @ 1000Hz = 0.004s at 1x, 0.002s at 2x
      yield new Float32Array([0.5, 0.6, 0.7, 0.8])
    }

    let reportedRate: number | undefined
    const done = player.playStream!(chunks(), {
      sampleRate: 1000,
      playbackRate: 1,
      effects: {
        name: 'double',
        connect: (_, source) => {
          source.playbackRate.value *= 2
          return { output: source }
        },
      },
      onStart: (_clock, rate) => {
        reportedRate = rate
      },
    })

    await vi.waitUntil(() => scheduled.length === 2)
    expect(reportedRate).toBeCloseTo(2, 5)
    expect(scheduled[0]!.playbackRate).toBeCloseTo(2, 5)
    expect(scheduled[0]!.startAt).toBeCloseTo(1.03, 5)
    // 4 samples / 1000Hz / 2x = 0.002s (not 0.004s)
    expect(scheduled[1]!.startAt).toBeCloseTo(1.032, 5)

    for (const s of scheduled) s.finish()
    await done
  })

  it('reports the post-effects playbackRate in webAudioPlayer.play onStart', async () => {
    const { ctx, scheduled } = createFakeStreamAudioContext()
    const player = webAudioPlayer({ context: ctx })

    let reportedRate: number | undefined
    const done = player.play(
      { samples: new Float32Array([0.1, 0.2]), sampleRate: 1000 },
      {
        playbackRate: 2,
        effects: {
          name: 'varispeed',
          connect: (_, source) => {
            source.playbackRate.value *= 1.2
            return { output: source }
          },
        },
        onStart: (_clock, rate) => {
          reportedRate = rate
        },
      },
    )

    await vi.waitUntil(() => scheduled.length === 1)
    expect(scheduled[0]!.playbackRate).toBeCloseTo(2.4, 5)
    expect(reportedRate).toBeCloseTo(2.4, 5)
    scheduled[0]!.finish()
    await done
  })

  it('stops all scheduled sources immediately on signal abort', async () => {
    const { ctx, scheduled } = createFakeStreamAudioContext()
    const player = webAudioPlayer({ context: ctx })
    const controller = new AbortController()

    let releaseSecond: (() => void) | undefined
    async function* slowChunks(): AsyncGenerator<Float32Array> {
      yield new Float32Array([0.2, 0.2])
      await new Promise<void>((resolve) => {
        releaseSecond = resolve
      })
      yield new Float32Array([0.3, 0.3])
    }

    const done = player.playStream!(slowChunks(), { sampleRate: 16000, signal: controller.signal })
    await vi.waitUntil(() => scheduled.length === 1)

    controller.abort()
    await done
    expect(scheduled[0]!.stopped).toBe(true)
    releaseSecond?.()
  })

  it('throws output-blocked when the AudioContext cannot resume', async () => {
    const { ctx, raw } = createFakeStreamAudioContext()
    raw.state = 'suspended'
    raw.resume.mockImplementation(async () => {})
    const player = webAudioPlayer({ context: ctx, resumeTimeout: 10 })

    async function* one(): AsyncGenerator<Float32Array> {
      yield new Float32Array([0.1])
    }

    await expect(player.playStream!(one(), { sampleRate: 16000 })).rejects.toMatchObject({
      code: 'output-blocked',
      stage: 'speak',
    })
  })
})

describe('httpTTS streaming', () => {
  it('exposes synthesizeStream when stream option is set and yields Uint8Array chunks', async () => {
    const part1 = new Uint8Array([1, 2, 3])
    const part2 = new Uint8Array([4, 5, 6])
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(part1)
        controller.enqueue(part2)
        controller.close()
      },
    })
    const mockFetch = vi.fn(async () => new Response(body, { status: 200 }))
    const tts = httpTTS({
      url: '/tts',
      fetch: mockFetch as unknown as typeof fetch,
      stream: { encoding: 'pcm-s16le', sampleRate: 24000 },
    })

    expect(tts.synthesizeStream).toBeTypeOf('function')
    const result = await tts.synthesizeStream!('Hello', { language: 'en-US' })
    expect(result.sampleRate).toBe(24000)

    const received: (Float32Array | Int16Array | Uint8Array)[] = []
    for await (const chunk of result.stream) received.push(chunk)
    expect(received).toEqual([part1, part2])
  })

  it('honors AbortSignal while reading streamed chunks', async () => {
    const controller = new AbortController()
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2]))
      },
      cancel() {
        cancelled = true
      },
    })
    const mockFetch = vi.fn(async () => new Response(body, { status: 200 }))
    const tts = httpTTS({
      url: '/tts',
      fetch: mockFetch as unknown as typeof fetch,
      stream: { encoding: 'pcm-s16le', sampleRate: 16000 },
    })

    const result = await tts.synthesizeStream!('Hello', { language: 'en-US', signal: controller.signal })
    const received: (Float32Array | Int16Array | Uint8Array)[] = []
    for await (const chunk of result.stream) {
      received.push(chunk)
      controller.abort()
    }
    expect(received).toHaveLength(1)
    expect(cancelled).toBe(true)
  })
})

describe('openMicrophone and resampleToWav', () => {
  it('throws SpeechError(aborted) before calling getUserMedia when signal is already aborted', async () => {
    const getUserMedia = vi.fn()
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
    const controller = new AbortController()
    controller.abort()

    await expect(openMicrophone({ signal: controller.signal })).rejects.toMatchObject({
      code: 'aborted',
    })
    expect(getUserMedia).not.toHaveBeenCalled()
  })

  it('passes exact deviceId constraint and closes tracks on late abort after permission resolves', async () => {
    const trackStop = vi.fn()
    let resolveMedia: ((stream: MediaStream) => void) | undefined
    const getUserMedia = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveMedia = resolve
        }),
    )
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })

    const controller = new AbortController()
    const promise = openMicrophone({ deviceId: 'mic-42', signal: controller.signal })
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: expect.objectContaining({ deviceId: { exact: 'mic-42' } }),
      video: false,
    })

    controller.abort()
    resolveMedia!({ getTracks: () => [{ stop: trackStop }] } as unknown as MediaStream)

    await expect(promise).rejects.toMatchObject({ code: 'aborted' })
    expect(trackStop).toHaveBeenCalledTimes(1)
  })

  it('maps NotFoundError and OverconstrainedError to audio-capture', async () => {
    for (const errName of ['NotFoundError', 'OverconstrainedError']) {
      vi.stubGlobal('navigator', {
        mediaDevices: {
          getUserMedia: vi.fn(async () => {
            const err = new Error('missing mic')
            err.name = errName
            throw err
          }),
        },
      })
      await expect(openMicrophone({ deviceId: 'bad-id' })).rejects.toMatchObject({ code: 'audio-capture' })
    }
  })

  it('resamples audio to mono 16kHz WAV with resampleToWav', async () => {
    const close = vi.fn(async () => {})
    vi.stubGlobal(
      'AudioContext',
      class {
        decodeAudioData = vi.fn(async () => ({ duration: 0.5, sampleRate: 48000, length: 24000 }))
        close = close
      },
    )
    let offlineArgs: number[] = []
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        destination = {}
        constructor(channels: number, length: number, sampleRate: number) {
          offlineArgs = [channels, length, sampleRate]
        }
        createBufferSource = () => ({ buffer: null, connect: vi.fn(), start: vi.fn() })
        startRendering = vi.fn(async () => ({
          getChannelData: () => new Float32Array(offlineArgs[1]!),
        }))
      },
    )

    const wav = await resampleToWav(new ArrayBuffer(16), { sampleRate: 16000, maxDurationSeconds: 0.25 })
    expect(offlineArgs).toEqual([1, 4000, 16000])
    expect(wav.type).toBe('audio/wav')
    expect(wav.size).toBe(44 + 4000 * 2)
    expect(close).toHaveBeenCalledTimes(1)
  })
})

describe('httpSTT with pluggable VAD', () => {
  it('sets capabilities.audio, feeds Float32 frames, uploads WAV on speech end, and forwards unload', async () => {
    const trackStop = vi.fn()
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: trackStop }] })),
      },
    })

    const nodes: { port: { onmessage: ((event: MessageEvent<Float32Array>) => void) | null }; disconnect: ReturnType<typeof vi.fn> }[] = []
    vi.stubGlobal(
      'AudioWorkletNode',
      class {
        port = { onmessage: null as ((event: MessageEvent<Float32Array>) => void) | null }
        disconnect = vi.fn()
        constructor() {
          nodes.push(this)
        }
      },
    )
    vi.stubGlobal(
      'AudioContext',
      class {
        state = 'running'
        sampleRate = 16000
        audioWorklet = { addModule: vi.fn(async () => {}) }
        createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
        close = vi.fn(async () => {})
      },
    )
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:vad-worklet')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    let vadHandlers: { onSpeechEnd: (seg: { samples: Float32Array; sampleRate: number }) => void } | undefined
    const push = vi.fn()
    const flush = vi.fn()
    const close = vi.fn()
    const unload = vi.fn()
    const vad: VoiceActivityDetector = {
      name: 'test-vad',
      unload,
      createSession(handlers) {
        vadHandlers = handlers
        const session: VadSession = { push, flush, reset: vi.fn(), close }
        return session
      },
    }

    let uploadedForm: FormData | undefined
    const mockFetch = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      uploadedForm = init?.body as FormData
      return new Response(JSON.stringify({ text: 'hello world', confidence: 0.95 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const stt = httpSTT({ url: '/stt', vad, fetch: mockFetch as unknown as typeof fetch })
    expect(stt.capabilities.audio).toBe(true)

    const onAudio = vi.fn()
    const onFinal = vi.fn()
    const onEnd = vi.fn()
    const session = await stt.listen({ language: 'en-US', continuous: true }, { onAudio, onFinal, onError: vi.fn(), onEnd })

    const frame = new Float32Array([0.1, -0.1, 0.2])
    nodes[0]!.port.onmessage?.({ data: frame } as MessageEvent<Float32Array>)
    expect(onAudio).toHaveBeenCalledWith(frame, 16000)
    expect(push).toHaveBeenCalledWith(frame, 16000)

    vadHandlers!.onSpeechEnd({ samples: new Float32Array([0.5, -0.5]), sampleRate: 16000 })
    await vi.waitUntil(() => onFinal.mock.calls.length === 1)
    expect(onFinal).toHaveBeenCalledWith('hello world', { confidence: 0.95 })
    const file = uploadedForm!.get('audio') as Blob
    expect(file.type).toBe('audio/wav')

    session.stop()
    await vi.waitUntil(() => onEnd.mock.calls.length === 1)
    expect(flush).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(trackStop).toHaveBeenCalledTimes(1)

    await stt.unload?.()
    expect(unload).toHaveBeenCalledTimes(1)
  })
})

describe('voice service: streaming TTS, unload(), and setProviders()', () => {
  it('uses synthesizeStream + playStream when both are available, and falls back to synthesize otherwise', async () => {
    const playStream = vi.fn(async (stream: AsyncIterable<Float32Array | Int16Array | Uint8Array>) => {
      for await (const _ of stream) {
        // drain
      }
    })
    const play = vi.fn(async () => {})
    const player: AudioPlayer = {
      isSupported: () => true,
      unlock: vi.fn(),
      play,
      playStream,
      stop: vi.fn(),
    }

    const streamTts: TextToSpeech = {
      name: 'stream-tts',
      isSupported: () => true,
      async synthesizeStream(): Promise<SpeechAudioStream> {
        return {
          sampleRate: 24000,
          stream: (async function* () {
            yield new Float32Array([0.1, 0.2])
          })(),
        }
      },
      async synthesize() {
        return { samples: new Float32Array([0.1]), sampleRate: 24000 }
      },
    }

    const app = createH4B({ plugins: [voice({ tts: streamTts, player })] })
    await app.start()
    const svc = app.get('voice')!
    await svc.speak('Hello streaming.')

    expect(playStream).toHaveBeenCalledTimes(1)
    expect(play).not.toHaveBeenCalled()
    await app.stop()

    // Without playStream on player, falls back to synthesize + play
    const plainPlayer: AudioPlayer = {
      isSupported: () => true,
      unlock: vi.fn(),
      play: vi.fn(async () => {}),
      stop: vi.fn(),
    }
    const app2 = createH4B({ plugins: [voice({ tts: streamTts, player: plainPlayer })] })
    await app2.start()
    await app2.get('voice')!.speak('Fallback to buffered.')
    expect(plainPlayer.play).toHaveBeenCalledTimes(1)
    await app2.stop()
  })

  it('unload() stops active roles, calls provider.unload(), and resets ttsStatus for reload', async () => {
    const sttAbort = vi.fn()
    const sttUnload = vi.fn()
    const stt: SpeechToText = {
      name: 'local-stt',
      capabilities: { continuous: true },
      isSupported: () => true,
      listen: () => ({ stop: vi.fn(), abort: sttAbort }),
      unload: sttUnload,
    }

    const ttsLoad = vi.fn(async () => {})
    const ttsUnload = vi.fn()
    const tts: TextToSpeech = {
      name: 'local-tts',
      size: 1000,
      isSupported: () => true,
      load: ttsLoad,
      unload: ttsUnload,
      speak: async () => {},
    }

    const alignUnload = vi.fn()
    const aligner: WordAligner = {
      name: 'local-align',
      align: async () => undefined,
      unload: alignUnload,
    }

    const app = createH4B({
      plugins: [voice({ stt, tts, align: aligner, load: { start: 'manual' } })],
    })
    await app.start()
    const svc = app.get('voice')!

    expect(await svc.loadSpeech('local-tts')).toBe(true)
    expect(svc.getState().ttsStatus['local-tts']?.state).toBe('ready')
    expect(ttsLoad).toHaveBeenCalledTimes(1)

    await svc.listen()
    expect(svc.getState().listening).toBe(true)

    // Targeted unload by name: only unloads local-tts
    await svc.unload('local-tts')
    expect(ttsUnload).toHaveBeenCalledTimes(1)
    expect(sttUnload).not.toHaveBeenCalled()
    expect(alignUnload).not.toHaveBeenCalled()
    expect(svc.getState().ttsStatus['local-tts']?.state).toBe('unloaded')
    expect(svc.getState().listening).toBe(true)

    // Reload works after unload
    expect(await svc.loadSpeech('local-tts')).toBe(true)
    expect(ttsLoad).toHaveBeenCalledTimes(2)
    expect(svc.getState().ttsStatus['local-tts']?.state).toBe('ready')

    // Unload all stops listening and unloads STT, TTS, and aligner
    await svc.unload()
    expect(sttAbort).toHaveBeenCalledTimes(1)
    expect(svc.getState().listening).toBe(false)
    expect(sttUnload).toHaveBeenCalledTimes(1)
    expect(ttsUnload).toHaveBeenCalledTimes(2)
    expect(alignUnload).toHaveBeenCalledTimes(1)
    expect(svc.getState().ttsStatus['local-tts']?.state).toBe('unloaded')

    await app.stop()
  })

  it('setProviders() swaps or disables STT, TTS, and aligner and unloads replaced providers', async () => {
    const stt1Unload = vi.fn()
    const stt1: SpeechToText = {
      name: 'stt-1',
      capabilities: {},
      isSupported: () => true,
      listen: () => ({ stop: vi.fn(), abort: vi.fn() }),
      unload: stt1Unload,
    }
    const stt2: SpeechToText = {
      name: 'stt-2',
      capabilities: {},
      isSupported: () => true,
      listen: () => ({ stop: vi.fn(), abort: vi.fn() }),
    }

    const tts1Unload = vi.fn()
    const tts1: TextToSpeech = {
      name: 'tts-1',
      isSupported: () => true,
      speak: async () => {},
      unload: tts1Unload,
    }
    const tts2: TextToSpeech = {
      name: 'tts-2',
      isSupported: () => true,
      speak: async () => {},
    }

    const align1Unload = vi.fn()
    const align1: WordAligner = {
      name: 'align-1',
      align: async () => undefined,
      unload: align1Unload,
    }

    const app = createH4B({ plugins: [voice({ stt: stt1, tts: tts1, align: align1 })] })
    await app.start()
    const svc = app.get('voice')!

    expect(svc.getState().stt).toBe('stt-1')
    expect(svc.getState().tts).toBe('tts-1')

    await svc.setProviders({ stt: stt2, tts: tts2, align: false })
    expect(stt1Unload).toHaveBeenCalledTimes(1)
    expect(tts1Unload).toHaveBeenCalledTimes(1)
    expect(align1Unload).toHaveBeenCalledTimes(1)
    expect(svc.getState().stt).toBe('stt-2')
    expect(svc.getState().tts).toBe('tts-2')
    expect(svc.getState().supported).toEqual({ stt: true, tts: true })

    // Disabling STT and TTS with false
    await svc.setProviders({ stt: false, tts: false })
    expect(svc.getState().stt).toBeUndefined()
    expect(svc.getState().tts).toBeUndefined()
    expect(svc.getState().supported).toEqual({ stt: false, tts: false })

    await app.stop()
  })
})
