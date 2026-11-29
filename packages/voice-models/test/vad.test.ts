import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SILERO_VAD_SAMPLE_RATE,
  SILERO_VAD_WINDOW_SAMPLES,
  sileroVad,
  sileroVadModel,
  type OnnxRuntime,
  type OnnxTensor,
} from '../src/index.js'

const bytes = (text: string) => new TextEncoder().encode(text)

function filledFrame(value: number, length = SILERO_VAD_WINDOW_SAMPLES) {
  const frame = new Float32Array(length)
  frame.fill(value)
  return frame
}

function fakeSileroRuntime(probOf: (input: Float32Array) => number) {
  let creates = 0
  let releases = 0
  const seenStates: Float32Array[] = []
  const seenSr: bigint[] = []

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
          inputNames: ['input', 'state', 'sr'],
          outputNames: ['output', 'stateN'],
          run: async (feeds: Record<string, OnnxTensor>) => {
            const input = feeds.input!.data as Float32Array
            const state = feeds.state!.data as Float32Array
            const sr = feeds.sr!.data as BigInt64Array
            seenStates.push(state.slice())
            seenSr.push(sr[0]!)
            const nextState = new Float32Array(state.length)
            nextState.fill((state[0] ?? 0) + 1)
            return {
              output: { data: new Float32Array([probOf(input)]) },
              stateN: { data: nextState },
            }
          },
          release: async () => {
            releases++
          },
        }
      },
    },
  }
  return { ort, seenStates, seenSr, stats: () => ({ creates, releases }) }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('sileroVad', () => {
  it('exposes pinned Silero VAD v5 model metadata by default', () => {
    const model = sileroVadModel()
    expect(model).toEqual({
      huggingFace: 'csukuangfj/vad',
      file: 'silero_vad.onnx',
      revision: 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc',
      bytes: 1807522,
      sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
    })
  })

  it('preserves onsetPaddingMs pre-roll audio and emits speech start and end', async () => {
    // 1 window = 512 samples = 32 ms at 16 kHz.
    // onsetPaddingMs = 64 ms => 2 windows (1024 samples) of pre-roll.
    const { ort, seenSr } = fakeSileroRuntime((input) => (input[0]! >= 0.5 ? 0.9 : 0.1))
    const vad = sileroVad({
      onnx: ort,
      model: bytes('silero-onnx'),
      cache: false,
      onsetPaddingMs: 64,
      minSpeechMs: 64,
      minSilenceMs: 64,
    })

    const starts = vi.fn()
    const segments: { samples: Float32Array; sampleRate: number }[] = []
    const session = await vad.createSession({
      onSpeechStart: starts,
      onSpeechEnd: (segment) => segments.push(segment),
    })

    // 3 silence frames with distinct markers: only the last 2 (64 ms) should be kept in pre-roll
    await session.push(filledFrame(0.01), SILERO_VAD_SAMPLE_RATE)
    await session.push(filledFrame(0.02), SILERO_VAD_SAMPLE_RATE)
    await session.push(filledFrame(0.03), SILERO_VAD_SAMPLE_RATE)
    expect(starts).not.toHaveBeenCalled()

    // 2 speech frames (64 ms)
    await session.push(filledFrame(0.8), SILERO_VAD_SAMPLE_RATE)
    expect(starts).toHaveBeenCalledTimes(1)
    await session.push(filledFrame(0.8), SILERO_VAD_SAMPLE_RATE)

    // 2 silence frames (64 ms >= minSilenceMs)
    await session.push(filledFrame(0.0), SILERO_VAD_SAMPLE_RATE)
    expect(segments).toHaveLength(0)
    await session.push(filledFrame(0.0), SILERO_VAD_SAMPLE_RATE)

    expect(segments).toHaveLength(1)
    expect(segments[0]!.sampleRate).toBe(16000)
    // 2 pre-roll + 2 speech + 2 trailing silence = 6 windows = 3072 samples
    expect(segments[0]!.samples.length).toBe(6 * SILERO_VAD_WINDOW_SAMPLES)
    expect(segments[0]!.samples[0]).toBeCloseTo(0.02, 5)
    expect(segments[0]!.samples[SILERO_VAD_WINDOW_SAMPLES]).toBeCloseTo(0.03, 5)
    expect(segments[0]!.samples[2 * SILERO_VAD_WINDOW_SAMPLES]).toBeCloseTo(0.8, 5)
    expect(seenSr[0]).toBe(16000n)
    await session.close()
  })

  it('discards speech shorter than minSpeechMs and splits segments at maxSpeechMs', async () => {
    const { ort } = fakeSileroRuntime((input) => (input[0]! >= 0.5 ? 0.9 : 0.1))
    const vad = sileroVad({
      onnx: ort,
      model: bytes('silero-onnx'),
      cache: false,
      onsetPaddingMs: 0,
      minSpeechMs: 96,
      minSilenceMs: 32,
      maxSpeechMs: 128,
    })

    const segments: Float32Array[] = []
    const session = await vad.createSession({ onSpeechEnd: (s) => segments.push(s.samples) })

    // Short blip: 1 speech frame (32 ms < 96 ms) + 1 silence frame => discarded
    await session.push(filledFrame(0.9), SILERO_VAD_SAMPLE_RATE)
    await session.push(filledFrame(0.0), SILERO_VAD_SAMPLE_RATE)
    expect(segments).toHaveLength(0)

    // Continuous speech: 4 frames = 128 ms >= maxSpeechMs => emitted without silence
    for (let i = 0; i < 4; i++) await session.push(filledFrame(0.9), SILERO_VAD_SAMPLE_RATE)
    expect(segments).toHaveLength(1)
    expect(segments[0]!.length).toBe(4 * SILERO_VAD_WINDOW_SAMPLES)
    await session.close()
  })

  it('resamples 48 kHz frames, flushes pending speech, and resets ONNX state', async () => {
    const { ort, seenStates } = fakeSileroRuntime((input) => (input[0]! >= 0.5 ? 0.9 : 0.1))
    const vad = sileroVad({
      onnx: ort,
      model: bytes('silero-onnx'),
      cache: false,
      onsetPaddingMs: 0,
      minSpeechMs: 64,
      minSilenceMs: 500,
    })

    const segments: Float32Array[] = []
    const session = await vad.createSession({ onSpeechEnd: (s) => segments.push(s.samples) })

    // 3072 samples at 48 kHz => 1024 samples at 16 kHz => 2 windows (64 ms)
    await session.push(filledFrame(0.9, 3072), 48000)
    expect(seenStates[0]![0]).toBe(0)
    expect(seenStates[1]![0]).toBe(1)

    // Flush emits pending speech without waiting for silence
    await session.flush()
    expect(segments).toHaveLength(1)
    expect(segments[0]!.length).toBe(2 * SILERO_VAD_WINDOW_SAMPLES)

    // Reset zeroes the Silero state tensor
    session.reset()
    await session.push(filledFrame(0.0), SILERO_VAD_SAMPLE_RATE)
    expect(seenStates[2]![0]).toBe(0)
    await session.close()
  })

  it('supports unload() and idleUnloadMs after session close', async () => {
    vi.useFakeTimers()
    const { ort, stats } = fakeSileroRuntime(() => 0.1)
    const vad = sileroVad({
      onnx: ort,
      model: bytes('silero-onnx'),
      cache: false,
      idleUnloadMs: 500,
    })

    const session = await vad.createSession({ onSpeechEnd: () => {} })
    await session.push(filledFrame(0.0), SILERO_VAD_SAMPLE_RATE)
    expect(stats()).toEqual({ creates: 1, releases: 0 })

    // While session is open, idle timer does not unload
    await vi.advanceTimersByTimeAsync(1000)
    expect(stats()).toEqual({ creates: 1, releases: 0 })

    // Once closed, idleUnloadMs releases the ONNX session
    await session.close()
    await vi.advanceTimersByTimeAsync(500)
    expect(stats()).toEqual({ creates: 1, releases: 1 })

    // Next session reloads transparently, and explicit unload() releases immediately
    const second = await vad.createSession({ onSpeechEnd: () => {} })
    await second.push(filledFrame(0.0), SILERO_VAD_SAMPLE_RATE)
    expect(stats()).toEqual({ creates: 2, releases: 1 })
    await second.close()
    await vad.unload!()
    expect(stats()).toEqual({ creates: 2, releases: 2 })
  })
})
