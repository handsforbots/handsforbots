import { definePlugin, textOf, type AssistantMessage, type PluginContext } from '@handsforbots/core'
import { createFillerController, type FillerController, type VoiceFillerEvent, type VoiceFillersOptions } from './fillers.js'
import { planProsody, webAudioPlayer, type ProsodyPlan } from './player.js'
import { textEchoFilter } from './providers/echo.js'
import { checkNoise, type NoiseReport, type NoiseThresholds } from './providers/noise.js'
import { createLevelGate, monitorLevel, type LevelGateOptions } from './providers/level.js'
import { startWordRun, type SpeechPosition, type VoiceWordEvent, type WordRun } from './word-run.js'
import { alignWords, CHARS_PER_SECOND, estimateWords, splitWords, voicedSpan, type TimedWord, type WordSpan, type WordTiming } from './words.js'
import {
  SpeechError,
  type AudioPlayer,
  type EchoFilter,
  type EndOfTurn,
  type SpeakOptions,
  type SpeechAudio,
  type SpeechAudioStream,
  type SpeechEffects,
  type SpeechErrorCode,
  type SpeechToText,
  type SpokenSentence,
  type SttSession,
  type TextToSpeech,
  type TtsTraceEvent,
  type TurnHistoryEntry,
  type WordAligner,
} from './types.js'

export type VoiceMode = 'push-to-talk' | 'hands-free'
export type InputModality = 'keyboard' | 'voice'
/** `auto`: answer with voice when the user spoke, with text when they typed. */
export type OutputPreference = 'auto' | 'voice' | 'text'
/** What the conversation is doing, for UIs to draw (ADR 0011, ADR 0032). */
export type VoicePhase = 'idle' | 'listening' | 'userSpeaking' | 'waitingEndOfTurn' | 'botFilling' | 'botSpeaking'

/** Where a speech provider is: providers without `load` are `ready` from the start. */
export type TtsStatus = {
  state: 'unloaded' | 'loading' | 'ready' | 'failed'
  /** Bytes downloaded so far. */
  loaded?: number
  total?: number
  error?: string
}

/**
 * When providers with a model (`load`) start downloading. `eager`: when the
 * plugin starts. `idle`: once the page is idle after that. `first-use`
 * (default): when the user turns the bot's voice on (`setOutput` with `voice`
 * or `auto`) or a reply is first spoken, whichever comes first; on mount when
 * the app sets `output: 'voice'` (speech is the default way to answer). `manual`: only on `loadSpeech()`.
 */
export type SpeechLoadStart = 'eager' | 'idle' | 'first-use' | 'manual'

/**
 * Speech while the preferred provider is not ready. `fallback` (default): the
 * next ready provider in the list speaks (the browser's voice, for instance).
 * `wait`: speech waits for the download in progress. `silent`: replies are
 * not spoken until it is ready. `hold`: while replies would be spoken and the
 * model is downloading, the kernel queue is paused (`ctx.pause('voice')`), so
 * text and speech come out together once it is ready.
 */
export type SpeechWhileLoading = 'fallback' | 'wait' | 'silent' | 'hold'

export type SpeechLoading = { start?: SpeechLoadStart; whileLoading?: SpeechWhileLoading }

export type VoiceState = {
  supported: { stt: boolean; tts: boolean }
  mode: VoiceMode
  phase: VoicePhase
  listening: boolean
  speaking: boolean
  /** A waiting filler sound is playing (ADR 0032). `speaking` stays false until the reply itself starts. */
  filling: boolean
  /** Live transcript while the user speaks (hands-free: the whole pending turn). */
  partial: string
  /**
   * Hands-free pause: when the last words were heard (epoch ms). Set together
   * with `endOfTurnAt`; draw the countdown from `pauseSince` to `endOfTurnAt`.
   */
  pauseSince?: number
  /**
   * When the pending hands-free turn will be sent if the user stays quiet
   * (epoch ms): the latest moment, counted from `pauseSince`.
   */
  endOfTurnAt?: number
  /**
   * When the end-of-turn model is asked whether the user finished (epoch ms).
   * Present only while the model may still send the turn before `endOfTurnAt`;
   * cleared once it answers "not finished" (then `endOfTurnAt` is exact) or
   * fails (then `endOfTurnAt` moves to the `silence` deadline).
   */
  endOfTurnCheckAt?: number
  /** The user talked over the last reply and cut it short. Cleared when the next reply starts. */
  interrupted: boolean
  /** Modality of the user's last trigger. */
  lastInput: InputModality
  output: OutputPreference
  /** Active providers. */
  stt?: string
  tts?: string
  /** Each speech provider by name: whether its model is downloaded, and how much of it. */
  ttsStatus: Record<string, TtsStatus>
  /** A sentence is being synthesized (models can take seconds before speech starts). */
  synthesizing: boolean
  /** End-of-turn provider in use, if any. */
  endOfTurn?: string
  /** Echo filter in use, if any. */
  echo?: string
  /** Speech effects in use, if any. */
  effects?: string
  /** Last noise check (`noise` option or `checkNoise()`). */
  noise?: NoiseReport
  /** A noise check is running: the microphone is being measured, not listened to. */
  checkingNoise: boolean
  /**
   * Hands-free was turned into push-to-talk because the room was too noisy.
   * Cleared when the mode is set again.
   */
  noiseFallback: boolean
  /** Level gate: the user's learned speech level (dBFS), once an utterance was accepted. */
  userLevelDb?: number
  error?: SpeechError
}

/**
 * Checks the room before hands-free listening (see the "Noisy rooms" section
 * of the conversation guide). Off unless configured: it opens the microphone for a moment.
 */
export type VoiceNoiseOptions = {
  /** `hands-free` (default): before hands-free listening starts. `manual`: only `checkNoise()`. */
  check?: 'hands-free' | 'manual'
  /** `push-to-talk` (default): switch to push-to-talk when too noisy and do not start listening. `warn`: only report. */
  tooNoisy?: 'push-to-talk' | 'warn'
  /** A report newer than this is reused instead of measuring again. Default 300000 (5 min). */
  maxAgeMs?: number
  /** Passed to `checkNoise`. */
  durationMs?: number
  /** Passed to `checkNoise`: wall-clock limit (ms) so a stalled audio graph cannot hang the check. */
  timeoutMs?: number
  /** Milliseconds to wait after the built-in noise check closes the microphone before starting the recognizer, avoiding audio-device contention. Default 100 (0 when `measure` is supplied); 0 disables. */
  settleMs?: number
  thresholds?: NoiseThresholds
  processing?: boolean
  /** Replaces the measurement (a model, a server, a test). Default `checkNoise`. */
  measure?: (signal: AbortSignal) => Promise<NoiseReport>
}

/** A noise check finished; `action` says what the voice did about it. */
export type VoiceNoiseEvent = { report: NoiseReport; action?: 'push-to-talk' }

/** What the level gate did, for debugging (levels in dBFS, no audio, no text). */
export type VoiceLevelEvent =
  | { event: 'monitor.open' }
  | { event: 'monitor.close' }
  | { event: 'learned'; levelDb: number; userLevelDb: number; gateDb: number }
  | { event: 'learn.skipped'; reason: 'bot-speech' | 'no-audio' }

export type ListenOptions = {
  /**
   * When a push-to-talk utterance ends. `silence` (default): the first pause
   * sends it. `stop`: keep listening across pauses and send everything said,
   * as one message, when `stop()` is called (hold-to-talk). Hands-free mode
   * ignores it.
   */
  until?: 'silence' | 'stop'
}

/** How long hands-free waits before sending what the user said (ms). */
export type TurnTiming = {
  /**
   * Without an end-of-turn provider (or when it fails): wait this long after the
   * last words. Pauses are counted from the last words heard (live transcripts
   * included), not from when the recognizer delivers its final result. Default 800.
   */
  silence?: number
  /** With a provider: ask it after this pause. Default 300. */
  minSilence?: number
  /** With a provider that says "not finished" (or a recognizer that decides): send anyway after this pause. Default 2000. */
  maxSilence?: number
  /** Probability from which the provider's answer counts as "finished". Default 0.5. */
  threshold?: number
  /** Longest wait for the provider's answer; past it, silence decides. Default 600. */
  timeout?: number
  /** Seconds of audio kept for audio providers. Default 8. */
  audioSeconds?: number
}

export type BargeInOptions = {
  /** Words a live transcript needs before it interrupts (a final result always can). Default 2. */
  minWords?: number
  /** Backchannels that never interrupt ("aham", "ok"…). Default: a list for the language. */
  ignore?: string[]
}

/** Level gate readings attached to a decision when the gate is on (dBFS). */
export type VoiceLevelReading = {
  /** Loud end of the audio heard in the lookback window. */
  levelDb?: number
  /** The user's learned level, if learned yet. */
  userLevelDb?: number
}

export type VoiceDecision =
  | ({ kind: 'interrupt'; text: string } & VoiceLevelReading)
  | {
      kind: 'ignore'
      text: string
      reason: 'backchannel' | 'too-short' | 'echo' | 'background'
      /** For `background`: the level heard and the user's learned level, in dBFS. */
      levelDb?: number
      userLevelDb?: number
      /** For backchannels: the reply being spoken and how many of its characters were spoken then (ADR 0015). */
      messageId?: string
      at?: number
    }
  | { kind: 'end-of-turn'; text: string; reason: 'stt' | 'model' | 'silence' | 'max-silence' | 'manual'; probability?: number }
  | { kind: 'end-of-turn-unavailable'; provider: string; reason: string }

/**
 * The life of one spoken chunk (a sentence or a whole short reply), for logs
 * and debugging: `start` without `end` or `error` means the voice went silent.
 */
export type VoiceSpeechEvent = (
  | { phase: 'start'; provider: string; chars: number }
  | { phase: 'end'; provider: string; ms: number; interrupted?: boolean }
  | { phase: 'error'; provider?: string; code: SpeechErrorCode; message: string }
  /** A chunk of a reply that was not spoken: no provider could speak it, or speech was cancelled first. */
  | { phase: 'skip'; reason: 'no-provider' | 'cancelled' }
) &
  Partial<SpokenRange>

/**
 * Where a chunk of an assistant reply sits in its text: `from` (inclusive) and
 * `to` (exclusive) are UTF-16 positions into the message's text. Chunks from
 * `speak(text)` have none.
 */
export type SpokenRange = { messageId: string; from: number; to: number }

/** Whether a reply will be spoken, decided when its first text arrives (from the output preference). */
export type VoiceTrackEvent = { messageId: string; speak: boolean }

/**
 * A speech provider's model and internals, for logs and debugging: the voice
 * plugin reports `load.start`, `load.progress` (each quarter of the download),
 * `load.done`, `load.error`, `load.aborted` and `speech.while-loading` (a
 * chunk asked for before the model is ready: `action` `fallback` with `to`,
 * `wait` or `silent`, and the `policy` that chose it); the rest comes from the
 * provider's own `trace` (`workerTTS`: the worker's life and each request).
 */
export type VoiceTtsEvent = { provider: string } & TtsTraceEvent

export type VoiceService = {
  getState(): VoiceState
  subscribe(listener: () => void): () => void
  /** Start listening (push-to-talk press, mic button, hands-free on). */
  listen(options?: ListenOptions): Promise<void>
  /** Stop listening; the current utterance is still transcribed and sent. */
  stop(): void
  /** Stop listening and discard the current utterance: nothing is sent. */
  cancel(): void
  /** Hands-free: send the pending turn now, without waiting for the silence. */
  endTurn(): void
  /** Hands-free: discard the pending turn and keep listening. */
  discardTurn(): void
  toggle(): Promise<void>
  setMode(mode: VoiceMode): void
  setOutput(output: OutputPreference): void
  /** Turns the end-of-turn model on (a provider) or off (`null`: silence only). */
  setEndOfTurn(provider: EndOfTurn | null): void
  /** Replaces the echo filter, or turns it off (`null`). */
  setEcho(filter: EchoFilter | null): void
  /** Changes timings and barge-in at runtime. */
  configure(options: { turn?: TurnTiming; bargeIn?: boolean | BargeInOptions }): void
  speak(text: string): Promise<void>
  cancelSpeech(): void
  /**
   * Starts downloading a provider's model now (by name; default: the preferred
   * one). Resolves `true` when it is ready, `false` if it failed (the error is
   * in `ttsStatus` and on the `error` event). Calling it again after a failure retries.
   */
  loadSpeech(name?: string): Promise<boolean>
  /** Replaces the speech providers (the user picked another voice or model). */
  setTTS(tts: TextToSpeech | TextToSpeech[]): Promise<void>
  /**
   * Unloads models/resources for matching providers (`'all'`, `'stt'`, `'tts'`,
   * `'align'`, `'fillers'`, or a provider `name`), stopping active speech/listening for those
   * roles and resetting `ttsStatus` so unloaded TTS models can reload on next use.
   */
  unload(target?: 'all' | 'stt' | 'tts' | 'align' | 'fillers' | string): Promise<void>
  /** Dynamically swaps or disables (`false`) STT, TTS, or aligner providers, unloading replaced ones. */
  setProviders(patch: {
    stt?: SpeechToText | SpeechToText[] | false
    tts?: TextToSpeech | TextToSpeech[] | false
    align?: WordAligner | WordAlignment | false
  }): Promise<void>
  /** Replaces the speech effects, or turns them off (`null`). */
  setEffects(effects: SpeechEffects | null): void
  /** Replaces or disables (`false` / `null`) waiting filler sounds at runtime (ADR 0032). */
  setFillers(fillers: VoiceFillersOptions | false | null): void
  /** Changes the active BCP 47 language at runtime (regenerates cached generated fillers). */
  setLanguage(language: string): void
  /** Allows audio playback: call it inside a click if speech may start long after it. */
  unlockAudio(): void
  /** Whether a reply arriving now would be spoken (`output` is `voice`, or `auto` after voice input). */
  willSpeakReplies(): boolean
  /**
   * The chunk being spoken now, with its words, the current one and how much
   * of it was said (ADR 0020); `undefined` when the voice is silent. Cheap:
   * call it on each animation frame.
   */
  getSpeechPosition(): SpeechPosition | undefined
  /** The words of `text` as word timings and captions split it (runs of non-space characters). */
  wordsOf(text: string): WordSpan[]
  /**
   * Measures the room now (the microphone opens for a moment) and stores the
   * report in `noise`. Resolves `undefined` if the measurement failed (the
   * error goes to the `error` event, `source: 'voice:noise'`).
   */
  checkNoise(): Promise<NoiseReport | undefined>
}

declare module '@handsforbots/core' {
  interface Services {
    voice: VoiceService
  }
  interface Events {
    /** Why the voice interrupted, ignored or ended a turn (for logs and debugging). */
    'voice.decision': VoiceDecision
    /** Each spoken chunk starting, ending, failing or skipped; chunks of a reply carry `messageId`, `from` and `to`. */
    'voice.speech': VoiceSpeechEvent
    /** A reply's text started arriving: whether it will be spoken (for UIs that sync with speech, like cues). */
    'voice.track': VoiceTrackEvent
    /** Word by word progress of each spoken chunk (ADR 0020): `chunk`, `word`, `gap`, `end`. */
    'voice.word': VoiceWordEvent
    /** Each speech provider loading its model and, when it traces, its internals (for logs and debugging). */
    'voice.tts': VoiceTtsEvent
    /** A noise check finished, and what the voice did about it. */
    'voice.noise': VoiceNoiseEvent
    /** The level gate opened or closed its monitor, learned the user's level, or skipped learning. */
    'voice.level': VoiceLevelEvent
    /** Waiting filler sounds: played, skipped, cut, or failed to load (ADR 0032). */
    'voice.filler': VoiceFillerEvent
  }
}

export type VoiceOptions = {
  /** Providers in order of preference; the next is tried when one is unsupported or fails. */
  stt?: SpeechToText | SpeechToText[]
  tts?: TextToSpeech | TextToSpeech[]
  /** BCP 47, e.g. 'pt-BR'. Default: the document language or 'en-US'. */
  language?: string
  mode?: VoiceMode
  output?: OutputPreference
  /**
   * Talking over the bot interrupts it: the speech stops, the reply is
   * cancelled and cut where it was heard. Default true.
   */
  bargeIn?: boolean | BargeInOptions
  /** Hands-free: decides whether a pause ends the turn. Without it, silence alone does. */
  endOfTurn?: EndOfTurn | null
  /**
   * Drops what the microphone hears of the bot's own speech, so it neither
   * interrupts nor answers itself. Default `textEchoFilter()`; `false` turns it
   * off; pass your own `EchoFilter` to replace it.
   */
  echo?: EchoFilter | false
  turn?: TurnTiming
  voiceName?: string
  /** When models download and what speech does meanwhile. Default `{ start: 'first-use', whileLoading: 'fallback' }`. */
  load?: SpeechLoading
  /** Effects on synthesized speech; `speechSynthesis` only gets their prosody. */
  effects?: SpeechEffects | null
  /** Plays synthesized speech. Default `webAudioPlayer()`. */
  player?: AudioPlayer
  /**
   * Backchannels heard over the bot ("hum", "aham") go to the backend on the
   * next turn as the one-turn context signal `voice.reactions`, with where in
   * the reply each came (ADR 0015). They never interrupt. Default true.
   */
  reactions?: boolean
  /**
   * Measures the room before hands-free listening and falls back to
   * push-to-talk when it is too noisy. `true` for the defaults. Off by default.
   */
  noise?: boolean | VoiceNoiseOptions
  /**
   * Hands-free: drops voices quieter than the user's own (TV, people nearby)
   * by loudness, learned from the user's accepted utterances. Opens a second
   * microphone capture while listening. `true` for the defaults. Off by default.
   */
  levelGate?: boolean | LevelGateOptions
  /**
   * Measures word timings in synthesized audio that came without them (ADR
   * 0020), for captions. Off by default.
   */
  align?: WordAligner | WordAlignment | null
  /**
   * Short waiting interjections while waiting for the model or speech
   * synthesis (ADR 0032). Off by default.
   */
  fillers?: VoiceFillersOptions | false | null
}

export type WordAlignment = {
  aligner: WordAligner
  /**
   * Milliseconds a sentence may wait for its alignment before it plays with
   * the estimate. Default 0: speech never waits, and an alignment that comes
   * while the sentence plays revises its words (`voice.word` `chunk` with
   * `revised: true`).
   */
  waitMs?: number
}

const toArray = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value])

const BACKCHANNELS: Record<string, string[]> = {
  pt: ['aham', 'uhum', 'hum', 'hm', 'hmm', 'ah', 'ahn', 'é', 'tá', 'ta', 'ok', 'okay', 'sei', 'certo', 'entendi', 'beleza'],
  en: ['uh huh', 'uh-huh', 'mhm', 'mm', 'hmm', 'hm', 'uh', 'um', 'ah', 'yeah', 'yep', 'ok', 'okay', 'right', 'sure', 'i see'],
  es: ['ajá', 'aja', 'mhm', 'eh', 'ah', 'vale', 'ok', 'claro', 'ya'],
}

const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[.,!?¡¿…;:"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
const wordsOf = (text: string) => normalize(text).split(' ').filter(Boolean)

/** End of the first complete sentence in `text` after `from`, or -1. */
function sentenceEnd(text: string, from: number): number {
  const pattern = /[.!?…]+["')\]]*(?=\s)|\n/g
  pattern.lastIndex = from
  const match = pattern.exec(text)
  return match ? match.index + match[0].length : -1
}

export const voice = definePlugin<VoiceOptions | undefined>({
  name: 'voice',
  provides: ['voice'],
  async apply(ctx, options = {}) {
    const service = await createVoice(ctx, options)
    ctx.provide('voice', service)
  },
})

async function supportedOf<T extends { isSupported(): boolean | Promise<boolean> }>(providers: T[]): Promise<T[]> {
  const checks = await Promise.all(providers.map(async (p) => ({ p, ok: await Promise.resolve(p.isSupported()).catch(() => false) })))
  return checks.filter((c) => c.ok).map((c) => c.p)
}

export async function createVoice(ctx: PluginContext, options: VoiceOptions): Promise<VoiceService> {
  let language =
    options.language || (typeof document !== 'undefined' && document.documentElement.lang) || 'en-US'
  let sttProviders = await supportedOf(toArray(options.stt))
  const player = options.player ?? webAudioPlayer()
  let alignment: WordAlignment | undefined =
    options.align ? ('aligner' in options.align ? options.align : { aligner: options.align }) : undefined
  let aligner =
    alignment && (await Promise.resolve(alignment.aligner.isSupported?.() ?? true).catch(() => false)) ? alignment.aligner : undefined
  const canStream = (p: TextToSpeech) => !!p.synthesizeStream && !!player.playStream && player.isSupported()
  const playable = (p: TextToSpeech) => !!p.speak || (player.isSupported() && (!!p.synthesize || canStream(p)))
  let ttsProviders = (await supportedOf(toArray(options.tts))).filter(playable)
  const allowed = (provider: { consent?: string }) => !provider.consent || ctx.app.consent.granted(provider.consent)
  const consentBlocked = (provider: { consent?: string } | undefined) => !!provider?.consent && !ctx.app.consent.granted(provider.consent)

  let bargeIn = options.bargeIn !== false
  let bargeInOptions: BargeInOptions = typeof options.bargeIn === 'object' ? options.bargeIn : {}
  let timing: TurnTiming = { ...options.turn }
  const ms = {
    silence: () => timing.silence ?? 800,
    minSilence: () => timing.minSilence ?? 300,
    maxSilence: () => timing.maxSilence ?? 2000,
    threshold: () => timing.threshold ?? 0.5,
    timeout: () => timing.timeout ?? 600,
  }
  const backchannels = () =>
    new Set((bargeInOptions.ignore ?? BACKCHANNELS[language.slice(0, 2).toLowerCase()] ?? BACKCHANNELS.en!).map(normalize))

  const phaseOf = (s: VoiceState): VoicePhase =>
    s.listening && s.partial && s.endOfTurnAt === undefined
      ? 'userSpeaking'
      : s.endOfTurnAt !== undefined
        ? 'waitingEndOfTurn'
        : s.speaking
          ? 'botSpeaking'
          : s.filling
            ? 'botFilling'
            : s.listening
              ? 'listening'
              : 'idle'

  let state: VoiceState = {
    supported: { stt: sttProviders.length > 0, tts: ttsProviders.length > 0 },
    mode: options.mode ?? 'push-to-talk',
    phase: 'idle',
    listening: false,
    speaking: false,
    filling: false,
    partial: '',
    interrupted: false,
    lastInput: 'keyboard',
    output: options.output ?? 'auto',
    stt: sttProviders[0]?.name,
    tts: ttsProviders[0]?.name,
    ttsStatus: {},
    synthesizing: false,
    effects: options.effects?.name,
    checkingNoise: false,
    noiseFallback: false,
  }
  let echo: EchoFilter | undefined = options.echo === false ? undefined : (options.echo ?? textEchoFilter())
  state.echo = echo?.name
  const listeners = new Set<() => void>()
  /** When the bot last stopped speaking (epoch ms): its voice may still be in the level window. */
  let spokeUntil = 0
  const set = (patch: Partial<VoiceState>) => {
    const next = { ...state, ...patch }
    if (state.speaking && !next.speaking) spokeUntil = Date.now()
    state = { ...next, phase: phaseOf(next) }
    for (const listener of listeners) listener()
  }
  const decide = (decision: VoiceDecision) => ctx.emit('voice.decision', decision)

  /* Noise check ---------------------------------------------------------- */

  const noiseOptions: VoiceNoiseOptions | undefined =
    options.noise === true ? {} : options.noise ? options.noise : undefined
  type NoiseRun = {
    controller: AbortController
    forListen: boolean
    done: Promise<NoiseReport | undefined>
  }
  let noiseRun: NoiseRun | undefined
  let noiseAt = 0

  const waitAbortable = (delayMs: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal.aborted || delayMs <= 0) return resolve()
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, delayMs)
      signal.addEventListener('abort', onAbort, { once: true })
    })

  const abortNoise = () => {
    const run = noiseRun
    noiseRun = undefined
    run?.controller.abort()
  }

  const startNoiseRun = (forListen: boolean): NoiseRun => {
    const controller = new AbortController()
    const opts = noiseOptions ?? {}
    const measure =
      opts.measure ??
      ((signal: AbortSignal) =>
        checkNoise({
          durationMs: opts.durationMs,
          timeoutMs: opts.timeoutMs,
          thresholds: opts.thresholds,
          processing: opts.processing,
          signal,
        }))
    set({ checkingNoise: true })
    const run: NoiseRun = {
      controller,
      forListen,
      done: Promise.resolve(undefined),
    }
    noiseRun = run
    const finishRun = () => {
      const current = noiseRun === run
      if (current) noiseRun = undefined
      return current
    }
    run.done = (async () => {
      let report: NoiseReport | undefined
      try {
        report = await measure(controller.signal)
      } catch (error) {
        if (!controller.signal.aborted) ctx.emit('error', { error, source: 'voice:noise' })
      }

      if (!run.forListen) {
        const current = finishRun()
        if (controller.signal.aborted) {
          if (current && state.checkingNoise) set({ checkingNoise: false })
          return undefined
        }
        if (report) noiseAt = Date.now()
        set({ ...(report ? { noise: report } : {}), checkingNoise: false })
        if (report) ctx.emit('voice.noise', { report })
        return report
      }

      if (controller.signal.aborted || !wantListening) {
        const current = finishRun()
        if (current && state.checkingNoise) {
          if (report) noiseAt = Date.now()
          set({ ...(report ? { noise: report } : {}), checkingNoise: false })
        }
        return undefined
      }

      if (report && report.verdict === 'too-noisy' && (opts.tooNoisy ?? 'push-to-talk') !== 'warn') {
        finishRun()
        wantListening = false
        noiseAt = Date.now()
        set({ noise: report, checkingNoise: false, mode: 'push-to-talk', noiseFallback: true })
        ctx.emit('voice.noise', { report, action: 'push-to-talk' })
        return report
      }

      const settle = opts.settleMs ?? (opts.measure ? 0 : 100)
      if (settle > 0) await waitAbortable(settle, controller.signal)
      const current = finishRun()

      if (controller.signal.aborted || !wantListening || active) {
        if (current && state.checkingNoise) {
          if (report) noiseAt = Date.now()
          set({ ...(report ? { noise: report } : {}), checkingNoise: false })
        }
        return undefined
      }

      if (report) noiseAt = Date.now()
      openMonitor()
      await startSession(
        { ...(report ? { noise: report } : {}), checkingNoise: false },
        report ? () => ctx.emit('voice.noise', { report }) : undefined,
        true,
      )
      return report
    })()
    return run
  }

  /** Shows the error in the state (for the UI) and on the kernel bus (for the developer). */
  const fail = (error: SpeechError, patch: Partial<VoiceState> = {}, source = 'voice') => {
    set({ ...patch, error })
    ctx.emit('error', { error, source })
  }

  /* ---------------------------------------------------------------------- */
  /* End-of-turn model                                                      */
  /* ---------------------------------------------------------------------- */

  let endOfTurn: EndOfTurn | undefined
  /** Ready to be asked: supported and loaded. */
  let endOfTurnReady = false
  const setEndOfTurn = async (provider: EndOfTurn | null | undefined) => {
    endOfTurn = provider ?? undefined
    endOfTurnReady = false
    set({ endOfTurn: endOfTurn?.name })
    if (!provider) return
    try {
      if (!(await provider.isSupported())) throw new Error('not supported')
      await provider.load?.()
      if (endOfTurn === provider) endOfTurnReady = true
    } catch (error) {
      if (endOfTurn === provider) decide({ kind: 'end-of-turn-unavailable', provider: provider.name, reason: (error as Error)?.message ?? 'failed' })
    }
  }
  void setEndOfTurn(options.endOfTurn)

  /** Recent microphone audio, for audio models. */
  let audioFrames: Float32Array[] = []
  let audioRate = 16000
  const keepAudio = (samples: Float32Array, sampleRate: number) => {
    if (endOfTurn?.input !== 'audio') return
    audioRate = sampleRate
    audioFrames.push(samples)
    const max = (timing.audioSeconds ?? 8) * sampleRate
    let total = audioFrames.reduce((sum, f) => sum + f.length, 0)
    while (total - audioFrames[0]!.length >= max) total -= audioFrames.shift()!.length
  }
  const recentAudio = () => {
    const samples = new Float32Array(audioFrames.reduce((sum, f) => sum + f.length, 0))
    let offset = 0
    for (const frame of audioFrames) {
      samples.set(frame, offset)
      offset += frame.length
    }
    return { samples, sampleRate: audioRate }
  }

  const historyFor = (turns: number): TurnHistoryEntry[] =>
    ctx.app.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role as TurnHistoryEntry['role'], text: textOf(m) }))
      .filter((m) => m.text)
      .slice(-turns)

  /* ---------------------------------------------------------------------- */
  /* Hands-free turn: finals accumulate until the end of the turn           */
  /* ---------------------------------------------------------------------- */

  type Turn = {
    texts: string[]
    live: string
    confidence?: number
    stt?: string
    /** When the live transcript last changed in the utterance being recognized (0: none yet). */
    heardAt: number
    /** When the last words of the pending turn were heard: where the pause starts. */
    pauseSince: number
  }
  let turn: Turn = { texts: [], live: '', heardAt: 0, pauseSince: 0 }
  /** State with no pause being timed. */
  const noPause = { pauseSince: undefined, endOfTurnAt: undefined, endOfTurnCheckAt: undefined } as const
  let turnTimer: ReturnType<typeof setTimeout> | undefined
  let askTimer: ReturnType<typeof setTimeout> | undefined
  let asking: AbortController | undefined
  const cache = new Map<string, number>()
  /** The user already cut the reply during this turn. */
  let bargedIn = false
  /** Live words sent before the recognizer finalized them: their late final is dropped. */
  let sentLive = ''

  const turnText = (live = turn.live) => [...turn.texts, live].filter(Boolean).join(' ')
  const clearTurnTimers = () => {
    clearTimeout(turnTimer)
    clearTimeout(askTimer)
    asking?.abort()
    asking = undefined
  }

  const sendTurn = (reason: Extract<VoiceDecision, { kind: 'end-of-turn' }>['reason'], probability?: number) => {
    clearTurnTimers()
    const text = turnText('')
    const done = turn
    turn = { texts: [], live: turn.live, heardAt: turn.live ? turn.heardAt : 0, pauseSince: 0 }
    bargedIn = false
    set({ ...noPause, partial: turn.live })
    if (!text) return
    decide({ kind: 'end-of-turn', text, reason, probability })
    ctx.signal({
      modality: 'transcript',
      parts: [{ type: 'text', text }],
      source: 'voice',
      meta: { confidence: done.confidence, stt: done.stt, language },
    })
  }

  const discardPending = () => {
    clearTurnTimers()
    turn = { texts: [], live: '', heardAt: 0, pauseSince: 0 }
    bargedIn = false
    set({ ...noPause, partial: '' })
  }

  /** Waits after a final result, asking the model if there is one. The pause counts from the last words heard. */
  const scheduleEndOfTurn = (sttDecides: boolean) => {
    clearTurnTimers()
    const at = turn.pauseSince
    const model =
      !sttDecides && endOfTurn && endOfTurnReady && allowed(endOfTurn) && (endOfTurn.input === 'text' || audioFrames.length > 0)
        ? endOfTurn
        : undefined
    /** Publishes the whole pause in one update, so the UI never sees half of it. */
    const wait = (delay: number, reason: 'silence' | 'max-silence', checkAt?: number) => {
      clearTimeout(turnTimer)
      const deadline = at + delay
      set({ pauseSince: at, endOfTurnAt: deadline, endOfTurnCheckAt: checkAt })
      turnTimer = setTimeout(() => sendTurn(reason), Math.max(0, deadline - Date.now()))
    }
    if (!model) return wait(sttDecides ? ms.maxSilence() : ms.silence(), sttDecides ? 'max-silence' : 'silence')

    wait(ms.maxSilence(), 'max-silence', at + ms.minSilence())
    askTimer = setTimeout(async () => {
      const text = turnText('')
      const controller = new AbortController()
      asking = controller
      let probability = cache.get(text)
      if (probability === undefined) {
        const timeout = new Promise<undefined>((resolve) => setTimeout(resolve, ms.timeout()))
        const prediction = Promise.resolve()
          .then(() =>
            model.predict(
              {
                partial: text,
                history: historyFor(model.historyTurns ?? 6),
                language,
                audio: model.input === 'audio' ? recentAudio() : undefined,
              },
              controller.signal,
            ),
          )
          .catch((error) => {
            if (!controller.signal.aborted) ctx.emit('error', { error, source: `voice:end-of-turn:${model.name}` })
            return undefined
          })
        probability = await Promise.race([prediction, timeout])
        if (probability !== undefined) {
          cache.clear()
          cache.set(text, probability)
        }
      }
      if (controller.signal.aborted || asking !== controller) return
      asking = undefined
      if (probability === undefined) {
        controller.abort()
        wait(ms.silence(), 'silence') // the model failed or is slow: silence decides (often at once)
      } else if (probability >= ms.threshold()) {
        sendTurn('model', probability)
      } else {
        set({ endOfTurnCheckAt: undefined }) // not finished: endOfTurnAt is now exact
      }
    }, Math.max(0, at + ms.minSilence() - Date.now()))
  }

  /* ---------------------------------------------------------------------- */
  /* Echo: the bot's own speech coming back through the microphone          */
  /* ---------------------------------------------------------------------- */

  /** Sentences spoken recently, oldest first. */
  let speech: SpokenSentence[] = []
  const recentSpeech = () => {
    const since = Date.now() - (echo?.tail ?? 2000)
    speech = speech.filter((s) => s.endedAt === undefined || s.endedAt >= since)
    return speech
  }

  /** What the user said in `text`, without the bot's voice ('' when it was all echo). */
  const withoutEcho = (text: string, final: boolean): string => {
    if (!echo || !text.trim()) return text
    const recent = recentSpeech()
    if (recent.length === 0) return text
    try {
      return echo.filter({ text, final, speech: [...recent], language })
    } catch (error) {
      ctx.emit('error', { error, source: `voice:echo:${echo.name}` })
      return text
    }
  }

  /* Level gate ----------------------------------------------------------- */

  const gateOptions: LevelGateOptions | undefined =
    options.levelGate === true ? {} : options.levelGate ? options.levelGate : undefined
  const levelGate = gateOptions ? createLevelGate(gateOptions) : undefined
  let monitor: { close?: () => void; closed: boolean } | undefined

  const openMonitor = () => {
    if (!levelGate || monitor || state.mode !== 'hands-free') return
    const entry: { close?: () => void; closed: boolean } = { closed: false }
    monitor = entry
    const open = gateOptions?.open ?? ((onLevel: (db: number) => void) => monitorLevel(onLevel))
    // The bot's own voice is not the user's: it is measured, but never learned from.
    open((db) => levelGate.push(db))
      .then((close) => {
        if (entry.closed) return close()
        entry.close = close
        ctx.emit('voice.level', { event: 'monitor.open' })
      })
      .catch((error) => {
        if (monitor === entry) monitor = undefined
        ctx.emit('error', { error, source: 'voice:level-gate' })
      })
  }
  const closeMonitor = () => {
    const entry = monitor
    monitor = undefined
    if (!entry) return
    entry.closed = true
    if (!entry.close) return
    entry.close()
    ctx.emit('voice.level', { event: 'monitor.close' })
  }

  /**
   * Hands-free text that came from a voice quieter than the user's: '' when
   * the gate drops it. Push-to-talk is never gated: the user is pressing.
   */
  const withoutBackground = (text: string, final: boolean): string => {
    if (!levelGate || !monitor || !text.trim() || state.mode !== 'hands-free') return text
    if ((gateOptions?.scope ?? 'barge-in') === 'barge-in' && !botAnswering()) return text
    if (levelGate.judge() !== 'background') return text
    if (final) {
      decide({
        kind: 'ignore',
        text,
        reason: 'background',
        levelDb: levelGate.peak(),
        userLevelDb: levelGate.userLevelDb,
      })
    }
    return ''
  }

  /** Levels for a decision, when the gate is listening. */
  const levelReading = (): VoiceLevelReading =>
    levelGate && monitor ? { levelDb: levelGate.peak(), userLevelDb: levelGate.userLevelDb } : {}

  /** An utterance from the user was accepted: learn how loud they speak. */
  const learnLevel = () => {
    if (!levelGate || !monitor) return
    // The window must hold the user's voice, not the bot's.
    if (state.speaking || Date.now() - spokeUntil < (gateOptions?.lookbackMs ?? 3000)) {
      ctx.emit('voice.level', { event: 'learn.skipped', reason: 'bot-speech' })
      return
    }
    const levelDb = levelGate.peak()
    if (levelDb === undefined) {
      ctx.emit('voice.level', { event: 'learn.skipped', reason: 'no-audio' })
      return
    }
    levelGate.learn()
    const userLevelDb = levelGate.userLevelDb!
    ctx.emit('voice.level', { event: 'learned', levelDb, userLevelDb, gateDb: levelGate.gateDb! })
    if (userLevelDb !== state.userLevelDb) set({ userLevelDb })
  }

  /* ---------------------------------------------------------------------- */
  /* Barge-in                                                               */
  /* ---------------------------------------------------------------------- */

  /** The bot is answering: speaking, or showing a reply as it streams. */
  const botAnswering = () => {
    if (state.speaking) return true
    if (!ctx.app.busy) return false
    const last = ctx.app.messages.at(-1)
    return last?.role === 'assistant' && !!last.streaming && !!textOf(last)
  }

  /** Reactions to the reply being spoken, sent with the next turn (ADR 0015). */
  let reactions: { messageId: string; reactions: Array<{ at: number; text: string }> } | undefined
  const react = (text: string) => {
    const message = ctx.app.messages.at(-1)
    const messageId = message?.role === 'assistant' ? message.id : undefined
    const at = messageId === undefined ? undefined : (tracks.get(messageId)?.spoken ?? 0)
    decide({ kind: 'ignore', text, reason: 'backchannel', ...(messageId === undefined ? {} : { messageId, at }) })
    if (options.reactions === false || messageId === undefined || at === undefined) return
    if (reactions?.messageId !== messageId || !ctx.app.context.some((s) => s.key === 'voice.reactions')) {
      reactions = { messageId, reactions: [] }
    }
    reactions.reactions.push({ at, text })
    ctx.app.signal({
      kind: 'context',
      key: 'voice.reactions',
      once: true,
      modality: 'transcript',
      source: 'voice',
      parts: [{ type: 'data', name: 'reactions', value: structuredClone(reactions) }],
    })
  }

  /**
   * Whether speech heard while the bot answers should cut it. Returns false
   * for text to drop (a backchannel over the bot).
   */
  const bargeInCheck = (text: string, final: boolean): 'interrupted' | 'ignored' | 'pending' | 'none' => {
    if (!bargeIn || bargedIn || !botAnswering()) return 'none'
    const words = wordsOf(text)
    if (words.length === 0) return 'pending'
    const ignore = backchannels()
    if (ignore.has(words.join(' ')) || words.every((w) => ignore.has(w))) {
      if (final) react(text)
      return final ? 'ignored' : 'pending'
    }
    if (!final && words.length < (bargeInOptions.minWords ?? 2)) return 'pending'
    bargedIn = true
    decide({ kind: 'interrupt', text, ...levelReading() })
    // Interrupt first: the interceptor reads how much was spoken before speech stops.
    void ctx.app.interrupt({ by: 'voice' })
    service.cancelSpeech()
    set({ interrupted: true })
    return 'interrupted'
  }

  /* ---------------------------------------------------------------------- */
  /* Recognition sessions                                                   */
  /* ---------------------------------------------------------------------- */

  let sttIndex = 0
  /** A hold-to-talk press: finals accumulate until release, then go out as one signal. */
  type Held = { texts: string[]; confidence?: number; stt?: string; done: boolean }
  /** The live recognition session; older sessions may still flush a final result. */
  type Active = {
    session?: SttSession
    stopping: boolean
    discarded?: boolean
    held?: Held
    killTimer?: ReturnType<typeof setTimeout>
  }
  let active: Active | undefined
  /** The press in progress, while the user still holds. */
  let holding: Held | undefined
  let wantListening = false
  let pausedForSpeech = false
  let restartTimer: ReturnType<typeof setTimeout> | undefined

  const heldText = (held: Held, partial?: string) => [...held.texts, partial].filter(Boolean).join(' ')

  /** Ends a hold-to-talk press: sends what was said, once. */
  const release = (held: Held, send = true) => {
    if (holding === held) holding = undefined
    if (held.done) return
    held.done = true
    const text = heldText(held)
    if (!send || !text) return
    ctx.signal({
      modality: 'transcript',
      parts: [{ type: 'text', text }],
      source: 'voice',
      meta: { confidence: held.confidence, stt: held.stt, language },
    })
  }

  const nextProvider = () => {
    while (sttIndex < sttProviders.length && !allowed(sttProviders[sttIndex]!)) sttIndex++
    return sttProviders[sttIndex]
  }
  const hasFallbackAfter = () => sttProviders.slice(sttIndex + 1).some(allowed)

  const restartListeningAfterConsent = () => {
    sttIndex = 0
    if (wantListening && nextProvider()) {
      void startSession()
    } else {
      wantListening = false
      closeMonitor()
      set({ listening: false, partial: state.mode === 'hands-free' ? turnText() : '' })
    }
  }

  const onEndOfTurnConsentRevoked = () => {
    if (!endOfTurn || !consentBlocked(endOfTurn)) return
    clearTurnTimers()
    decide({ kind: 'end-of-turn-unavailable', provider: endOfTurn.name, reason: 'consent denied' })
    if (state.mode !== 'hands-free' || (!turn.texts.length && !turn.live)) return
    const provider = state.stt ? sttProviders.find((p) => p.name === state.stt) : undefined
    scheduleEndOfTurn(!!provider?.capabilities.endOfTurn)
  }

  const revokeActiveStt = () => {
    sentLive = ''
    discardPending()
    clearTimeout(restartTimer)
    if (holding) release(holding, false)
    if (!active) return
    if (active.held) {
      release(active.held, false)
      active.held = undefined
    }
    active.discarded = true
    if (active.session) {
      clearTimeout(active.killTimer)
      active.session.abort()
      active = undefined
      restartListeningAfterConsent()
    } else {
      set({ listening: false, partial: state.mode === 'hands-free' ? turnText() : '' })
    }
  }

  const startSession = async (
    patch?: Partial<VoiceState>,
    afterStart?: () => void,
    afterNoiseCheck = false,
  ): Promise<void> => {
    const provider = nextProvider()
    if (!provider) {
      fail(new SpeechError('not-supported', 'No speech recognition available'), { ...patch, listening: false })
      afterStart?.()
      wantListening = false
      if (holding) release(holding)
      return
    }
    const handsFree = state.mode === 'hands-free'
    const entry: Active = { stopping: false, held: holding }
    active = entry
    const isCurrent = () => active === entry
    set({
      ...patch,
      listening: true,
      error: undefined,
      stt: provider.name,
      partial: entry.held ? heldText(entry.held) : handsFree ? turnText() : '',
    })
    afterStart?.()
    if (!isCurrent() || !wantListening) {
      if (isCurrent()) {
        clearTimeout(entry.killTimer)
        active = undefined
      }
      return
    }
    let failed: SpeechError | undefined
    try {
      entry.session = await provider.listen(
        { language, continuous: handsFree || !!entry.held },
        {
          onPartial(heard) {
            if (!isCurrent() || entry.stopping || entry.discarded) return
            const text = withoutBackground(withoutEcho(heard, false), false)
            if (text.trim()) fillers.cancel('user')
            if (entry.held) return set({ partial: heldText(entry.held, text) })
            bargeInCheck(text, false)
            if (!handsFree) return set({ partial: text })
            if (text.trim() && (text !== turn.live || !turn.heardAt)) turn.heardAt = Date.now()
            turn.live = text
            if (!text.trim()) return set({ partial: turnText() })
            // The user keeps talking: the pending turn waits for the next final result,
            // or goes out with these words if the recognizer never delivers one.
            if (turn.texts.length > 0) {
              clearTurnTimers()
              turnTimer = setTimeout(() => service.endTurn(), Math.max(0, turn.heardAt + ms.maxSilence() - Date.now()))
            }
            set({ ...noPause, partial: turnText() })
          },
          onFinal(text, meta) {
            if (entry.discarded) return
            const heard = text.trim()
            const afterEcho = withoutEcho(heard, true).trim()
            const trimmed = entry.held ? afterEcho : withoutBackground(afterEcho, true).trim()
            if (heard && !trimmed) {
              // A background voice was already reported by the gate.
              if (!afterEcho) decide({ kind: 'ignore', text: heard, reason: 'echo' })
              if (handsFree && !entry.held) {
                turn.live = ''
                turn.heardAt = 0
              }
              if (isCurrent()) set({ partial: entry.held ? heldText(entry.held) : handsFree ? turnText() : '' })
              return
            }
            const held = entry.held
            if (trimmed) fillers.cancel('user')
            if (held) {
              if (isCurrent()) set({ partial: '' })
              if (held.done || !trimmed) return
              if (bargeInCheck(trimmed, true) === 'ignored') return
              held.texts.push(trimmed)
              held.stt = provider.name
              if (meta?.confidence !== undefined) held.confidence = Math.min(held.confidence ?? 1, meta.confidence)
              if (isCurrent() && !entry.stopping) set({ partial: heldText(held) })
              return
            }
            if (!trimmed) return
            if (sentLive) {
              const duplicate = normalize(trimmed) === sentLive
              sentLive = ''
              if (duplicate) return
            }
            if (bargeInCheck(trimmed, true) === 'ignored') {
              if (handsFree) {
                turn.live = ''
                turn.heardAt = 0
              }
              if (isCurrent()) set({ partial: handsFree ? turnText() : '' })
              return
            }
            if (!handsFree) {
              // A stopped session may still deliver the last utterance: keep it.
              if (isCurrent()) set({ partial: '' })
              ctx.signal({
                modality: 'transcript',
                parts: [{ type: 'text', text: trimmed }],
                source: 'voice',
                meta: { confidence: meta?.confidence, stt: provider.name, language },
              })
              return
            }
            turn.texts.push(trimmed)
            learnLevel()
            turn.live = ''
            turn.stt = provider.name
            // Recognizers deliver the final result some time after the user stops
            // talking: the pause starts at the last words heard, not now.
            turn.pauseSince = turn.heardAt || Date.now()
            turn.heardAt = 0
            if (meta?.confidence !== undefined) turn.confidence = Math.min(turn.confidence ?? 1, meta.confidence)
            set({ partial: turnText() })
            const sttDecides = !!provider.capabilities.endOfTurn
            if (entry.stopping || !wantListening || (sttDecides && meta?.endOfTurn === true)) {
              sendTurn(sttDecides && meta?.endOfTurn ? 'stt' : 'manual')
            } else {
              scheduleEndOfTurn(sttDecides)
            }
          },
          onAudio(samples, sampleRate) {
            if (isCurrent() && !entry.stopping && !entry.discarded) keepAudio(samples, sampleRate)
          },
          onError(error) {
            failed = error
            if (isCurrent() && error.code !== 'no-speech') fail(error)
          },
          onEnd() {
            clearTimeout(entry.killTimer)
            if (!isCurrent()) {
              if (entry.held && entry.held !== holding) release(entry.held)
              return
            }
            active = undefined
            const hasFallback = !!failed?.recoverable && hasFallbackAfter()
            // Asking again cannot help: the user has to change a permission or a setting first.
            if (failed?.code === 'not-allowed' || (failed?.code === 'service-not-allowed' && !hasFallback)) {
              wantListening = false
            }
            // Hold-to-talk outlives the browser's session: start another until release.
            const keepHolding = !!entry.held && entry.held === holding && wantListening && !pausedForSpeech
            turn.live = ''
            set({
              listening: keepHolding,
              partial: keepHolding && entry.held ? heldText(entry.held) : handsFree ? turnText() : '',
            })
            if (hasFallback) {
              sttIndex++
              if (wantListening) void startSession()
              else if (entry.held) release(entry.held)
              return
            }
            if (keepHolding) {
              restartTimer = setTimeout(() => wantListening && !active && void startSession(), 250)
              return
            }
            if (entry.held) release(entry.held)
            // Browsers end recognition after silence; hands-free keeps going.
            if (wantListening && state.mode === 'hands-free' && !pausedForSpeech) {
              restartTimer = setTimeout(() => wantListening && !active && void startSession(), 250)
            } else if (state.mode === 'push-to-talk') {
              wantListening = false
            } else if (!wantListening && turn.texts.length > 0) {
              sendTurn('manual')
            }
            if (!wantListening) closeMonitor()
          },
        },
      )
      if (isCurrent() && (entry.discarded || consentBlocked(provider))) {
        entry.discarded = true
        entry.session.abort()
        active = undefined
        restartListeningAfterConsent()
        return
      }
    } catch (error) {
      const speechError = error instanceof SpeechError ? error : new SpeechError('unknown', (error as Error)?.message)
      if (isCurrent()) active = undefined
      fail(speechError, { listening: false })
      if (speechError.recoverable && hasFallbackAfter()) {
        sttIndex++
        return startSession()
      }
      if (
        afterNoiseCheck &&
        handsFree &&
        speechError.code === 'audio-capture' &&
        !hasFallbackAfter() &&
        wantListening &&
        !pausedForSpeech
      ) {
        restartTimer = setTimeout(() => wantListening && !active && void startSession(), 250)
        return
      }
      wantListening = false
      closeMonitor()
      if (entry.held) release(entry.held)
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Speech output, sentence by sentence                                    */
  /* ---------------------------------------------------------------------- */

  let disposed = false
  let effects: SpeechEffects | undefined = options.effects ?? undefined
  let unfollowEffects: (() => void) | undefined
  const followEffects = () => {
    unfollowEffects?.()
    const current = effects
    unfollowEffects = current?.subscribe?.(() => {
      if (state.effects !== current.name) set({ effects: current.name })
    })
    if (state.effects !== current?.name) set({ effects: current?.name })
  }
  const loadStart = options.load?.start ?? 'first-use'
  const whileLoading = options.load?.whileLoading ?? 'fallback'

  /* Models: when they download and which provider speaks meanwhile. */

  const statuses = new Map<TextToSpeech, TtsStatus>()

  /* Debugging: each provider's loading and internals go to `voice.tts`. */

  const trace = (p: TextToSpeech, event: TtsTraceEvent) => {
    const defined = Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined))
    ctx.emit('voice.tts', { ...(defined as TtsTraceEvent), provider: p.name })
  }
  const traced = new Map<TextToSpeech, () => void>()
  /** Follows the `trace` of the current providers (called again by `setTTS`). */
  const followTraces = (providers: TextToSpeech[]) => {
    for (const [p, off] of traced) {
      if (providers.includes(p)) continue
      off()
      traced.delete(p)
    }
    for (const p of providers) {
      if (!p.trace || traced.has(p)) continue
      try {
        traced.set(p, p.trace((event) => trace(p, event)))
      } catch (error) {
        ctx.emit('error', { error, source: `voice:tts:${p.name}` })
      }
    }
  }
  followTraces(ttsProviders)
  const loads = new Map<TextToSpeech, Promise<boolean>>()
  const loadControllers = new Map<TextToSpeech, AbortController>()
  /** The loading policy has been triggered: failed downloads move on to the next model. */
  let loadingWanted = false
  const statusOf = (p: TextToSpeech): TtsStatus =>
    statuses.get(p) ?? (p.load ? { state: 'unloaded', total: p.size } : { state: 'ready' })
  const publishStatus = () => set({ ttsStatus: Object.fromEntries(ttsProviders.map((p) => [p.name, statusOf(p)])) })
  const setStatus = (p: TextToSpeech, status: TtsStatus) => {
    statuses.set(p, status)
    publishStatus()
  }
  const ready = (p: TextToSpeech) => statusOf(p).state === 'ready'
  const usable = (p: TextToSpeech) => allowed(p) && statusOf(p).state !== 'failed'
  /** The provider speech should come from, once it is ready. */
  const preferred = () => ttsProviders.find(usable)

  const loadProvider = (p: TextToSpeech): Promise<boolean> => {
    if (!p.load || ready(p)) return Promise.resolve(true)
    const running = loads.get(p)
    if (running) return running
    const controller = new AbortController()
    loadControllers.set(p, controller)
    let lastProgress = 0
    /** Quarters of the download already reported on `voice.tts`. */
    let quarter = 0
    const startedAt = Date.now()
    trace(p, { event: 'load.start', size: p.size })
    setStatus(p, { state: 'loading', loaded: 0, total: p.size })
    const promise = p
      .load((progress) => {
        if (controller.signal.aborted) return
        const total = progress.total ?? p.size
        const reached = total ? Math.min(3, Math.floor((progress.loaded / total) * 4)) : 0
        if (reached > quarter) {
          quarter = reached
          trace(p, { event: 'load.progress', loaded: progress.loaded, total, file: progress.file })
        }
        const now = Date.now()
        if (now - lastProgress < 100) return
        lastProgress = now
        setStatus(p, { state: 'loading', loaded: progress.loaded, total })
      }, controller.signal)
      .then(() => {
        if (controller.signal.aborted) {
          trace(p, { event: 'load.aborted', ms: Date.now() - startedAt })
          return false
        }
        trace(p, { event: 'load.done', ms: Date.now() - startedAt })
        setStatus(p, { state: 'ready', loaded: statusOf(p).loaded, total: statusOf(p).total })
        fillers.warmUp()
        return true
      })
      .catch((error) => {
        if (controller.signal.aborted) {
          trace(p, { event: 'load.aborted', ms: Date.now() - startedAt })
          return false
        }
        const message = (error as Error)?.message ?? String(error)
        trace(p, { event: 'load.error', ms: Date.now() - startedAt, message })
        setStatus(p, { state: 'failed', error: message })
        ctx.emit('error', { error, source: `voice:tts:${p.name}` })
        if (loadingWanted) void loadPreferred()
        return false
      })
      .finally(() => {
        if (loads.get(p) === promise) loads.delete(p)
        if (loadControllers.get(p) === controller) loadControllers.delete(p)
      })
    loads.set(p, promise)
    return promise
  }

  const loadPreferred = () => {
    loadingWanted = true
    const p = preferred()
    return p ? loadProvider(p) : Promise.resolve(false)
  }

  /**
   * Who speaks the next sentence; `undefined` = nobody (silent until the model
   * is ready). Synchronous unless it has to wait for a download.
   */
  const choose = (): TextToSpeech | undefined | Promise<TextToSpeech | undefined> => {
    const first = preferred()
    if (!first || ready(first)) return first
    if (loadStart === 'first-use') void loadPreferred()
    // What happens to this chunk while the model is not ready, for the log.
    const meanwhile = (action: 'fallback' | 'wait' | 'silent', to?: string) =>
      trace(first, { event: 'speech.while-loading', policy: whileLoading, action, to, state: statusOf(first).state })
    switch (whileLoading) {
      case 'fallback': {
        const other = ttsProviders.find((p) => p !== first && usable(p) && ready(p))
        meanwhile(other ? 'fallback' : 'silent', other?.name)
        return other
      }
      case 'wait':
      case 'hold': {
        // Only a download in progress is waited for: with `manual`, nothing speaks before `loadSpeech()`.
        const running = loads.get(first)
        meanwhile(running ? 'wait' : 'silent')
        return running?.then(() => choose())
      }
      case 'silent':
        meanwhile('silent')
        return undefined
      default: {
        const never: never = whileLoading
        throw new Error(`Unknown whileLoading: ${String(never)}`)
      }
    }
  }

  switch (loadStart) {
    case 'eager':
      void loadPreferred()
      break
    case 'idle': {
      const idle = (globalThis as { requestIdleCallback?: (fn: () => void, o?: { timeout: number }) => number }).requestIdleCallback
      const start = () => !disposed && void loadPreferred()
      if (idle) idle(start, { timeout: 5000 })
      else setTimeout(start, 1500)
      break
    }
    case 'first-use':
      // Speech is how this app answers: the model is needed from the start.
      if (options.output === 'voice') void loadPreferred()
      break
    case 'manual':
      break
    default: {
      const never: never = loadStart
      throw new Error(`Unknown load.start: ${String(never)}`)
    }
  }

  /* Audio output: browsers allow it only after a user gesture. */

  const unlockAudio = () => {
    if (player.isSupported() && ttsProviders.some((p) => p.synthesize || p.synthesizeStream)) player.unlock()
    for (const provider of ttsProviders) {
      try {
        provider.unlock?.()
      } catch (error) {
        ctx.emit('error', { error, source: `voice:tts:${provider.name}` })
      }
    }
  }
  const gestures = ['pointerdown', 'keydown', 'touchend'] as const
  if (typeof document !== 'undefined') {
    for (const type of gestures) document.addEventListener(type, unlockAudio, { capture: true, passive: true })
  }

  /* Sentences: synthesis runs ahead of playback, one at a time. */

  let speechController: AbortController | undefined
  let speechQueue: Promise<void> = Promise.resolve()
  let synthQueue: Promise<unknown> = Promise.resolve()
  let synthesizing = 0
  /** Chunks queued and not finished: `speaking` stays on between sentences. */
  let chunksLeft = 0
  /** Per assistant message being spoken: characters queued and characters already spoken. */
  type Track = { speak: boolean; queued: number; spoken: number }
  const tracks = new Map<string, Track>()

  type Prepared = {
    provider: TextToSpeech
    options: SpeakOptions
    plan: ProsodyPlan
    audio?: SpeechAudio
    audioStream?: SpeechAudioStream
    /** The aligner's units for `audio`, while or once it hears them. */
    alignment?: { done: Promise<void>; units?: TimedWord[] }
  }
  const viaPlayer = (p: TextToSpeech) => player.isSupported() && (!!p.synthesize || canStream(p))

  const synthesize = (provider: TextToSpeech, text: string, speakOptions: SpeakOptions, signal: AbortSignal) => {
    const job = synthQueue.then(async () => {
      if (signal.aborted || !allowed(provider)) return undefined
      set({ synthesizing: ++synthesizing > 0 })
      try {
        return await provider.synthesize!(text, speakOptions)
      } finally {
        set({ synthesizing: --synthesizing > 0 })
      }
    })
    synthQueue = job.catch(() => undefined)
    return job
  }

  const synthesizeStream = (provider: TextToSpeech, text: string, speakOptions: SpeakOptions, signal: AbortSignal) => {
    const job = synthQueue.then(async () => {
      if (signal.aborted || !allowed(provider)) return undefined
      set({ synthesizing: ++synthesizing > 0 })
      try {
        return await provider.synthesizeStream!(text, speakOptions)
      } finally {
        set({ synthesizing: --synthesizing > 0 })
      }
    })
    synthQueue = job.catch(() => undefined)
    return job
  }

  const plainSpeech = (provider: TextToSpeech, signal: AbortSignal): Prepared => {
    const plan = planProsody(provider.prosody, effects?.prosody?.(), false)
    return { provider, plan, options: { language, voice: options.voiceName, signal, prosody: plan.synth } }
  }

  /**
   * Picks the provider and, for models and cloud audio, starts synthesizing
   * right away. Providers that speak by themselves are prepared synchronously,
   * so their speech starts in the same tick as before there were models.
   */
  const prepare = (text: string, signal: AbortSignal): Prepared | undefined | Promise<Prepared | undefined> => {
    const chosen = choose()
    if (chosen instanceof Promise) return chosen.then((p) => (p ? synthesizeWith(p, text, signal) : undefined))
    if (!chosen) return undefined
    return viaPlayer(chosen) ? synthesizeWith(chosen, text, signal) : plainSpeech(chosen, signal)
  }

  const synthesizeWith = async (first: TextToSpeech, text: string, signal: AbortSignal): Promise<Prepared | undefined> => {
    let provider: TextToSpeech | undefined = first
    while (provider && !signal.aborted) {
      if (!viaPlayer(provider)) return plainSpeech(provider, signal)
      const plan = planProsody(provider.prosody, effects?.prosody?.(), true)
      const speakOptions: SpeakOptions = { language, voice: options.voiceName, signal, prosody: plan.synth }
      try {
        if (canStream(provider)) {
          const audioStream = await synthesizeStream(provider, text, speakOptions, signal)
          return audioStream && { provider, options: speakOptions, plan, audioStream }
        }
        const audio = await synthesize(provider, text, speakOptions, signal)
        return audio && { provider, options: speakOptions, plan, audio, alignment: align(audio, text, signal) }
      } catch (error) {
        if (signal.aborted) return undefined
        // This sentence goes to the next ready provider (the backend is down, the model choked).
        const failed: TextToSpeech = provider
        provider = ttsProviders.slice(ttsProviders.indexOf(failed) + 1).find((p) => usable(p) && ready(p))
        // The last failure is reported once, by the chunk, under this provider's name.
        if (!provider) throw new ProviderFailure(failed.name, error)
        ctx.emit('error', { error, source: `voice:tts:${failed.name}` })
      }
    }
    return undefined
  }

  /* Word timings (ADR 0020): from the provider, an aligner, the browser's boundaries or an estimate. */

  let alignQueue: Promise<unknown> = Promise.resolve()
  /** Audio with no timings, or only estimated ones, goes to the aligner, one sentence at a time. */
  const align = (audio: SpeechAudio, text: string, signal: AbortSignal): Prepared['alignment'] => {
    const currentAligner = aligner
    if (!currentAligner || !allowed(currentAligner)) return undefined
    if (audio.words?.length && audio.words.some((w) => (w.quality ?? 'measured') !== 'estimated')) return undefined
    const alignment: NonNullable<Prepared['alignment']> = { done: Promise.resolve() }
    const job = alignQueue.then(async () => {
      if (signal.aborted) return
      try {
        const units = await currentAligner.align(audio, text, { language, signal })
        if (!signal.aborted && units?.length) alignment.units = units
      } catch (error) {
        if (!signal.aborted) ctx.emit('error', { error, source: `voice:align:${currentAligner.name}` })
      }
    })
    alignQueue = job
    alignment.done = job
    return alignment
  }

  /** Waits up to `waitMs` for the alignment; speech goes on without it after that or when cut. */
  const awaitAlignment = async (prepared: Prepared, signal: AbortSignal) => {
    const wait = Math.max(0, alignment?.waitMs ?? 0)
    if (!prepared.alignment || prepared.alignment.units || !wait) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort = () => {}
    await Promise.race([
      prepared.alignment.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, wait)
        onAbort = resolve
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }

  let currentRun: WordRun | undefined
  const seconds = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000

  /** The chunk's words, as heard (playback rate) and placed in the message. */
  const timingsOf = (text: string, prepared: Prepared, offset: number, playbackRate?: number): WordTiming[] => {
    const rate =
      typeof playbackRate === 'number' && Number.isFinite(playbackRate) && playbackRate > 0
        ? playbackRate
        : prepared.plan.playbackRate > 0
          ? prepared.plan.playbackRate
          : 1
    let words: WordTiming[]
    const audio = prepared.audio
    const heard = prepared.alignment?.units
    if (audio) {
      const duration = audio.samples.length / audio.sampleRate
      words = heard
        ? alignWords(text, heard, { duration, quality: 'aligned', source: 'asr' })
        : audio.words?.length
          ? alignWords(text, audio.words, { duration, quality: 'measured', source: 'model' })
          : estimateWords(text, { duration, voiced: voicedSpan(audio.samples, audio.sampleRate) })
    } else {
      // Speech the provider plays itself: its length is unknown until it ends.
      const pace = CHARS_PER_SECOND * (prepared.options.prosody?.rate ?? 1)
      words = estimateWords(text, { duration: text.trim().length / pace })
    }
    return words.map((word) => ({
      ...word,
      start: word.start / rate,
      end: word.end / rate,
      from: word.from + offset,
      to: word.to + offset,
    }))
  }

  const initialRateOf = (prepared: Prepared): number => {
    const base = prepared.plan.playbackRate > 0 ? prepared.plan.playbackRate : 1
    if (!prepared.audio && !prepared.audioStream) return base
    const speed = effects?.speed?.()
    return typeof speed === 'number' && Number.isFinite(speed) && speed > 0 ? base * speed : base
  }

  const wordRun = (text: string, prepared: Prepared, range: SpokenRange | undefined) => {
    const offset = range?.from ?? 0
    let rate = initialRateOf(prepared)
    const run = startWordRun({
      words: timingsOf(text, prepared, offset, rate),
      provider: prepared.provider.name,
      range,
      offset,
      now: seconds,
      emit: (event) => ctx.emit('voice.word', event),
    })
    currentRun = run
    // A late alignment revises the words while they play.
    const late = prepared.alignment
    if (late && !late.units) void late.done.then(() => late.units && run.revise(timingsOf(text, prepared, offset, rate)))
    return {
      run,
      onStart: (clock: () => number, effectiveRate?: number) => {
        if (
          typeof effectiveRate === 'number' &&
          Number.isFinite(effectiveRate) &&
          effectiveRate > 0 &&
          Math.abs(effectiveRate - rate) > 1e-6
        ) {
          rate = effectiveRate
          run.revise(timingsOf(text, prepared, offset, rate))
        }
        run.setClock(clock)
      },
    }
  }

  const willSpeakReplies = () => state.output === 'voice' || (state.output === 'auto' && state.lastInput === 'voice')

  /* Waiting filler sounds (ADR 0032): outside `speechQueue` and `tracks`. */
  const fillers: FillerController = createFillerController(
    {
      getLanguage: () => language,
      getVoiceName: () => options.voiceName,
      getEffects: () => effects,
      getPlayer: () => player,
      getReadySynthesizer: () => {
        const first = preferred()
        return first && ready(first) && !!first.synthesize ? first : undefined
      },
      willSpeakReplies,
      isReplySpeaking: () => state.speaking,
      hasConsent: (purpose) => ctx.app.consent.granted(purpose),
      onFillingChange: (filling) => {
        if (state.filling !== filling) set({ filling })
      },
      registerEcho: (text) => {
        const sentence: SpokenSentence = { text, startedAt: Date.now() }
        recentSpeech().push(sentence)
        return {
          end() {
            sentence.endedAt ??= Date.now()
          },
        }
      },
      onAudioEnded: () => {
        spokeUntil = Date.now()
      },
      pauseMicForFiller: () => {
        if (!bargeIn && active?.session) {
          pausedForSpeech = true
          active.session.abort()
          return () => {
            if (pausedForSpeech && !state.speaking) {
              pausedForSpeech = false
              if (wantListening && state.mode === 'hands-free') void startSession()
            }
          }
        }
        return () => {}
      },
      emit: (event) => ctx.emit('voice.filler', event),
    },
    options.fillers,
  )

  /*
   * `whileLoading: 'hold'`: the kernel queue waits while replies would be
   * spoken and the preferred model is downloading. A failed model passes to
   * the next one without letting a job through (`unloaded` + `loadingWanted`).
   */
  let releaseHold: (() => void) | undefined
  const syncHold = () => {
    if (whileLoading !== 'hold') return
    const first = preferred()
    const status = first && statusOf(first).state
    const want =
      !disposed &&
      willSpeakReplies() &&
      (status === 'loading' || (status === 'unloaded' && loadingWanted))
    if (want && !releaseHold) releaseHold = ctx.pause('voice')
    else if (!want && releaseHold) {
      const release = releaseHold
      releaseHold = undefined
      release()
    }
  }
  listeners.add(syncHold)
  syncHold()

  const speakChunk = (text: string, onSpoken?: () => void, at?: SpokenRange, isFirstOfReply = false): Promise<void> => {
    if (!preferred() || !text.trim()) {
      if (at && text.trim()) ctx.emit('voice.speech', { phase: 'skip', reason: 'no-provider', ...at })
      onSpoken?.()
      return Promise.resolve()
    }
    const controller = (speechController ??= new AbortController())
    chunksLeft++
    let job: ReturnType<typeof prepare>
    try {
      job = prepare(text, controller.signal)
    } catch (error) {
      job = Promise.reject(error)
    }
    if (job instanceof Promise) {
      job.catch(() => {})
      if (isFirstOfReply) fillers.onFirstChunkSynthesizing()
    }
    speechQueue = speechQueue.then(async () => {
      let prepared: Prepared | undefined
      let sentence: SpokenSentence | undefined
      let run: WordRun | undefined
      try {
        prepared = job instanceof Promise ? await job : job
        if (prepared?.audio) await awaitAlignment(prepared, controller.signal)
        if (controller.signal.aborted) {
          if (at) ctx.emit('voice.speech', { phase: 'skip', reason: 'cancelled', ...at })
          return
        }
        // Nobody can speak it yet: the text stays as shown.
        if (!prepared) {
          if (at) ctx.emit('voice.speech', { phase: 'skip', reason: 'no-provider', ...at })
          return onSpoken?.()
        }
        const waitFiller = fillers.beforeReplyPlay()
        if (waitFiller) await waitFiller
        if (controller.signal.aborted) {
          if (at) ctx.emit('voice.speech', { phase: 'skip', reason: 'cancelled', ...at })
          return
        }
        set({ speaking: true, tts: prepared.provider.name })
        ctx.emit('voice.speech', { phase: 'start', provider: prepared.provider.name, chars: text.length, ...at })
        sentence = { text, startedAt: Date.now() }
        recentSpeech().push(sentence)
        // Without barge-in the mic would hear the bot: pause recognition while speaking.
        if (!bargeIn && active?.session) {
          pausedForSpeech = true
          active.session.abort()
        }
        const tracking = wordRun(text, prepared, at)
        run = tracking.run
        if (prepared.audioStream) {
          await player.playStream!(prepared.audioStream.stream, {
            effects,
            playbackRate: prepared.plan.playbackRate,
            gainDb: prepared.plan.gainDb,
            sampleRate: prepared.audioStream.sampleRate,
            signal: controller.signal,
            onStart: tracking.onStart,
          })
        } else if (prepared.audio) {
          await player.play(prepared.audio, {
            effects,
            playbackRate: prepared.plan.playbackRate,
            gainDb: prepared.plan.gainDb,
            signal: controller.signal,
            onStart: tracking.onStart,
          })
        } else {
          await prepared.provider.speak!(text, { ...prepared.options, onProgress: (event) => run!.progress(event) })
        }
        const interrupted = controller.signal.aborted
        run.end(interrupted ? 'interrupted' : 'done')
        ctx.emit('voice.speech', {
          phase: 'end',
          provider: prepared.provider.name,
          ms: Date.now() - sentence.startedAt,
          ...(interrupted ? { interrupted } : {}),
          ...at,
        })
        if (!interrupted) onSpoken?.()
      } catch (error) {
        run?.end(controller.signal.aborted ? 'interrupted' : 'error')
        if (!controller.signal.aborted) {
          const failure = error instanceof ProviderFailure ? error : undefined
          const speechError = speakError(failure ? failure.error : error)
          const provider = failure?.provider ?? prepared?.provider.name
          ctx.emit('voice.speech', { phase: 'error', provider, code: speechError.code, message: speechError.message, ...at })
          fail(speechError, {}, provider ? `voice:tts:${provider}` : 'voice')
        }
      } finally {
        if (run && currentRun === run) currentRun = undefined
        if (sentence) sentence.endedAt ??= Date.now()
        chunksLeft = Math.max(0, chunksLeft - 1)
        if (chunksLeft === 0 || controller.signal.aborted) set({ speaking: false })
        if (pausedForSpeech) {
          pausedForSpeech = false
          if (wantListening && state.mode === 'hands-free') void startSession()
        }
      }
    })
    return speechQueue
  }

  /** Speaks the complete sentences of an assistant message as they stream in (`end`: the rest too). */
  const follow = (messageId: string, end: boolean) => {
    const message = ctx.app.conversation.find(messageId)
    if (message?.role !== 'assistant') return
    let track = tracks.get(messageId)
    if (!track) {
      const speak = willSpeakReplies()
      track = { speak, queued: 0, spoken: 0 }
      tracks.set(messageId, track)
      if (tracks.size > 8) tracks.delete(tracks.keys().next().value!)
      if (state.interrupted) set({ interrupted: false })
      fillers.onReplyTextArrived()
      ctx.emit('voice.track', { messageId, speak })
    }
    if (!track.speak || (message as AssistantMessage).interrupted) return
    const text = textOf(message)
    const current = track
    // One chunk per sentence, so an interruption knows which sentences were heard.
    while (current.queued < text.length) {
      const sentence = sentenceEnd(text, current.queued)
      const until = sentence > current.queued ? sentence : end ? text.length : -1
      if (until < 0) return
      const isFirst = current.queued === 0
      const chunk = text.slice(current.queued, until)
      current.queued = until
      void speakChunk(chunk, () => (current.spoken = until), { messageId, from: until - chunk.length, to: until }, isFirst)
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Service                                                                */
  /* ---------------------------------------------------------------------- */

  const service: VoiceService = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async listen(options = {}) {
      if (active && !active.stopping) return
      if (active) {
        // Pressed again while the previous session was still flushing.
        const previous = active
        active = undefined
        clearTimeout(previous.killTimer)
        previous.session?.abort()
        if (previous.held) release(previous.held)
      }
      clearTimeout(restartTimer)
      if (holding) release(holding)
      holding =
        options.until === 'stop' && state.mode === 'push-to-talk' ? { texts: [], done: false } : undefined
      wantListening = true
      // Usually a click: the reply to come may be played long after it.
      unlockAudio()
      // Pressing to talk stops any filler immediately without counting as an interrupted reply.
      fillers.cancel('user')
      // Pressing to talk while the bot answers is a barge-in.
      if (bargeIn && botAnswering()) {
        bargedIn = true
        decide({ kind: 'interrupt', text: '' })
        void ctx.app.interrupt({ by: 'voice' })
        service.cancelSpeech()
        set({ interrupted: true })
      } else if (state.speaking) {
        service.cancelSpeech()
      }
      if (!wantListening || active) return
      if (!noiseOptions || (noiseOptions.check ?? 'hands-free') !== 'hands-free' || state.mode !== 'hands-free') {
        openMonitor()
        return startSession()
      }
      if (noiseRun) {
        if (noiseRun.forListen) return
        noiseRun.forListen = true
        await noiseRun.done
        return
      }
      if (state.noise && Date.now() - noiseAt < (noiseOptions.maxAgeMs ?? 300_000)) {
        if (state.noise.verdict === 'too-noisy' && (noiseOptions.tooNoisy ?? 'push-to-talk') === 'push-to-talk') {
          wantListening = false
          set({ mode: 'push-to-talk', noiseFallback: true })
          return
        }
        openMonitor()
        return startSession()
      }
      await startNoiseRun(true).done
    },
    stop() {
      wantListening = false
      abortNoise()
      closeMonitor()
      clearTimeout(restartTimer)
      const entry = active
      const press = holding
      holding = undefined
      // The mic turns off for the user right away; the provider flushes in the background.
      set({ listening: false, checkingNoise: false, partial: state.mode === 'hands-free' ? turnText('') : '' })
      if (!entry || entry.stopping) {
        // Released between two sessions of a hold-to-talk press.
        if (press) release(press)
        if (turn.texts.length > 0) sendTurn('manual')
        return
      }
      entry.stopping = true
      entry.session?.stop()
      entry.killTimer = setTimeout(() => {
        if (active === entry) {
          entry.session?.abort()
          active = undefined
        }
        if (entry.held) release(entry.held)
        if (turn.texts.length > 0) sendTurn('manual')
      }, 3000)
    },
    cancel() {
      wantListening = false
      abortNoise()
      closeMonitor()
      clearTimeout(restartTimer)
      if (holding) release(holding, false)
      discardPending()
      const entry = active
      active = undefined
      set({ listening: false, checkingNoise: false, partial: '' })
      if (!entry) return
      entry.discarded = true
      if (entry.held) release(entry.held, false)
      clearTimeout(entry.killTimer)
      entry.session?.abort()
    },
    endTurn() {
      if (turn.texts.length > 0 || turn.live) {
        // Words still being recognized go out too.
        sentLive = normalize(turn.live)
        turn.texts.push(...(turn.live ? [turn.live] : []))
        turn.live = ''
        sendTurn('manual')
      }
    },
    discardTurn() {
      discardPending()
      if (state.mode !== 'hands-free') return
      // Drop what the recognizer is still holding as well.
      const entry = active
      if (entry && !entry.stopping) {
        entry.discarded = true
        active = undefined
        entry.session?.abort()
        if (wantListening) restartTimer = setTimeout(() => wantListening && !active && void startSession(), 250)
      }
    },
    checkNoise() {
      return (noiseRun ?? startNoiseRun(false)).done
    },
    async toggle() {
      if (state.listening || wantListening) service.stop()
      else await service.listen()
    },
    setMode(mode) {
      if (state.noiseFallback) set({ noiseFallback: false })
      if (mode === state.mode) return
      const wasListening = wantListening
      service.stop()
      set({ mode })
      if (wasListening && mode === 'hands-free') void service.listen()
    },
    setOutput(output) {
      set({ output })
      // The user turned the bot's voice on (the widget's speaker button sets `auto`).
      if (output !== 'text' && loadStart === 'first-use') void loadPreferred()
      if (output === 'text') service.cancelSpeech()
    },
    setEndOfTurn(provider) {
      void setEndOfTurn(provider)
    },
    setEcho(filter) {
      echo = filter ?? undefined
      set({ echo: echo?.name })
    },
    configure(change) {
      if (change.turn) timing = { ...timing, ...change.turn }
      if (change.bargeIn !== undefined) {
        bargeIn = change.bargeIn !== false
        if (typeof change.bargeIn === 'object') bargeInOptions = { ...bargeInOptions, ...change.bargeIn }
      }
    },
    speak(text) {
      return speakChunk(text)
    },
    cancelSpeech() {
      fillers.cancel('cancelled')
      speechController?.abort()
      speechController = undefined
      player.stop()
      for (const p of ttsProviders) p.cancel?.()
      speechQueue = Promise.resolve()
      chunksLeft = 0
      // What was playing can still reach the recognizer for a moment.
      const now = Date.now()
      for (const sentence of speech) sentence.endedAt ??= now
      // Messages already queued stop being spoken; their `spoken` count stays.
      for (const track of tracks.values()) track.speak = false
      if (state.speaking) set({ speaking: false })
    },
    loadSpeech(name) {
      if (name === undefined) {
        loadingWanted = true
        const p = ttsProviders.find(allowed)
        return p ? loadProvider(p) : Promise.resolve(false)
      }
      const p = ttsProviders.find((provider) => provider.name === name)
      return p && allowed(p) ? loadProvider(p) : Promise.resolve(false)
    },
    async setTTS(tts) {
      const next = (await supportedOf(toArray(tts))).filter(playable)
      service.cancelSpeech()
      for (const p of ttsProviders) {
        if (!next.includes(p)) {
          loadControllers.get(p)?.abort()
          loadControllers.delete(p)
          loads.delete(p)
          statuses.delete(p)
        }
      }
      ttsProviders = next
      followTraces(next)
      set({ supported: { ...state.supported, tts: next.length > 0 }, tts: next[0]?.name })
      publishStatus()
      fillers.onTtsChanged()
      if (loadingWanted || loadStart === 'eager') void loadPreferred()
    },
    async unload(target = 'all') {
      const all = target === 'all'
      const sttTargets = all || target === 'stt' ? [...sttProviders] : sttProviders.filter((p) => p.name === target)
      const ttsTargets = all || target === 'tts' ? [...ttsProviders] : ttsProviders.filter((p) => p.name === target)
      const unloadAligner = !!aligner && (all || target === 'align' || aligner.name === target)

      if (all || target === 'fillers') {
        fillers.unload('all')
      } else if (ttsTargets.length > 0) {
        fillers.unload('generated')
      }

      if (sttTargets.length > 0 && (all || target === 'stt' || sttTargets.some((p) => p.name === state.stt))) {
        service.cancel()
      }
      if (ttsTargets.length > 0) {
        if (all || target === 'tts' || ttsTargets.some((p) => p.name === state.tts)) {
          service.cancelSpeech()
        }
        for (const p of ttsTargets) {
          loadControllers.get(p)?.abort()
          loadControllers.delete(p)
          loads.delete(p)
          statuses.delete(p)
        }
        publishStatus()
      }

      const jobs: Promise<void>[] = []
      for (const p of sttTargets) {
        if (!p.unload) continue
        jobs.push(
          Promise.resolve(p.unload()).catch((error) => {
            ctx.emit('error', { error, source: `voice:stt:${p.name}` })
          }),
        )
      }
      for (const p of ttsTargets) {
        if (!p.unload) continue
        jobs.push(
          Promise.resolve(p.unload()).catch((error) => {
            ctx.emit('error', { error, source: `voice:tts:${p.name}` })
          }),
        )
      }
      if (unloadAligner && aligner?.unload) {
        const currentAligner = aligner
        jobs.push(
          Promise.resolve(currentAligner.unload?.()).catch((error) => {
            ctx.emit('error', { error, source: `voice:align:${currentAligner.name}` })
          }),
        )
      }
      await Promise.all(jobs)
    },
    async setProviders(patch) {
      const unloadJobs: Promise<void>[] = []
      if (patch.stt !== undefined) {
        const next = patch.stt === false ? [] : await supportedOf(toArray(patch.stt))
        service.cancel()
        const removed = sttProviders.filter((p) => !next.includes(p))
        sttProviders = next
        sttIndex = 0
        set({ supported: { ...state.supported, stt: next.length > 0 }, stt: next[0]?.name })
        for (const p of removed) {
          if (!p.unload) continue
          unloadJobs.push(
            Promise.resolve(p.unload()).catch((error) => {
              ctx.emit('error', { error, source: `voice:stt:${p.name}` })
            }),
          )
        }
      }
      if (patch.tts !== undefined) {
        const next = patch.tts === false ? [] : (await supportedOf(toArray(patch.tts))).filter(playable)
        service.cancelSpeech()
        const removed = ttsProviders.filter((p) => !next.includes(p))
        for (const p of removed) {
          loadControllers.get(p)?.abort()
          loadControllers.delete(p)
          loads.delete(p)
          statuses.delete(p)
        }
        ttsProviders = next
        followTraces(next)
        set({ supported: { ...state.supported, tts: next.length > 0 }, tts: next[0]?.name })
        publishStatus()
        fillers.onTtsChanged()
        for (const p of removed) {
          if (!p.unload) continue
          unloadJobs.push(
            Promise.resolve(p.unload()).catch((error) => {
              ctx.emit('error', { error, source: `voice:tts:${p.name}` })
            }),
          )
        }
        if ((loadingWanted || loadStart === 'eager') && next.length > 0) void loadPreferred()
      }
      if (patch.align !== undefined) {
        const previous = aligner
        if (patch.align === false) {
          alignment = undefined
          aligner = undefined
        } else {
          alignment = 'aligner' in patch.align ? patch.align : { aligner: patch.align }
          aligner = (await Promise.resolve(alignment.aligner.isSupported?.() ?? true).catch(() => false))
            ? alignment.aligner
            : undefined
        }
        if (previous && previous !== aligner && previous.unload) {
          unloadJobs.push(
            Promise.resolve(previous.unload()).catch((error) => {
              ctx.emit('error', { error, source: `voice:align:${previous.name}` })
            }),
          )
        }
      }
      await Promise.all(unloadJobs)
    },
    setEffects(next) {
      effects = next ?? undefined
      followEffects()
    },
    setFillers(next) {
      fillers.setOptions(next)
    },
    setLanguage(next) {
      if (!next.trim() || next === language) return
      language = next
      fillers.onLanguageChanged()
    },
    unlockAudio,
    willSpeakReplies,
    getSpeechPosition: () => currentRun?.position(),
    wordsOf: splitWords,
  }
  publishStatus()
  followEffects()
  fillers.warmUp()

  // Which modality did the user use last?
  ctx.on('signal', (signal) => {
    if (signal.kind !== 'trigger') return
    if (signal.modality === 'transcript' || signal.modality === 'audio') set({ lastInput: 'voice' })
    else if (signal.modality === 'text') set({ lastInput: 'keyboard' })
  })

  // Output follows input: speak assistant replies sentence by sentence as they arrive.
  ctx.on('stimulus', ({ stimulus }) => {
    if (stimulus.type === 'message.delta' || stimulus.type === 'message.part') follow(stimulus.messageId, false)
    else if (stimulus.type === 'message.end') follow(stimulus.messageId, true)
  })

  // An interrupted reply keeps only what was spoken.
  ctx.intercept('interrupt.before', (point) => {
    const track = tracks.get(point.messageId)
    if (!track || track.queued === 0) return
    if (track.spoken >= point.text.length) return
    return { ...point, keep: Math.min(point.keep, track.spoken) }
  })

  // A new turn from the keyboard makes pending speech obsolete; conversational turns can schedule fillers.
  ctx.on('turn.status', (status) => {
    if (status.phase === 'received') {
      if (status.signal?.modality === 'text') service.cancelSpeech()
      if (
        status.signal?.kind === 'trigger' &&
        (status.signal.modality === 'text' ||
          status.signal.modality === 'transcript' ||
          status.signal.modality === 'audio')
      ) {
        fillers.onTurnStart()
      }
    } else if (
      status.phase === 'done' ||
      status.phase === 'error' ||
      status.phase === 'aborted' ||
      status.phase === 'unmatched'
    ) {
      fillers.onTurnEnd(status.phase)
    }
  })

  ctx.on('consent.changed', () => {
    const currentStt = state.stt ? sttProviders.find((p) => p.name === state.stt) : undefined
    const sttBlocked = !!(currentStt && consentBlocked(currentStt))
    if (endOfTurn && consentBlocked(endOfTurn)) onEndOfTurnConsentRevoked()
    if (sttBlocked && active) revokeActiveStt()
    else if (sttBlocked && (turn.texts.length > 0 || turn.live)) discardPending()
    const speechBusy = state.speaking || state.synthesizing || chunksLeft > 0
    const currentTts =
      (state.tts ? ttsProviders.find((p) => p.name === state.tts) : undefined) ?? (speechBusy ? preferred() : undefined)
    if (currentTts && consentBlocked(currentTts) && speechBusy) service.cancelSpeech()
    fillers.onConsentChanged()
  })

  ctx.onDispose(() => {
    disposed = true
    fillers.dispose()
    abortNoise()
    closeMonitor()
    unfollowEffects?.()
    followTraces([])
    for (const controller of loadControllers.values()) controller.abort()
    if (typeof document !== 'undefined') {
      for (const type of gestures) document.removeEventListener(type, unlockAudio, { capture: true })
    }
    wantListening = false
    if (holding) release(holding, false)
    clearTimeout(restartTimer)
    clearTurnTimers()
    active?.session?.abort()
    service.cancelSpeech()
    listeners.clear()
  })

  return service
}

/** The last provider that failed a sentence, so the error is reported once and under its name. */
class ProviderFailure {
  constructor(
    readonly provider: string,
    readonly error: unknown,
  ) {}
}

/** Errors while speaking always carry `stage: 'speak'`, so UIs don't blame the microphone. */
function speakError(error: unknown): SpeechError {
  if (error instanceof SpeechError) return error.stage === 'speak' ? error : new SpeechError(error.code, error.message, 'speak')
  const name = (error as Error)?.name
  const message = (error as Error)?.message ?? String(error)
  return new SpeechError(name === 'NotAllowedError' ? 'output-blocked' : 'synthesis-failed', message, 'speak')
}
