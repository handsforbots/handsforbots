import { encodeWav } from '../player.js'
import {
  SpeechError,
  type ProsodySupport,
  type SpeakOptions,
  type SpeechAudio,
  type SpeechToText,
  type TextToSpeech,
  type VadSession,
  type VoiceActivityDetector,
} from '../types.js'
import { cleanTimedWords, parseWordVtt, type TimedWord } from '../words.js'
import { captureFloat, closeStream, detectEndOfSpeech, openMicrophone, resampleToWav } from './media.js'

type Headers = Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>)

const resolveHeaders = async (headers?: Headers) => (typeof headers === 'function' ? await headers() : (headers ?? {}))

export type HttpSTTOptions = {
  /** Your backend endpoint; it proxies the cloud provider so keys never reach the browser. */
  url: string
  headers?: Headers
  /** Reads the transcript from the JSON response. Default: `{ text, confidence? }`. */
  parse?: (json: any) => { text: string; confidence?: number }
  /** Silence that ends an utterance. Default 1200 ms. */
  silenceMs?: number
  fetch?: typeof fetch
  name?: string
  /** Upload timeout in ms. Default 30000. */
  timeoutMs?: number
  /** Specific microphone `deviceId` to capture from. */
  deviceId?: string
  /** Audio format uploaded to the endpoint. `'wav'` resamples before POST. Default `'raw'`. */
  format?: 'raw' | 'wav'
  /** Target sample rate in Hz when converting to WAV. Default 16000. */
  sampleRate?: number
  /** Optional maximum utterance duration in seconds when resampling to WAV. */
  maxDurationSeconds?: number
  /** Pluggable voice activity detector; captures Float32 frames and uploads WAV segments on speech end. */
  vad?: VoiceActivityDetector
}

/**
 * Records an utterance and POSTs it (multipart: `audio`, `language`) to your
 * backend. Works with any cloud STT (Whisper, Google, Azure…) behind a proxy.
 */
export function httpSTT(options: HttpSTTOptions): SpeechToText {
  const parse = options.parse ?? ((json) => ({ text: json.text ?? '', confidence: json.confidence }))
  const vad = options.vad
  return {
    name: options.name ?? 'http',
    capabilities: { partials: false, continuous: true, offline: false, audio: !!vad },
    remote: true,
    isSupported: () => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return false
      if (vad) {
        if (typeof AudioWorkletNode === 'undefined') return false
        return vad.isSupported ? vad.isSupported() : true
      }
      return typeof MediaRecorder !== 'undefined'
    },
    unload: vad ? () => vad.unload?.() : undefined,
    async listen(listenOptions, handlers) {
      const stream = await (options.deviceId ? openMicrophone({ deviceId: options.deviceId }) : openMicrophone())
      const session = new AbortController()
      const timeoutMs = options.timeoutMs ?? 30_000
      const uploadSignal = () => {
        const parts: AbortSignal[] = [session.signal]
        if (typeof AbortSignal.timeout === 'function') parts.push(AbortSignal.timeout(timeoutMs))
        return typeof AbortSignal.any === 'function' ? AbortSignal.any(parts) : session.signal
      }

      const uploadBlob = async (blob: Blob, filename: string) => {
        const body = new FormData()
        body.append('audio', blob, filename)
        body.append('language', listenOptions.language)
        const response = await (options.fetch ?? fetch)(options.url, {
          method: 'POST',
          body,
          headers: await resolveHeaders(options.headers),
          signal: uploadSignal(),
        })
        if (!response.ok) throw new SpeechError('network', `STT endpoint responded ${response.status}`)
        const { text, confidence } = parse(await response.json())
        if (text?.trim()) handlers.onFinal(text.trim(), { confidence })
      }

      if (vad) {
        let discarded = false
        let ended = false
        let continuous = listenOptions.continuous
        let stopCapture: (() => Promise<void>) | undefined
        let vadSession: VadSession | undefined
        let pendingUploads = Promise.resolve()

        const finish = async () => {
          if (ended) return
          ended = true
          session.abort()
          const stop = stopCapture
          stopCapture = undefined
          if (stop) await stop().catch(() => {})
          const currentVad = vadSession
          vadSession = undefined
          if (currentVad) await Promise.resolve(currentVad.close()).catch(() => {})
          closeStream(stream)
          handlers.onEnd()
        }

        try {
          vadSession = await vad.createSession({
            onSpeechEnd(segment) {
              if (discarded || ended) return
              const wav = encodeWav(segment)
              const job = pendingUploads.then(async () => {
                if (discarded || ended) return
                try {
                  await uploadBlob(wav, 'speech.wav')
                } catch (error) {
                  if (!session.signal.aborted) {
                    handlers.onError(
                      error instanceof SpeechError ? error : new SpeechError('network', (error as Error)?.message),
                    )
                  }
                }
                if (!continuous && !discarded && !ended) await finish()
              })
              pendingUploads = job.catch(() => {})
            },
            onError(error) {
              if (!session.signal.aborted) {
                handlers.onError(
                  error instanceof SpeechError ? error : new SpeechError('audio-capture', error.message),
                )
              }
            },
          })

          stopCapture = await captureFloat(stream, (frame, sr) => {
            if (discarded || ended) return
            handlers.onAudio?.(frame, sr)
            void Promise.resolve(vadSession?.push(frame, sr)).catch((error) => {
              if (!session.signal.aborted) {
                handlers.onError(
                  error instanceof SpeechError ? error : new SpeechError('audio-capture', (error as Error)?.message),
                )
              }
            })
          })
        } catch (error) {
          if (vadSession) await Promise.resolve(vadSession.close()).catch(() => {})
          closeStream(stream)
          throw error
        }

        return {
          stop() {
            continuous = false
            void (async () => {
              const stop = stopCapture
              stopCapture = undefined
              if (stop) await stop().catch(() => {})
              if (vadSession && !discarded && !ended) {
                await Promise.resolve(vadSession.flush()).catch(() => {})
              }
              await pendingUploads
              await finish()
            })()
          },
          abort() {
            discarded = true
            session.abort()
            void finish()
          },
        }
      }

      let discarded = false
      let ended = false
      let continuous = listenOptions.continuous
      let stopVad = () => {}
      let recorder: MediaRecorder | undefined

      const finish = () => {
        if (ended) return
        ended = true
        session.abort()
        stopVad()
        closeStream(stream)
        handlers.onEnd()
      }

      try {
        const record = () => {
          const chunks: Blob[] = []
          recorder = new MediaRecorder(stream)
          recorder.ondataavailable = (event) => event.data.size && chunks.push(event.data)
          recorder.onstop = async () => {
            if (!discarded && chunks.length) {
              try {
                const raw = new Blob(chunks, { type: recorder!.mimeType })
                const audio =
                  options.format === 'wav'
                    ? await resampleToWav(raw, {
                        sampleRate: options.sampleRate,
                        maxDurationSeconds: options.maxDurationSeconds,
                      })
                    : raw
                await uploadBlob(audio, options.format === 'wav' ? 'speech.wav' : 'speech')
              } catch (error) {
                if (!session.signal.aborted)
                  handlers.onError(error instanceof SpeechError ? error : new SpeechError('network', (error as Error)?.message))
              }
            }
            if (continuous && !discarded && !ended) record()
            else finish()
          }
          recorder.start()
        }

        stopVad = detectEndOfSpeech(stream, () => recorder?.state === 'recording' && recorder.stop(), {
          silenceMs: options.silenceMs,
        })
        record()
      } catch (error) {
        closeStream(stream)
        throw error
      }

      return {
        stop() {
          continuous = false
          if (recorder?.state === 'recording') recorder.stop()
          else finish()
        },
        abort() {
          discarded = true
          session.abort()
          if (recorder?.state === 'recording') recorder.stop()
          finish()
        },
      }
    },
  }
}

export type HttpTTSOptions = {
  /** Your backend endpoint: receives `{ text, language, voice, prosody? }`, returns audio (WAV, MP3, Ogg…). */
  url: string
  headers?: Headers
  fetch?: typeof fetch
  name?: string
  /**
   * The prosody your backend applies (for example as SSML, see `toSSML` in
   * `@handsforbots/voice-effects`). `true` = rate, pitch and volume. What it
   * does not apply, the player does where it can. Default: none, and the body
   * carries no `prosody`.
   */
  prosody?: boolean | ProsodySupport
  /** Builds the JSON body. Default `{ text, language, voice, prosody? }`. */
  body?: (text: string, options: SpeakOptions) => unknown
  /**
   * `webaudio` (default): the voice plugin plays the decoded audio, through the
   * effects. `element`: an `<audio>` element plays it, without effects.
   */
  playback?: 'webaudio' | 'element'
  /** When set, exposes `synthesizeStream` reading raw little-endian PCM16 chunks from `response.body`. */
  stream?: { encoding: 'pcm-s16le'; sampleRate: number }
}

/**
 * A TTS reply with word timings (ADR 0020), sent as `application/json`
 * instead of raw audio: `audio` is the file in base64; `words` (positions and
 * quality) or `vtt` (WebVTT with inline word timestamps) say when each word is
 * said, in seconds since the start of `audio`. Without either, the voice
 * plugin estimates.
 */
export type HttpTTSJsonReply = {
  audio: string
  words?: TimedWord[]
  vtt?: string
}

const base64Bytes = (value: string): ArrayBuffer => {
  const binary = atob(value.replace(/\s+/g, ''))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

/** Reads a TTS reply: raw audio, or JSON with `audio` and word timings. */
async function readSpeech(response: Response): Promise<SpeechAudio> {
  const type = response.headers.get('Content-Type') ?? ''
  if (!/^application\/(?:[\w.+-]*\+)?json/i.test(type)) return decodeAudio(await response.arrayBuffer())
  const reply = (await response.json()) as Partial<HttpTTSJsonReply> | null
  if (!reply || typeof reply.audio !== 'string') throw new SpeechError('synthesis-failed', 'TTS JSON reply has no "audio"', 'speak')
  const audio = await decodeAudio(base64Bytes(reply.audio))
  const defaults = { quality: 'measured', source: 'backend' } as const
  const words = Array.isArray(reply.words)
    ? cleanTimedWords(reply.words, defaults)
    : typeof reply.vtt === 'string'
      ? cleanTimedWords(parseWordVtt(reply.vtt), defaults)
      : []
  return words.length ? { ...audio, words } : audio
}

/** Decodes an audio file into mono samples (Web Audio). */
export async function decodeAudio(bytes: ArrayBuffer): Promise<SpeechAudio> {
  const decoder = new OfflineAudioContext(1, 1, 48000)
  const buffer = await decoder.decodeAudioData(bytes)
  const samples = new Float32Array(buffer.length)
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const channel = buffer.getChannelData(c)
    for (let i = 0; i < channel.length; i++) samples[i]! += channel[i]! / buffer.numberOfChannels
  }
  return { samples, sampleRate: buffer.sampleRate }
}

async function* readBodyChunks(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  const onAbort = () => {
    void reader.cancel().catch(() => {})
  }
  if (signal?.aborted) {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
    return
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read()
      if (done || signal?.aborted) break
      if (value && value.byteLength > 0) yield value
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Cloud TTS through your backend; the voice plugin plays the returned audio. */
export function httpTTS(options: HttpTTSOptions): TextToSpeech {
  let current: HTMLAudioElement | undefined
  let finishCurrent: (() => void) | undefined
  const prosody: ProsodySupport | undefined =
    options.prosody === true ? { rate: true, pitch: true, volume: true } : options.prosody || undefined

  const request = async (text: string, speakOptions: SpeakOptions) => {
    const body = options.body?.(text, speakOptions) ?? {
      text,
      language: speakOptions.language,
      voice: speakOptions.voice,
      ...(prosody && speakOptions.prosody && Object.keys(speakOptions.prosody).length ? { prosody: speakOptions.prosody } : {}),
    }
    const response = await (options.fetch ?? fetch)(options.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await resolveHeaders(options.headers)) },
      body: JSON.stringify(body),
      signal: speakOptions.signal,
    })
    if (!response.ok) throw new SpeechError('network', `TTS endpoint responded ${response.status}`)
    return response
  }

  return {
    name: options.name ?? 'http',
    remote: true,
    prosody,
    isSupported: () =>
      typeof Audio !== 'undefined' || typeof OfflineAudioContext !== 'undefined' || typeof AudioContext !== 'undefined',
    synthesize:
      options.playback === 'element'
        ? undefined
        : async (text, speakOptions) => readSpeech(await request(text, speakOptions)),
    synthesizeStream:
      options.stream && options.playback !== 'element'
        ? async (text, speakOptions) => {
            const response = await request(text, speakOptions)
            if (!response.body) {
              throw new SpeechError('synthesis-failed', 'TTS streaming response has no body', 'speak')
            }
            return {
              sampleRate: options.stream!.sampleRate,
              stream: readBodyChunks(response.body, speakOptions.signal),
            }
          }
        : undefined,
    async speak(text, speakOptions) {
      const response = await request(text, speakOptions)
      const json = /json/i.test(response.headers.get('Content-Type') ?? '')
      const blob = json ? new Blob([base64Bytes(String(((await response.json()) as { audio?: unknown })?.audio ?? ''))]) : await response.blob()
      const url = URL.createObjectURL(blob)
      try {
        await new Promise<void>((resolve) => {
          const audio = new Audio(url)
          current = audio
          finishCurrent = resolve
          audio.onended = () => resolve()
          audio.onerror = () => resolve()
          speakOptions.signal?.addEventListener('abort', () => resolve(), { once: true })
          audio.play().catch(() => resolve())
        })
      } finally {
        current?.pause()
        current = undefined
        finishCurrent = undefined
        URL.revokeObjectURL(url)
      }
    },
    cancel() {
      current?.pause()
      finishCurrent?.()
    },
  }
}
