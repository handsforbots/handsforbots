import { clampProsody, planProsody } from './player.js'
import { decodeAudio } from './providers/http.js'
import { SpeechError, type AudioPlayer, type Prosody, type SpeechAudio, type SpeechEffects, type TextToSpeech } from './types.js'

export type FillerMoment = 'thinking' | 'opening'

type FillerBase = {
  /** Stable identifier for logs and debug events. Derived from source when omitted. */
  id?: string
  /** Moment(s) when this sound may play. */
  moment: FillerMoment | readonly FillerMoment[]
  /** Relative selection weight (> 0). Default 1. */
  weight?: number
  /** Equivalent text for the echo filter (never shown in captions or history). */
  echoText?: string
}

/** Recorded filler: a URL (fetched and decoded) or pre-loaded audio. */
export type RecordedFiller = FillerBase &
  (
    | { url: string; audio?: never; text?: never }
    | { audio: SpeechAudio | Blob | ArrayBuffer; url?: never; text?: never }
  )

/** Generated filler: spoken by the active TTS provider (requires `synthesize`). */
export type GeneratedFiller = FillerBase & {
  text: string
  /** Speaking rate multiplier for this sound (e.g. 0.7 to stretch phonemes). Default 1. */
  rate?: number
  url?: never
  audio?: never
}

export type FillerSound = RecordedFiller | GeneratedFiller

export type FillerMomentOptions = {
  /** Wait before playing (ms). Default: 700 (`thinking`), 400 (`opening`). */
  delayMs?: number
  /** Probability of playing (0..1). Overrides the top-level probability when set. */
  probability?: number
}

export type VoiceFillersOptions = {
  /**
   * Sounds per BCP 47 language tag (e.g. `'pt-BR'`, `'pt'`, `'en-US'`).
   * Matches the exact tag (case-insensitive) first, then the primary subtag.
   */
  sounds: Record<string, readonly FillerSound[]>
  /** Default probability (0..1) for all moments. Default 0.5. */
  probability?: number
  thinking?: FillerMomentOptions
  opening?: FillerMomentOptions
  /** Maximum filler sounds per turn (1 or 2). Default 1. */
  maxPerTurn?: 1 | 2
  /** Apply active speech effects to recorded fillers as well. Default true. */
  effectsOnRecorded?: boolean
  /**
   * When the reply is ready while a filler is playing: if at most `graceMs`
   * remain, let it finish naturally. Default 200.
   */
  graceMs?: number
  /**
   * When the reply is ready and more than `graceMs` remain, fade the filler
   * out over `fadeOutMs` ms. Default 80.
   */
  fadeOutMs?: number
  /** Optional consent purpose required to fetch remote recorded URLs. */
  consent?: string
  /** Custom `fetch` for recorded URLs. */
  fetch?: typeof fetch
  /** Random source in `[0, 1)` for deterministic tests. Default `Math.random`. */
  random?: () => number
}

export type FillerSkipReason =
  | 'probability'
  | 'reply-arrived'
  | 'reply-ready'
  | 'no-audio'
  | 'turn-limit'
  | 'not-speaking-replies'
  | 'output-blocked'
  | 'cancelled'

export type VoiceFillerEvent =
  | { phase: 'start'; moment: FillerMoment; sound: string; source: 'recorded' | 'generated' }
  | {
      phase: 'end'
      moment: FillerMoment
      sound: string
      source: 'recorded' | 'generated'
      ms: number
      cut?: 'reply' | 'user' | 'cancelled'
    }
  | { phase: 'skip'; moment: FillerMoment; reason: FillerSkipReason; sound?: string; probability?: number }
  | { phase: 'load-error'; sound: string; source: 'recorded' | 'generated'; message: string }

export const DEFAULT_FILLER_PROBABILITY = 0.5
export const DEFAULT_THINKING_DELAY_MS = 700
export const DEFAULT_OPENING_DELAY_MS = 400
export const DEFAULT_FILLER_GRACE_MS = 200
export const DEFAULT_FILLER_FADE_OUT_MS = 80
export const DEFAULT_FILLER_MAX_PER_TURN = 1

export function isGeneratedFiller(sound: FillerSound): sound is GeneratedFiller {
  return typeof (sound as GeneratedFiller).text === 'string'
}

export function fillerSourceOf(sound: FillerSound): 'recorded' | 'generated' {
  return isGeneratedFiller(sound) ? 'generated' : 'recorded'
}

export function fillerIdOf(sound: FillerSound, index: number): string {
  if (sound.id?.trim()) return sound.id.trim()
  if (isGeneratedFiller(sound)) return sound.text
  if ('url' in sound && sound.url) return sound.url
  return sound.echoText?.trim() || `recorded#${index}`
}

export function matchesMoment(sound: FillerSound, moment: FillerMoment): boolean {
  return Array.isArray(sound.moment) ? sound.moment.includes(moment) : sound.moment === moment
}

/** Resolves the sound list for `language`: exact BCP 47 match first, then primary subtag. */
export function soundsForLanguage(
  sounds: Record<string, readonly FillerSound[]>,
  language: string,
): readonly FillerSound[] {
  const normalized = language.trim().toLowerCase()
  if (!normalized) return []
  const entries = Object.entries(sounds)
  const exact = entries.find(([key]) => key.trim().toLowerCase() === normalized)
  if (exact) return exact[1]
  const primary = normalized.split(/[-_]/)[0]
  if (!primary) return []
  const fallback = entries.find(([key]) => key.trim().toLowerCase() === primary)
  return fallback ? fallback[1] : []
}

type PreparedCandidate = {
  id: string
  sound: FillerSound
  source: 'recorded' | 'generated'
  audio: SpeechAudio
  weight: number
}

/** Weighted random choice that avoids repeating `lastId` when at least two candidates exist. */
export function pickFiller(
  candidates: readonly PreparedCandidate[],
  lastId: string | undefined,
  random: () => number,
): PreparedCandidate | undefined {
  const valid = candidates.filter((c) => Number.isFinite(c.weight) && c.weight > 0)
  if (valid.length === 0) return undefined
  let pool = valid
  if (valid.length > 1 && lastId !== undefined) {
    const withoutLast = valid.filter((c) => c.id !== lastId)
    if (withoutLast.length > 0) pool = withoutLast
  }
  const total = pool.reduce((sum, c) => sum + c.weight, 0)
  const roll = Math.max(0, Math.min(0.999999999999, random())) * total
  let acc = 0
  for (const item of pool) {
    acc += item.weight
    if (roll < acc) return item
  }
  return pool[pool.length - 1]
}

const isSpeechAudio = (value: SpeechAudio | Blob | ArrayBuffer): value is SpeechAudio =>
  typeof value === 'object' &&
  value !== null &&
  'samples' in value &&
  value.samples instanceof Float32Array &&
  typeof value.sampleRate === 'number'

const composeProsody = (base: Prosody | undefined, rate: number | undefined): Prosody => {
  const combined: Prosody = { ...base }
  if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
    combined.rate = (base?.rate ?? 1) * rate
  }
  return clampProsody(combined)
}

export type FillerHost = {
  getLanguage(): string
  getVoiceName(): string | undefined
  getEffects(): SpeechEffects | undefined
  getPlayer(): AudioPlayer
  /** Preferred TTS provider if ready, allowed by consent, and capable of `synthesize`. */
  getReadySynthesizer(): TextToSpeech | undefined
  willSpeakReplies(): boolean
  isReplySpeaking(): boolean
  hasConsent(purpose: string): boolean
  onFillingChange(filling: boolean): void
  registerEcho(text: string): { end(): void }
  onAudioEnded(): void
  pauseMicForFiller(): () => void
  emit(event: VoiceFillerEvent): void
}

type CacheEntry = { status: 'ready'; audio: SpeechAudio } | { status: 'failed' }

type PlayingFiller = {
  id: string
  moment: FillerMoment
  source: 'recorded' | 'generated'
  startedAt: number
  durationMs: number
  controller: AbortController
  cut?: 'reply' | 'user' | 'cancelled'
  done: Promise<void>
}

export type FillerController = {
  setOptions(options: VoiceFillersOptions | false | null | undefined): void
  warmUp(): void
  onTtsChanged(): void
  onLanguageChanged(): void
  onConsentChanged(): void
  onTurnStart(): void
  onReplyTextArrived(): void
  onFirstChunkSynthesizing(): void
  beforeReplyPlay(): Promise<void> | undefined
  onTurnEnd(phase: 'done' | 'error' | 'aborted' | 'unmatched'): void
  cancel(reason: 'user' | 'cancelled'): void
  unload(scope: 'all' | 'generated'): void
  dispose(): void
}

export function createFillerController(
  host: FillerHost,
  initial: VoiceFillersOptions | false | null | undefined,
): FillerController {
  let options: VoiceFillersOptions | undefined = initial ? initial : undefined
  let disposed = false

  /** Cached decoded audio for recorded fillers (survives TTS changes). */
  const recordedCache = new Map<FillerSound, CacheEntry>()
  /** Cached synthesized audio for generated fillers (cleared on TTS or language change). */
  const generatedCache = new Map<FillerSound, CacheEntry>()
  let recordedWarmController: AbortController | undefined
  let generatedWarmController: AbortController | undefined
  let generatedProvider: TextToSpeech | undefined

  let turnFillersPlayed = 0
  const turnMomentsUsed = new Set<FillerMoment>()
  let lastSoundId: string | undefined
  let pendingTimer: { moment: FillerMoment; timer: ReturnType<typeof setTimeout> } | undefined
  let playing: PlayingFiller | undefined

  const clearPending = (skipReason?: FillerSkipReason) => {
    const current = pendingTimer
    if (!current) return
    pendingTimer = undefined
    clearTimeout(current.timer)
    if (skipReason) host.emit({ phase: 'skip', moment: current.moment, reason: skipReason })
  }

  const abortWarmRecorded = () => {
    recordedWarmController?.abort()
    recordedWarmController = undefined
  }

  const abortWarmGenerated = () => {
    generatedWarmController?.abort()
    generatedWarmController = undefined
  }

  const warmRecorded = () => {
    abortWarmRecorded()
    const opts = options
    if (!opts || disposed) return
    const list = soundsForLanguage(opts.sounds, host.getLanguage())
    const recorded = list
      .map((sound, index) => ({ sound, index }))
      .filter(({ sound }) => !isGeneratedFiller(sound))
    if (recorded.length === 0) return

    const controller = new AbortController()
    recordedWarmController = controller
    const signal = controller.signal

    void (async () => {
      for (const { sound, index } of recorded) {
        if (signal.aborted || disposed) return
        if (recordedCache.has(sound)) continue
        const rec = sound as RecordedFiller
        const id = fillerIdOf(sound, index)
        try {
          let audio: SpeechAudio
          if ('audio' in rec && rec.audio !== undefined) {
            if (isSpeechAudio(rec.audio)) {
              audio = rec.audio
            } else if (rec.audio instanceof ArrayBuffer) {
              audio = await decodeAudio(rec.audio)
            } else {
              audio = await decodeAudio(await rec.audio.arrayBuffer())
            }
          } else {
            if (opts.consent && !host.hasConsent(opts.consent)) continue
            const response = await (opts.fetch ?? fetch)(rec.url, { signal })
            if (!response.ok) throw new Error(`Filler audio request failed with ${response.status}`)
            audio = await decodeAudio(await response.arrayBuffer())
          }
          if (signal.aborted || disposed) return
          recordedCache.set(sound, { status: 'ready', audio })
        } catch (error) {
          if (signal.aborted || disposed) return
          recordedCache.set(sound, { status: 'failed' })
          host.emit({
            phase: 'load-error',
            sound: id,
            source: 'recorded',
            message: (error as Error)?.message ?? String(error),
          })
        }
      }
    })()
  }

  const warmGenerated = () => {
    abortWarmGenerated()
    const opts = options
    if (!opts || disposed) return
    const provider = host.getReadySynthesizer()
    if (!provider) return
    if (generatedProvider && generatedProvider !== provider) {
      generatedCache.clear()
    }
    generatedProvider = provider

    const language = host.getLanguage()
    const list = soundsForLanguage(opts.sounds, language)
    const generated = list
      .map((sound, index) => ({ sound, index }))
      .filter(({ sound }) => isGeneratedFiller(sound))
    if (generated.length === 0) return

    const controller = new AbortController()
    generatedWarmController = controller
    const signal = controller.signal

    void (async () => {
      for (const { sound, index } of generated) {
        if (signal.aborted || disposed) return
        if (generatedCache.has(sound)) continue
        const gen = sound as GeneratedFiller
        const id = fillerIdOf(sound, index)
        try {
          const prosody = composeProsody(host.getEffects()?.prosody?.(), gen.rate)
          const plan = planProsody(provider.prosody, prosody, true)
          const audio = await provider.synthesize!(gen.text, {
            language,
            voice: host.getVoiceName(),
            signal,
            prosody: plan.synth,
          })
          if (signal.aborted || disposed) return
          generatedCache.set(sound, { status: 'ready', audio })
        } catch (error) {
          if (signal.aborted || disposed) return
          generatedCache.set(sound, { status: 'failed' })
          host.emit({
            phase: 'load-error',
            sound: id,
            source: 'generated',
            message: (error as Error)?.message ?? String(error),
          })
        }
      }
    })()
  }

  const warmUp = () => {
    warmRecorded()
    warmGenerated()
  }

  const readyCandidates = (moment: FillerMoment): PreparedCandidate[] => {
    const opts = options
    if (!opts) return []
    const list = soundsForLanguage(opts.sounds, host.getLanguage())
    const out: PreparedCandidate[] = []
    for (let i = 0; i < list.length; i++) {
      const sound = list[i]!
      if (!matchesMoment(sound, moment)) continue
      const generated = isGeneratedFiller(sound)
      if (generated && !host.getReadySynthesizer()) continue
      if (!generated && 'url' in sound && opts.consent && !host.hasConsent(opts.consent)) continue
      const cached = (generated ? generatedCache : recordedCache).get(sound)
      if (cached?.status !== 'ready') continue
      out.push({
        id: fillerIdOf(sound, i),
        sound,
        source: generated ? 'generated' : 'recorded',
        audio: cached.audio,
        weight: sound.weight ?? 1,
      })
    }
    return out
  }

  const playCandidate = (moment: FillerMoment, candidate: PreparedCandidate) => {
    const opts = options
    if (!opts || disposed) return
    const player = host.getPlayer()
    if (!player.isSupported()) {
      host.emit({ phase: 'skip', moment, reason: 'no-audio', sound: candidate.id })
      return
    }

    const useEffects = candidate.source === 'generated' || opts.effectsOnRecorded !== false
    const effects = useEffects ? host.getEffects() : undefined
    const genRate = isGeneratedFiller(candidate.sound) ? candidate.sound.rate : undefined
    const provider = candidate.source === 'generated' ? host.getReadySynthesizer() : undefined
    const plan = planProsody(provider?.prosody, useEffects ? composeProsody(effects?.prosody?.(), genRate) : {}, true)
    const speed = effects?.speed?.()
    const effectiveRate =
      (plan.playbackRate > 0 ? plan.playbackRate : 1) *
      (typeof speed === 'number' && Number.isFinite(speed) && speed > 0 ? speed : 1)
    const durationMs = (candidate.audio.samples.length / candidate.audio.sampleRate / effectiveRate) * 1000
    const fadeOutMs = opts.fadeOutMs ?? DEFAULT_FILLER_FADE_OUT_MS

    const controller = new AbortController()
    const startedAt = Date.now()
    const echoText = isGeneratedFiller(candidate.sound)
      ? (candidate.sound.echoText ?? candidate.sound.text)
      : candidate.sound.echoText
    const echoHandle = echoText?.trim() ? host.registerEcho(echoText.trim()) : undefined
    const resumeMic = host.pauseMicForFiller()

    turnMomentsUsed.add(moment)
    turnFillersPlayed++
    lastSoundId = candidate.id

    const entry: PlayingFiller = {
      id: candidate.id,
      moment,
      source: candidate.source,
      startedAt,
      durationMs,
      controller,
      done: Promise.resolve(),
    }
    playing = entry
    host.onFillingChange(true)
    host.emit({ phase: 'start', moment, sound: candidate.id, source: candidate.source })

    entry.done = player
      .play(candidate.audio, {
        effects,
        playbackRate: plan.playbackRate,
        gainDb: plan.gainDb,
        signal: controller.signal,
        fadeOutMs,
      })
      .then(() => {
        host.emit({
          phase: 'end',
          moment,
          sound: candidate.id,
          source: candidate.source,
          ms: Date.now() - startedAt,
          ...(entry.cut ? { cut: entry.cut } : {}),
        })
      })
      .catch((error) => {
        if (controller.signal.aborted) {
          host.emit({
            phase: 'end',
            moment,
            sound: candidate.id,
            source: candidate.source,
            ms: Date.now() - startedAt,
            ...(entry.cut ? { cut: entry.cut } : {}),
          })
          return
        }
        const blocked = error instanceof SpeechError && error.code === 'output-blocked'
        const name = (error as Error)?.name
        host.emit({
          phase: 'skip',
          moment,
          reason: blocked || name === 'NotAllowedError' ? 'output-blocked' : 'no-audio',
          sound: candidate.id,
        })
      })
      .finally(() => {
        echoHandle?.end()
        host.onAudioEnded()
        if (playing === entry) {
          playing = undefined
          host.onFillingChange(false)
        }
        resumeMic()
      })
  }

  const scheduleMoment = (moment: FillerMoment) => {
    const opts = options
    if (!opts || disposed) return
    if (!host.willSpeakReplies()) {
      host.emit({ phase: 'skip', moment, reason: 'not-speaking-replies' })
      return
    }
    const maxPerTurn = opts.maxPerTurn ?? DEFAULT_FILLER_MAX_PER_TURN
    if (turnMomentsUsed.has(moment) || turnFillersPlayed >= maxPerTurn) {
      host.emit({ phase: 'skip', moment, reason: 'turn-limit' })
      return
    }

    clearPending()
    const momentOpts = moment === 'thinking' ? opts.thinking : opts.opening
    const delayMs = Math.max(
      0,
      momentOpts?.delayMs ?? (moment === 'thinking' ? DEFAULT_THINKING_DELAY_MS : DEFAULT_OPENING_DELAY_MS),
    )

    const timer = setTimeout(() => {
      if (pendingTimer?.timer !== timer) return
      pendingTimer = undefined
      if (!options || disposed) return
      if (!host.willSpeakReplies()) {
        host.emit({ phase: 'skip', moment, reason: 'not-speaking-replies' })
        return
      }
      if (host.isReplySpeaking() || playing) return
      const currentMax = options.maxPerTurn ?? DEFAULT_FILLER_MAX_PER_TURN
      if (turnMomentsUsed.has(moment) || turnFillersPlayed >= currentMax) {
        host.emit({ phase: 'skip', moment, reason: 'turn-limit' })
        return
      }
      const rawProb = (moment === 'thinking' ? options.thinking?.probability : options.opening?.probability) ??
        options.probability ??
        DEFAULT_FILLER_PROBABILITY
      const probability = Math.max(0, Math.min(1, Number.isFinite(rawProb) ? rawProb : DEFAULT_FILLER_PROBABILITY))
      const random = options.random ?? Math.random
      if (probability <= 0 || (probability < 1 && random() >= probability)) {
        host.emit({ phase: 'skip', moment, reason: 'probability', probability })
        return
      }
      const candidates = readyCandidates(moment)
      const chosen = pickFiller(candidates, lastSoundId, random)
      if (!chosen) {
        host.emit({ phase: 'skip', moment, reason: 'no-audio' })
        return
      }
      playCandidate(moment, chosen)
    }, delayMs)
    pendingTimer = { moment, timer }
  }

  const cancel = (reason: 'user' | 'cancelled') => {
    clearPending('cancelled')
    if (!playing) return
    playing.cut = reason
    playing.controller.abort('immediate')
  }

  const beforeReplyPlay = (): Promise<void> | undefined => {
    if (pendingTimer) {
      clearPending(pendingTimer.moment === 'thinking' ? 'reply-arrived' : 'reply-ready')
    }
    const active = playing
    if (!active) return undefined
    const graceMs = Math.max(0, options?.graceMs ?? DEFAULT_FILLER_GRACE_MS)
    const elapsed = Date.now() - active.startedAt
    const remaining = active.durationMs - elapsed
    if (remaining <= graceMs) {
      return active.done
    }
    active.cut = 'reply'
    active.controller.abort('fade')
    return active.done
  }

  return {
    setOptions(next) {
      cancel('cancelled')
      abortWarmRecorded()
      abortWarmGenerated()
      options = next ? next : undefined
      // Drop cache entries no longer referenced by the new options.
      const keep = new Set<FillerSound>()
      if (options) {
        for (const list of Object.values(options.sounds)) {
          for (const sound of list) keep.add(sound)
        }
      }
      for (const sound of [...recordedCache.keys()]) if (!keep.has(sound)) recordedCache.delete(sound)
      for (const sound of [...generatedCache.keys()]) if (!keep.has(sound)) generatedCache.delete(sound)
      if (options) warmUp()
    },
    warmUp,
    onTtsChanged() {
      abortWarmGenerated()
      generatedCache.clear()
      generatedProvider = undefined
      if (playing?.source === 'generated') cancel('cancelled')
      warmGenerated()
    },
    onLanguageChanged() {
      abortWarmRecorded()
      abortWarmGenerated()
      generatedCache.clear()
      warmUp()
    },
    onConsentChanged() {
      if (!options) return
      if (options.consent && !host.hasConsent(options.consent)) {
        abortWarmRecorded()
        for (const sound of [...recordedCache.keys()]) {
          if ('url' in sound) recordedCache.delete(sound)
        }
        if (playing?.source === 'recorded') cancel('cancelled')
      } else {
        warmRecorded()
      }
      if (!host.getReadySynthesizer()) {
        abortWarmGenerated()
        generatedCache.clear()
        generatedProvider = undefined
        if (playing?.source === 'generated') cancel('cancelled')
      } else {
        warmGenerated()
      }
    },
    onTurnStart() {
      clearPending()
      if (playing) cancel('cancelled')
      turnFillersPlayed = 0
      turnMomentsUsed.clear()
      scheduleMoment('thinking')
    },
    onReplyTextArrived() {
      if (pendingTimer?.moment === 'thinking') clearPending('reply-arrived')
    },
    onFirstChunkSynthesizing() {
      scheduleMoment('opening')
    },
    beforeReplyPlay,
    onTurnEnd(phase) {
      if (pendingTimer?.moment === 'thinking') {
        clearPending(phase === 'done' ? 'reply-arrived' : 'cancelled')
      }
      if (phase !== 'done') {
        cancel('cancelled')
      }
    },
    cancel,
    unload(scope) {
      cancel('cancelled')
      abortWarmGenerated()
      generatedCache.clear()
      generatedProvider = undefined
      if (scope === 'all') {
        abortWarmRecorded()
        recordedCache.clear()
      }
    },
    dispose() {
      disposed = true
      cancel('cancelled')
      abortWarmRecorded()
      abortWarmGenerated()
      recordedCache.clear()
      generatedCache.clear()
    },
  }
}
