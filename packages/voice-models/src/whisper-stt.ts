import type {
  LoadProgress,
  SpeechError,
  SpeechErrorCode,
  SpeechStage,
  SpeechToText,
  SttHandlers,
  SttListenOptions,
  SttSession,
  VadSession,
  VadSpeechSegment,
  VoiceActivityDetector,
} from '@handsforbots/voice'
import { resample, WHISPER_SAMPLE_RATE, type AsrPipeline } from './aligner.js'
import { concatAudio, createIdleUnloader } from './onnx.js'

export type WhisperSTTOptions = {
  /** Provider name. Default `'whisper'`. */
  name?: string
  /**
   * Creates the transformers.js `automatic-speech-recognition` pipeline, e.g.
   * `(progress) => pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', { dtype: 'q8', progress_callback: transformersProgress(progress) })`.
   */
  pipeline: (onProgress: (progress: LoadProgress) => void) => Promise<AsrPipeline>
  /**
   * The language Whisper is told, from the session's BCP 47 tag. Default: the
   * primary subtag (`pt-BR` → `pt`). `false` passes none (English-only `.en`
   * models refuse one).
   */
  language?: false | ((language: string) => string | undefined)
  /** Extra options forwarded to every pipeline call (`num_beams`, `chunk_length_s`…). */
  call?: Record<string, unknown>
  /**
   * Voice activity detector used to segment speech (recommended: `sileroVad(...)`).
   * When omitted, falls back to a lightweight built-in RMS energy VAD.
   */
  vad?: VoiceActivityDetector
  /** Specific audio input device id passed to `getUserMedia`. */
  deviceId?: string
  /** Trailing silence duration (ms) for the built-in energy VAD. Default `1200`. */
  silenceMs?: number
  /** Expected download size in bytes, for progress UIs. */
  size?: number
  /** Dispose the loaded pipeline (and VAD) after this many milliseconds of inactivity. */
  idleUnloadMs?: number
  /** Consent purpose required to use this provider. */
  consent?: string
}

const WORKLET_NAME = 'h4b-whisper-capture'
const WORKLET_SOURCE = `
class H4bWhisperCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0]
    if (channel && channel.length) {
      this.port.postMessage(channel.slice())
    }
    return true
  }
}
registerProcessor('${WORKLET_NAME}', H4bWhisperCapture)
`

function speechError(code: SpeechErrorCode, message?: string, stage: SpeechStage = 'listen'): SpeechError {
  const error = new Error(message ?? code)
  error.name = 'SpeechError'
  const recoverable =
    code === 'network' ||
    code === 'not-supported' ||
    code === 'audio-capture' ||
    code === 'service-not-allowed'
  return Object.assign(error, { code, stage, recoverable })
}

function toSpeechError(error: unknown): SpeechError {
  if (error instanceof Error && typeof (error as { code?: unknown }).code === 'string') {
    return error as SpeechError
  }
  const err = error as { name?: string; message?: string } | undefined
  const name = err?.name ?? ''
  const message = err?.message ?? String(error)
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return speechError('not-allowed', message)
  if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError') {
    return speechError('audio-capture', message)
  }
  if (name === 'AbortError') return speechError('aborted', message)
  return speechError('unknown', message)
}

function rms(frame: Float32Array): number {
  if (!frame.length) return 0
  let sum = 0
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i] ?? 0
    sum += v * v
  }
  return Math.sqrt(sum / frame.length)
}

/** Lightweight RMS energy VAD used when no external VAD (such as `sileroVad`) is supplied. */
function energyVad(silenceMs: number): VoiceActivityDetector {
  const threshold = 0.015
  const minSpeechMs = 200
  const onsetPaddingMs = 200

  return {
    name: 'energy-vad',
    createSession(handlers): VadSession {
      let speaking = false
      let speechMs = 0
      let silentMs = 0
      let currentRate = WHISPER_SAMPLE_RATE
      let speechChunks: Float32Array[] = []
      let preRoll: Float32Array[] = []
      let preRollLength = 0

      const clearSpeech = () => {
        speaking = false
        speechMs = 0
        silentMs = 0
        speechChunks = []
      }

      const emit = () => {
        if (!speechChunks.length) return
        const samples = concatAudio(speechChunks)
        const rate = currentRate
        clearSpeech()
        handlers.onSpeechEnd({ samples, sampleRate: rate })
      }

      return {
        push(frame, sampleRate) {
          if (!frame.length) return
          currentRate = sampleRate
          const durationMs = (frame.length / sampleRate) * 1000
          const copy = frame.slice()
          const voiced = rms(copy) >= threshold

          if (!speaking) {
            if (voiced) {
              speaking = true
              speechMs = durationMs
              silentMs = 0
              speechChunks = preRoll.length ? [...preRoll, copy] : [copy]
              preRoll = []
              preRollLength = 0
              handlers.onSpeechStart?.()
            } else {
              const maxPreRoll = Math.round((onsetPaddingMs / 1000) * sampleRate)
              if (maxPreRoll > 0) {
                preRoll.push(copy)
                preRollLength += copy.length
                while (preRollLength > maxPreRoll && preRoll.length > 0) {
                  const excess = preRollLength - maxPreRoll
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
            }
            return
          }

          speechChunks.push(copy)
          if (voiced) {
            speechMs += durationMs
            silentMs = 0
          } else {
            silentMs += durationMs
          }

          if (silentMs >= silenceMs) {
            if (speechMs >= minSpeechMs) emit()
            else clearSpeech()
          }
        },
        flush() {
          if (speaking && speechMs >= minSpeechMs) emit()
          else clearSpeech()
          preRoll = []
          preRollLength = 0
        },
        reset() {
          clearSpeech()
          preRoll = []
          preRollLength = 0
        },
        close() {
          clearSpeech()
          preRoll = []
          preRollLength = 0
        },
      }
    },
  }
}

/**
 * Local Whisper speech-to-text provider running in the browser via
 * transformers.js. Captures microphone audio, segments utterances with a
 * pluggable VAD (`sileroVad(...)` or the built-in RMS energy VAD), and
 * transcribes each utterance offline.
 */
export function whisperSTT(options: WhisperSTTOptions): SpeechToText {
  const silenceMs = options.silenceMs ?? 1200
  let loaded: Promise<AsrPipeline> | undefined

  const unload = async () => {
    idle.cancel()
    const pending = loaded
    loaded = undefined
    if (pending) {
      const pipe = await pending.catch(() => undefined)
      await (pipe as { dispose?: () => void | Promise<void> } | undefined)?.dispose?.()
    }
    await options.vad?.unload?.()
  }

  const idle = createIdleUnloader(options.idleUnloadMs, unload)

  const load = (onProgress: (progress: LoadProgress) => void = () => {}) => {
    idle.cancel()
    loaded ??= options.pipeline(onProgress).catch((error) => {
      loaded = undefined
      throw error
    })
    return loaded
  }

  const languageOf = (language: string) =>
    options.language === false
      ? undefined
      : options.language
        ? options.language(language)
        : language.split('-')[0]?.toLowerCase() || undefined

  return {
    name: options.name ?? 'whisper',
    capabilities: { partials: false, continuous: true, offline: true, audio: true },
    remote: false,
    size: options.size,
    consent: options.consent,
    isSupported: () =>
      typeof WebAssembly === 'object' &&
      typeof navigator !== 'undefined' &&
      !!navigator.mediaDevices?.getUserMedia &&
      typeof AudioContext !== 'undefined',
    unload,
    listen(listenOptions: SttListenOptions, handlers: SttHandlers): SttSession {
      idle.begin()

      let aborted = false
      let stopping = false
      let ended = false
      const controller = new AbortController()
      let stream: MediaStream | undefined
      let context: AudioContext | undefined
      let sourceNode: MediaStreamAudioSourceNode | undefined
      let captureNode: AudioNode | undefined
      let workletUrl: string | undefined
      let vadSession: VadSession | undefined
      let runPipeline: AsrPipeline | undefined
      let transcribeChain: Promise<void> = Promise.resolve()

      const cleanupAudio = () => {
        try {
          sourceNode?.disconnect()
        } catch {
          // Already disconnected.
        }
        try {
          captureNode?.disconnect()
        } catch {
          // Already disconnected.
        }
        sourceNode = undefined
        captureNode = undefined
        if (stream) {
          for (const track of stream.getTracks()) track.stop()
          stream = undefined
        }
        if (context) {
          void context.close?.()
          context = undefined
        }
        if (workletUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(workletUrl)
          workletUrl = undefined
        }
      }

      const finish = () => {
        if (ended) return
        ended = true
        cleanupAudio()
        if (vadSession) {
          const session = vadSession
          vadSession = undefined
          void session.close()
        }
        idle.end()
        handlers.onEnd()
      }

      const onSpeechEnd = (segment: VadSpeechSegment) => {
        if (aborted || ended) return
        transcribeChain = transcribeChain
          .then(async () => {
            if (aborted || ended) return
            const run = runPipeline ?? (await load())
            if (aborted || ended) return
            const samples = resample(segment.samples, segment.sampleRate, WHISPER_SAMPLE_RATE)
            const lang = languageOf(listenOptions.language)
            const seconds = samples.length / WHISPER_SAMPLE_RATE
            const output = await run(samples, {
              task: 'transcribe',
              ...(lang ? { language: lang } : {}),
              ...(seconds > 30 ? { chunk_length_s: 30 } : {}),
              ...options.call,
            })
            if (aborted || ended) return
            const first = Array.isArray(output) ? output[0] : output
            const text = String(first?.text ?? '').trim()
            if (text) handlers.onFinal(text)
            if (!listenOptions.continuous && !aborted && !ended) {
              stopping = true
              finish()
            }
          })
          .catch((error) => {
            if (aborted || ended) return
            handlers.onError(toSpeechError(error))
            finish()
          })
      }

      const ready = (async () => {
        try {
          const vad = options.vad ?? energyVad(silenceMs)
          const [pipe] = await Promise.all([
            load(),
            options.vad?.load?.(() => {}, controller.signal),
          ])
          runPipeline = pipe
          if (aborted || stopping) return

          const audioConstraint: boolean | MediaTrackConstraints = options.deviceId
            ? { deviceId: { exact: options.deviceId } }
            : true
          const mediaStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint })
          if (aborted || stopping) {
            for (const track of mediaStream.getTracks()) track.stop()
            return
          }
          stream = mediaStream

          const session = await vad.createSession({
            onSpeechEnd,
            onError: (error) => {
              if (aborted || ended) return
              handlers.onError(toSpeechError(error))
              finish()
            },
          })
          if (aborted || stopping) {
            void session.close()
            cleanupAudio()
            return
          }
          vadSession = session

          const audioContext = new AudioContext()
          context = audioContext
          const source = audioContext.createMediaStreamSource(stream)
          sourceNode = source

          const onFrame = (frame: Float32Array) => {
            if (aborted || stopping || ended || !frame.length) return
            const copy = new Float32Array(frame)
            handlers.onAudio?.(copy, audioContext.sampleRate)
            void vadSession?.push(copy, audioContext.sampleRate)
          }

          let wired = false
          if (
            typeof AudioWorkletNode !== 'undefined' &&
            audioContext.audioWorklet &&
            typeof audioContext.audioWorklet.addModule === 'function' &&
            typeof Blob !== 'undefined' &&
            typeof URL !== 'undefined' &&
            typeof URL.createObjectURL === 'function'
          ) {
            try {
              workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }))
              await audioContext.audioWorklet.addModule(workletUrl)
              if (aborted || stopping) {
                cleanupAudio()
                return
              }
              const node = new AudioWorkletNode(audioContext, WORKLET_NAME)
              node.port.onmessage = (event: MessageEvent<Float32Array>) => {
                if (event.data instanceof Float32Array) onFrame(event.data)
              }
              source.connect(node)
              captureNode = node
              wired = true
            } catch {
              if (workletUrl && typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(workletUrl)
                workletUrl = undefined
              }
            }
          }

          if (!wired) {
            const processor = audioContext.createScriptProcessor(4096, 1, 1)
            processor.onaudioprocess = (event) => {
              const data = event.inputBuffer.getChannelData(0)
              if (data.length) onFrame(data)
            }
            source.connect(processor)
            processor.connect(audioContext.destination)
            captureNode = processor
          }
        } catch (error) {
          if (aborted || ended) return
          handlers.onError(toSpeechError(error))
          finish()
        }
      })()

      return {
        stop() {
          if (aborted || stopping || ended) return
          stopping = true
          cleanupAudio()
          void ready
            .then(() => vadSession?.flush())
            .then(() => transcribeChain)
            .finally(() => finish())
        },
        abort() {
          if (aborted || ended) return
          aborted = true
          stopping = true
          controller.abort()
          finish()
        },
      }
    },
  }
}
