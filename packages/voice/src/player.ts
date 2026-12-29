import { SpeechError, type AudioPlayer, type Prosody, type ProsodySupport, type SpeechAudio } from './types.js'

const LEAD_SECONDS = 0.03

const PROSODY_LIMITS = {
  rate: { min: 0.25, max: 4 },
  pitch: { min: -24, max: 24 },
  volume: { min: -24, max: 24 },
} as const

const finiteIn = (value: number, min: number, max: number): number | undefined =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : undefined

const effectivePlaybackRate = (source: AudioBufferSourceNode, fallback: number): number => {
  const value = source.playbackRate.value
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function toFloat32Chunk(
  chunk: Float32Array | Int16Array | Uint8Array,
  carry: { byte?: number },
): Float32Array {
  if (chunk instanceof Float32Array) return chunk
  if (chunk instanceof Int16Array) {
    const samples = new Float32Array(chunk.length)
    for (let i = 0; i < chunk.length; i++) samples[i] = chunk[i]! / 0x8000
    return samples
  }
  let bytes = chunk
  if (carry.byte !== undefined) {
    const combined = new Uint8Array(chunk.byteLength + 1)
    combined[0] = carry.byte
    combined.set(chunk, 1)
    carry.byte = undefined
    bytes = combined
  }
  if (bytes.byteLength % 2 === 1) {
    carry.byte = bytes[bytes.byteLength - 1]
    bytes = bytes.subarray(0, bytes.byteLength - 1)
  }
  const count = bytes.byteLength / 2
  const samples = new Float32Array(count)
  if (count === 0) return samples
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < count; i++) samples[i] = view.getInt16(i * 2, true) / 0x8000
  return samples
}

/** Keeps only finite prosody within the same bounds as `@handsforbots/voice-effects`. */
export function clampProsody(prosody: Prosody = {}): Prosody {
  const next: Prosody = {}
  const rate = finiteIn(prosody.rate ?? NaN, PROSODY_LIMITS.rate.min, PROSODY_LIMITS.rate.max)
  if (rate !== undefined) next.rate = rate
  const pitch = finiteIn(prosody.pitch ?? NaN, PROSODY_LIMITS.pitch.min, PROSODY_LIMITS.pitch.max)
  if (pitch !== undefined) next.pitch = pitch
  const volume = finiteIn(prosody.volume ?? NaN, PROSODY_LIMITS.volume.min, PROSODY_LIMITS.volume.max)
  if (volume !== undefined) next.volume = volume
  return next
}

export type WebAudioPlayerOptions = {
  /** The audio context to play in. Default: one created on the first `unlock()`. */
  context?: AudioContext | (() => AudioContext)
  /**
   * Where the speech goes. Default `context.destination`. Return your own node
   * to tap the voice (an `AnalyserNode` for mouth movement, a recorder).
   */
  output?: (context: AudioContext) => AudioNode
  /** How long `play` waits for a suspended context to resume before failing. Default 1000 ms. */
  resumeTimeout?: number
}

/** Plays speech through Web Audio, with the effects of each sentence. */
export function webAudioPlayer(options: WebAudioPlayerOptions = {}): AudioPlayer {
  let context: AudioContext | undefined
  let output: AudioNode | undefined
  /** Everything still sounding: the current sentence and the tails of earlier ones. */
  const live = new Set<() => void>()

  const ensure = (): AudioContext => {
    if (!context) {
      const given = options.context
      context = typeof given === 'function' ? given() : (given ?? new AudioContext())
      output = options.output?.(context) ?? context.destination
    }
    return context
  }

  const running = async (ctx: AudioContext) => {
    if (ctx.state === 'running') return true
    const resumed = ctx.resume().then(
      () => true,
      () => false,
    )
    const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), options.resumeTimeout ?? 1000))
    return (await Promise.race([resumed, timeout])) && (ctx.state as AudioContextState) === 'running'
  }

  return {
    isSupported: () => typeof AudioContext !== 'undefined' || !!options.context,
    unlock() {
      const ctx = ensure()
      if (ctx.state !== 'running') ctx.resume().catch(() => {})
    },
    async play(audio, play) {
      const ctx = ensure()
      if (play.signal?.aborted) return
      if (!(await running(ctx))) {
        throw new SpeechError(
          'output-blocked',
          'Audio is blocked until the user interacts with the page (call voice.unlockAudio() in a click)',
          'speak',
        )
      }
      if (play.signal?.aborted) return
      const processed = play.effects?.process?.(audio) ?? audio
      const buffer = ctx.createBuffer(1, Math.max(1, processed.samples.length), processed.sampleRate)
      buffer.getChannelData(0).set(processed.samples)
      const source = ctx.createBufferSource()
      source.buffer = buffer
      const playback = play.playbackRate ?? 1
      const baseRate = Number.isFinite(playback) ? Math.min(16, Math.max(0.25, playback)) : 1
      source.playbackRate.value = baseRate
      const chain = play.effects?.connect(ctx, source) ?? { output: source }
      const effectiveRate = effectivePlaybackRate(source, baseRate)
      const gain = ctx.createGain()
      const gainDb = finiteIn(play.gainDb ?? 0, PROSODY_LIMITS.volume.min, PROSODY_LIMITS.volume.max) ?? 0
      gain.gain.value = 10 ** (gainDb / 20)
      chain.output.connect(gain).connect(output!)

      let released = false
      let tailTimer: ReturnType<typeof setTimeout> | undefined
      let fadeTimer: ReturnType<typeof setTimeout> | undefined
      let finishFade: (() => void) | undefined
      const release = () => {
        if (released) return
        released = true
        clearTimeout(tailTimer)
        clearTimeout(fadeTimer)
        live.delete(release)
        try {
          source.stop()
        } catch {}
        gain.disconnect()
        chain.dispose?.()
        finishFade?.()
      }
      live.add(release)

      await new Promise<void>((resolve) => {
        const done = () => {
          finishFade = undefined
          play.signal?.removeEventListener('abort', abort)
          resolve()
        }
        const abort = () => {
          const fadeMs =
            play.signal?.reason !== 'immediate' &&
            typeof play.fadeOutMs === 'number' &&
            Number.isFinite(play.fadeOutMs) &&
            play.fadeOutMs > 0
              ? play.fadeOutMs
              : 0
          if (fadeMs > 0 && !released) {
            const now = ctx.currentTime
            try {
              gain.gain.cancelScheduledValues?.(now)
              gain.gain.setValueAtTime?.(gain.gain.value, now)
              gain.gain.linearRampToValueAtTime?.(0, now + fadeMs / 1000)
            } catch {}
            finishFade = done
            clearTimeout(fadeTimer)
            fadeTimer = setTimeout(() => {
              release()
              done()
            }, fadeMs)
            return
          }
          release()
          done()
        }
        source.onended = () => {
          if (finishFade) return
          // The speech is over; the effects ring out on their own.
          tailTimer = setTimeout(release, ((chain.tail ?? 0) + 0.1) * 1000)
          done()
        }
        play.signal?.addEventListener('abort', abort, { once: true })
        source.start()
        const startedAt = ctx.currentTime
        play.onStart?.(() => Math.max(0, ctx.currentTime - startedAt), effectiveRate)
      })
    },
    async playStream(stream, play) {
      const ctx = ensure()
      if (play.signal?.aborted) return
      if (!(await running(ctx))) {
        throw new SpeechError(
          'output-blocked',
          'Audio is blocked until the user interacts with the page (call voice.unlockAudio() in a click)',
          'speak',
        )
      }
      if (play.signal?.aborted) return

      const playback = play.playbackRate ?? 1
      const rate = Number.isFinite(playback) ? Math.min(16, Math.max(0.25, playback)) : 1
      const gainDb = finiteIn(play.gainDb ?? 0, PROSODY_LIMITS.volume.min, PROSODY_LIMITS.volume.max) ?? 0
      const gainValue = 10 ** (gainDb / 20)

      let stopped = false
      let streamDone = false
      let pendingSources = 0
      let nextEnd = 0
      let firstStart: number | undefined
      const carry: { byte?: number } = {}
      const sources = new Set<() => void>()
      const iterator = stream[Symbol.asyncIterator]()

      let resolveDone: (() => void) | undefined
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve
      })
      const checkDone = () => {
        if (stopped || (streamDone && pendingSources === 0)) resolveDone?.()
      }
      const releaseAll = () => {
        if (stopped) return
        stopped = true
        live.delete(releaseAll)
        for (const releaseSource of [...sources]) releaseSource()
        sources.clear()
        pendingSources = 0
        void iterator.return?.().catch(() => {})
        resolveDone?.()
      }
      live.add(releaseAll)
      play.signal?.addEventListener('abort', releaseAll, { once: true })

      try {
        while (!stopped) {
          const next = await Promise.race([
            iterator.next(),
            donePromise.then(() => ({ done: true as const, value: undefined })),
          ])
          if (stopped || next.done) break
          const samples = toFloat32Chunk(next.value, carry)
          if (samples.length === 0) continue

          const buffer = ctx.createBuffer(1, samples.length, play.sampleRate)
          buffer.getChannelData(0).set(samples)
          const source = ctx.createBufferSource()
          source.buffer = buffer
          source.playbackRate.value = rate
          const chain = play.effects?.connect(ctx, source) ?? { output: source }
          const effectiveRate = effectivePlaybackRate(source, rate)
          const gain = ctx.createGain()
          gain.gain.value = gainValue
          chain.output.connect(gain).connect(output!)

          let released = false
          let tailTimer: ReturnType<typeof setTimeout> | undefined
          const releaseSource = () => {
            if (released) return
            released = true
            clearTimeout(tailTimer)
            sources.delete(releaseSource)
            try {
              source.stop()
            } catch {}
            gain.disconnect()
            chain.dispose?.()
          }
          sources.add(releaseSource)
          pendingSources++

          source.onended = () => {
            if (!stopped) {
              pendingSources = Math.max(0, pendingSources - 1)
              if (chain.tail && chain.tail > 0) {
                tailTimer = setTimeout(releaseSource, (chain.tail + 0.1) * 1000)
              } else {
                releaseSource()
              }
              checkDone()
            }
          }

          const start = Math.max(nextEnd, ctx.currentTime + LEAD_SECONDS)
          const duration = samples.length / play.sampleRate / effectiveRate
          nextEnd = start + duration
          source.start(start)
          if (firstStart === undefined) {
            firstStart = start
            const origin = firstStart
            play.onStart?.(() => Math.max(0, ctx.currentTime - origin), effectiveRate)
          }
        }
        streamDone = true
        checkDone()
        await donePromise
      } catch (error) {
        if (!stopped) {
          releaseAll()
          throw error
        }
      } finally {
        play.signal?.removeEventListener('abort', releaseAll)
        if (sources.size === 0) live.delete(releaseAll)
      }
    },
    stop() {
      for (const release of [...live]) release()
    },
  }
}

export type ProsodyPlan = {
  /** What the provider is asked to do itself. */
  synth: Prosody
  /** The player's playback rate. */
  playbackRate: number
  /** The player's gain. */
  gainDb: number
}

/**
 * Splits the prosody between the provider and the player. The provider does
 * what it declares; with a player, pitch becomes a playback rate (which also
 * speeds up the speech, so a provider that controls its rate is asked to slow
 * down by the same factor and the tempo stays) and volume becomes gain. Rate
 * is never faked with the playback rate: it would change the pitch too.
 */
export function planProsody(native: ProsodySupport = {}, prosody: Prosody = {}, player: boolean): ProsodyPlan {
  prosody = clampProsody(prosody)
  const synth: Prosody = {}
  let playbackRate = 1
  let gainDb = 0
  if (prosody.pitch) {
    if (native.pitch) synth.pitch = prosody.pitch
    else if (player) playbackRate = 2 ** (prosody.pitch / 12)
  }
  const rate = prosody.rate ?? 1
  if (native.rate && (rate !== 1 || playbackRate !== 1)) synth.rate = rate / playbackRate
  if (prosody.volume) {
    if (native.volume) synth.volume = prosody.volume
    else if (player) gainDb = prosody.volume
  }
  return { synth, playbackRate, gainDb }
}

/** 16-bit PCM WAV file of mono audio. */
export function encodeWav(audio: SpeechAudio): Blob {
  const { samples, sampleRate } = audio
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2))
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
  }
  text(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i]!)) * 0x7fff, true)
  return new Blob([view], { type: 'audio/wav' })
}
