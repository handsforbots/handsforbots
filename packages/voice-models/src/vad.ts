import type { LoadProgress, VadSession, VoiceActivityDetector } from '@handsforbots/voice'
import { resample } from './aligner.js'
import { defaultCache, fetchModel, huggingFace, sourceUrl, type HuggingFaceFile, type ModelCache, type ModelSource } from './fetch.js'
import { concatAudio, createIdleUnloader, float32, int64, loadRuntime, type OnnxRuntime, type OnnxSession, type RuntimeSource } from './onnx.js'

/** Input sample rate expected by Silero VAD v5. */
export const SILERO_VAD_SAMPLE_RATE = 16000

/** Window size (samples at 16 kHz, 32 ms) processed per Silero VAD v5 step. */
export const SILERO_VAD_WINDOW_SAMPLES = 512

const SILERO_STATE_SIZE = 2 * 1 * 128
const DEFAULT_REVISION = 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc'
const DEFAULT_BYTES = 1807522
const DEFAULT_SHA256 = 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28'

/** Default Silero VAD v5 ONNX model pinned by commit, byte length and SHA-256. */
export function sileroVadModel(
  options: { revision?: string; endpoint?: string; endpoints?: string[]; sha256?: string; bytes?: number } = {},
): HuggingFaceFile {
  return huggingFace('csukuangfj/vad', 'silero_vad.onnx', {
    revision: options.revision ?? DEFAULT_REVISION,
    ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}),
    ...(options.endpoints !== undefined ? { endpoints: options.endpoints } : {}),
    bytes: options.bytes ?? DEFAULT_BYTES,
    sha256: options.sha256 ?? DEFAULT_SHA256,
  })
}

export type SileroVadOptions = {
  /** Detector name. Default `'silero-vad'`. */
  name?: string
  /** ONNX Runtime (`onnxruntime-web`) or lazy loader `() => import('onnxruntime-web')`. */
  onnx: RuntimeSource
  /** Silero VAD v5 `.onnx` model. Defaults to `sileroVadModel()`. */
  model?: ModelSource
  /** Passed to `InferenceSession.create` (e.g. `{ executionProviders: ['wasm'] }`). */
  sessionOptions?: Record<string, unknown>
  cache?: ModelCache | false
  fetch?: typeof fetch
  /** Speech probability threshold (0–1). Default `0.5`. */
  threshold?: number
  /** Minimum voiced duration (ms) for a segment to be emitted. Default `250`. */
  minSpeechMs?: number
  /** Trailing silence duration (ms) that closes a speech segment. Default `500`. */
  minSilenceMs?: number
  /** Maximum segment duration (ms) before emitting and resetting. Default `30000`. */
  maxSpeechMs?: number
  /** Pre-speech audio (ms) kept in a rolling buffer and prepended on speech onset. Default `300`. */
  onsetPaddingMs?: number
  /** Expected model size in bytes, for download progress UIs. Default `1807522`. */
  size?: number
  /** Release the loaded ONNX session after this many milliseconds of inactivity. */
  idleUnloadMs?: number
}

type Loaded = { ort: OnnxRuntime; session: OnnxSession }

/**
 * Silero VAD v5 running locally via ONNX Runtime Web.
 * Resamples incoming frames to 16 kHz, preserves pre-speech onset padding so
 * initial syllables are not clipped, and emits complete speech segments.
 */
export function sileroVad(options: SileroVadOptions): VoiceActivityDetector {
  const modelSource = options.model ?? sileroVadModel()
  const threshold = options.threshold ?? 0.5
  const minSpeechMs = options.minSpeechMs ?? 250
  const minSilenceMs = options.minSilenceMs ?? 500
  const maxSpeechMs = options.maxSpeechMs ?? 30000
  const onsetPaddingMs = Math.max(0, options.onsetPaddingMs ?? 300)
  const onsetPaddingSamples = Math.round((onsetPaddingMs / 1000) * SILERO_VAD_SAMPLE_RATE)
  const chunkMs = (SILERO_VAD_WINDOW_SAMPLES / SILERO_VAD_SAMPLE_RATE) * 1000

  let loaded: Promise<Loaded> | undefined

  const unload = async () => {
    idle.cancel()
    const pending = loaded
    loaded = undefined
    if (!pending) return
    const resolved = await pending.catch(() => undefined)
    await resolved?.session.release?.()
  }

  const idle = createIdleUnloader(options.idleUnloadMs, unload)

  const load = (onProgress: (progress: LoadProgress) => void = () => {}, signal?: AbortSignal) => {
    idle.cancel()
    loaded ??= (async () => {
      const [ort, bytes] = await Promise.all([
        loadRuntime(options.onnx),
        fetchModel(modelSource, { onProgress, signal, cache: options.cache, fetch: options.fetch }),
      ])
      let session: OnnxSession
      try {
        session = await ort.InferenceSession.create(bytes, options.sessionOptions)
      } catch (error) {
        const url = sourceUrl(modelSource)
        if (url) await defaultCache(options.cache)?.delete?.(url).catch(() => {})
        throw error
      }
      return { ort, session }
    })().catch((error) => {
      loaded = undefined
      throw error
    })
    return loaded
  }

  return {
    name: options.name ?? 'silero-vad',
    size: options.size ?? DEFAULT_BYTES,
    isSupported: () => typeof WebAssembly === 'object',
    load: async (onProgress, signal) => void (await load(onProgress, signal)),
    unload,
    createSession(handlers): VadSession {
      idle.begin()

      let state = new Float32Array(SILERO_STATE_SIZE)
      let pending = new Float32Array(0)
      let preRoll: Float32Array[] = []
      let preRollLength = 0
      let speechChunks: Float32Array[] = []
      let speaking = false
      let speechMs = 0
      let silenceMs = 0
      let segmentMs = 0
      let closed = false
      let queue: Promise<void> = Promise.resolve()

      const clearSpeech = () => {
        speaking = false
        speechChunks = []
        speechMs = 0
        silenceMs = 0
        segmentMs = 0
      }

      const pushPreRoll = (chunk: Float32Array) => {
        if (onsetPaddingSamples <= 0) return
        preRoll.push(chunk.slice())
        preRollLength += chunk.length
        while (preRollLength > onsetPaddingSamples && preRoll.length > 0) {
          const excess = preRollLength - onsetPaddingSamples
          const first = preRoll[0]!
          if (first.length <= excess) {
            preRoll.shift()
            preRollLength -= first.length
          } else {
            preRoll[0] = first.subarray(excess)
            preRollLength -= excess
          }
        }
      }

      const emitSegment = () => {
        if (!speechChunks.length) return
        const samples = concatAudio(speechChunks)
        clearSpeech()
        handlers.onSpeechEnd({ samples, sampleRate: SILERO_VAD_SAMPLE_RATE })
      }

      const step = async (window: Float32Array, runtime: Loaded) => {
        const { ort, session } = runtime
        const out = await session.run({
          input: float32(ort, window, [1, SILERO_VAD_WINDOW_SAMPLES]),
          state: float32(ort, state, [2, 1, 128]),
          sr: int64(ort, [SILERO_VAD_SAMPLE_RATE], [1]),
        })
        const probTensor = out.output ?? out[session.outputNames[0]!]
        const prob = Number((probTensor?.data as ArrayLike<number> | undefined)?.[0] ?? 0)
        const nextState = out.stateN ?? out.state ?? (session.outputNames[1] ? out[session.outputNames[1]] : undefined)
        if (nextState?.data) {
          const data = nextState.data as ArrayLike<number>
          if (data.length === SILERO_STATE_SIZE) state = Float32Array.from(data)
        }

        const isSpeech = prob >= threshold
        if (!speaking) {
          if (isSpeech) {
            speaking = true
            speechMs = chunkMs
            silenceMs = 0
            segmentMs = chunkMs
            speechChunks = preRoll.length ? [...preRoll, window.slice()] : [window.slice()]
            preRoll = []
            preRollLength = 0
            handlers.onSpeechStart?.()
            if (segmentMs >= maxSpeechMs) emitSegment()
          } else {
            pushPreRoll(window)
          }
          return
        }

        speechChunks.push(window.slice())
        segmentMs += chunkMs
        if (isSpeech) {
          speechMs += chunkMs
          silenceMs = 0
        } else {
          silenceMs += chunkMs
        }

        if (silenceMs >= minSilenceMs) {
          if (speechMs >= minSpeechMs) emitSegment()
          else clearSpeech()
        } else if (segmentMs >= maxSpeechMs) {
          emitSegment()
        }
      }

      const reset = () => {
        state = new Float32Array(SILERO_STATE_SIZE)
        pending = new Float32Array(0)
        preRoll = []
        preRollLength = 0
        clearSpeech()
      }

      return {
        push(frame, sampleRate) {
          if (closed || !frame.length) return
          const copy = frame.slice()
          const job = queue.then(async () => {
            if (closed) return
            const runtime = await load()
            if (closed) return
            const resampled = resample(copy, sampleRate, SILERO_VAD_SAMPLE_RATE)
            const combined = pending.length ? concatAudio([pending, resampled]) : resampled
            let offset = 0
            while (offset + SILERO_VAD_WINDOW_SAMPLES <= combined.length) {
              if (closed) return
              await step(combined.subarray(offset, offset + SILERO_VAD_WINDOW_SAMPLES), runtime)
              offset += SILERO_VAD_WINDOW_SAMPLES
            }
            pending = offset < combined.length ? combined.slice(offset) : new Float32Array(0)
          })
          queue = job.catch((error) => {
            if (handlers.onError) {
              handlers.onError(error instanceof Error ? error : new Error(String(error)))
            }
          })
          return handlers.onError ? queue : job
        },
        async flush() {
          await queue
          if (closed) return
          if (speaking && speechMs >= minSpeechMs) emitSegment()
          else clearSpeech()
          pending = new Float32Array(0)
          preRoll = []
          preRollLength = 0
        },
        reset,
        close() {
          if (closed) return
          closed = true
          reset()
          idle.end()
        },
      }
    },
  }
}
