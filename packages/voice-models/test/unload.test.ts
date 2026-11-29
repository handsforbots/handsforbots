import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  kokoroTTS,
  piperTTS,
  serveTTS,
  transformersTTS,
  whisperAligner,
  workerTTS,
  type AsrPipeline,
  type OnnxRuntime,
  type Phonemizer,
  type TtsPipeline,
  type TtsWorker,
  type TtsWorkerScope,
} from '../src/index.js'

const bytes = (text: string) => new TextEncoder().encode(text)

const fakePhonemizer: Phonemizer = {
  name: 'fake',
  phonemize: async (text) => [...text.toLowerCase()],
}

function fakeOnnxRuntime() {
  let creates = 0
  let releases = 0
  const ort: OnnxRuntime = {
    Tensor: class {
      constructor(
        public type: string,
        public data: unknown,
        public dims?: readonly number[],
      ) {}
    } as unknown as OnnxRuntime['Tensor'],
    InferenceSession: {
      create: async () => {
        creates++
        return {
          inputNames: ['input', 'input_lengths', 'scales', 'input_ids', 'style', 'speed'],
          outputNames: ['output'],
          run: async () => ({ output: { data: new Float32Array([0.1, 0.2]) } }),
          release: async () => {
            releases++
          },
        }
      },
    },
  }
  return { ort, stats: () => ({ creates, releases }) }
}

function workerPair() {
  let terminated = 0
  const pageListeners = new Map<string, Set<(event: Event) => void>>()
  const workerListeners = new Set<(event: MessageEvent) => void>()

  const scope: TtsWorkerScope = {
    postMessage(data) {
      queueMicrotask(() => {
        for (const l of pageListeners.get('message') ?? []) l({ data } as MessageEvent)
      })
    },
    addEventListener(_type, listener) {
      workerListeners.add(listener)
    },
  }

  const worker: TtsWorker = {
    postMessage(data) {
      queueMicrotask(() => {
        for (const l of workerListeners) l({ data } as MessageEvent)
      })
    },
    addEventListener(type, listener) {
      let set = pageListeners.get(type)
      if (!set) {
        set = new Set()
        pageListeners.set(type, set)
      }
      set.add(listener)
    },
    terminate() {
      terminated++
    },
  }

  return { scope, worker, terminated: () => terminated }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('unload() and idleUnloadMs across model providers', () => {
  it('unloads and idles piperTTS, then reloads lazily on next synthesize', async () => {
    vi.useFakeTimers()
    const { ort, stats } = fakeOnnxRuntime()
    const config = bytes(
      JSON.stringify({
        audio: { sample_rate: 22050 },
        phoneme_id_map: { _: [0], '^': [1], $: [2], a: [3] },
      }),
    )
    const tts = piperTTS({
      model: bytes('onnx'),
      config,
      phonemizer: fakePhonemizer,
      runtime: ort,
      cache: false,
      idleUnloadMs: 1000,
    })

    await tts.synthesize!('a', { language: 'en-US' })
    expect(stats()).toEqual({ creates: 1, releases: 0 })
    expect(tts.config?.audio.sample_rate).toBe(22050)

    await vi.advanceTimersByTimeAsync(1000)
    expect(stats()).toEqual({ creates: 1, releases: 1 })
    expect(tts.config).toBeUndefined()

    // Reloads transparently on next synthesize and supports explicit unload()
    await tts.synthesize!('a', { language: 'en-US' })
    expect(stats()).toEqual({ creates: 2, releases: 1 })
    await tts.unload!()
    expect(stats()).toEqual({ creates: 2, releases: 2 })
  })

  it('unloads and idles kokoroTTS, then reloads lazily', async () => {
    vi.useFakeTimers()
    const { ort, stats } = fakeOnnxRuntime()
    const style = new Float32Array(256 * 2)
    const tts = kokoroTTS({
      model: bytes('onnx'),
      tokenizer: bytes(JSON.stringify({ model: { vocab: { a: 5 } } })),
      voices: { pf_dora: new Uint8Array(style.buffer) },
      phonemizer: fakePhonemizer,
      runtime: ort,
      cache: false,
      idleUnloadMs: 500,
    })

    await tts.synthesize!('a', { language: 'pt-BR' })
    expect(stats()).toEqual({ creates: 1, releases: 0 })

    await vi.advanceTimersByTimeAsync(500)
    expect(stats()).toEqual({ creates: 1, releases: 1 })

    await tts.synthesize!('a', { language: 'pt-BR' })
    expect(stats()).toEqual({ creates: 2, releases: 1 })
    await tts.unload!()
    expect(stats()).toEqual({ creates: 2, releases: 2 })
  })

  it('unloads and idles transformersTTS and calls pipeline.dispose()', async () => {
    vi.useFakeTimers()
    let creates = 0
    let disposes = 0
    const tts = transformersTTS({
      name: 'mms',
      idleUnloadMs: 400,
      pipeline: async () => {
        creates++
        return Object.assign(
          (async () => ({ audio: new Float32Array([0.5]), sampling_rate: 16000 })) as TtsPipeline,
          {
            dispose: async () => {
              disposes++
            },
          },
        )
      },
    })

    await tts.synthesize!('hi', { language: 'en-US' })
    expect({ creates, disposes }).toEqual({ creates: 1, disposes: 0 })

    await vi.advanceTimersByTimeAsync(400)
    expect({ creates, disposes }).toEqual({ creates: 1, disposes: 1 })

    await tts.synthesize!('hi', { language: 'en-US' })
    expect({ creates, disposes }).toEqual({ creates: 2, disposes: 1 })
    await tts.unload!()
    expect({ creates, disposes }).toEqual({ creates: 2, disposes: 2 })
  })

  it('unloads and idles whisperAligner and calls pipeline.dispose()', async () => {
    vi.useFakeTimers()
    let creates = 0
    let disposes = 0
    const aligner = whisperAligner({
      idleUnloadMs: 300,
      pipeline: async () => {
        creates++
        return Object.assign(
          (async () => ({ text: 'hi', chunks: [{ text: 'hi', timestamp: [0, 0.2] }] })) as AsrPipeline,
          {
            dispose: async () => {
              disposes++
            },
          },
        )
      },
    })

    const audio = { samples: new Float32Array(1600), sampleRate: 16000 }
    await aligner.align(audio, 'hi', { language: 'en-US', signal: new AbortController().signal })
    expect({ creates, disposes }).toEqual({ creates: 1, disposes: 0 })

    await vi.advanceTimersByTimeAsync(300)
    expect({ creates, disposes }).toEqual({ creates: 1, disposes: 1 })

    await aligner.align(audio, 'hi', { language: 'en-US', signal: new AbortController().signal })
    expect({ creates, disposes }).toEqual({ creates: 2, disposes: 1 })
    await aligner.unload!()
    expect({ creates, disposes }).toEqual({ creates: 2, disposes: 2 })
  })

  it('unloads and idles workerTTS by terminating the worker and restarting lazily', async () => {
    vi.useFakeTimers()
    let spawns = 0
    let terminatedTotal = 0
    const tts = workerTTS({
      idleUnloadMs: 250,
      worker: () => {
        spawns++
        const pair = workerPair()
        serveTTS(
          {
            name: 'inner',
            isSupported: () => true,
            synthesize: async () => ({ samples: new Float32Array([0.1, 0.2]), sampleRate: 16000 }),
          },
          pair.scope,
        )
        const originalTerminate = pair.worker.terminate
        pair.worker.terminate = () => {
          terminatedTotal++
          originalTerminate()
        }
        return pair.worker
      },
    })

    await tts.synthesize!('hello', { language: 'en-US' })
    expect({ spawns, terminatedTotal }).toEqual({ spawns: 1, terminatedTotal: 0 })

    await vi.advanceTimersByTimeAsync(250)
    expect({ spawns, terminatedTotal }).toEqual({ spawns: 1, terminatedTotal: 1 })

    await tts.synthesize!('again', { language: 'en-US' })
    expect({ spawns, terminatedTotal }).toEqual({ spawns: 2, terminatedTotal: 1 })

    await tts.unload!()
    expect({ spawns, terminatedTotal }).toEqual({ spawns: 2, terminatedTotal: 2 })
  })
})
