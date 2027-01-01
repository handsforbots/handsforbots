import type { ConversationAttributes, Exposure } from './attributes.js'
import type { ConsentSnapshot } from './consent.js'
import type { PluginSlotReason } from './plugin-state.js'
import type {
  Confirmer,
  Message,
  Origin,
  RetentionControl,
  Route,
  SessionSnapshot,
  Signal,
  Stimulus,
  Storage,
  Transport,
  TurnRequest,
} from './types.js'

/**
 * Services plugins can provide. Packages extend it with declaration merging:
 *
 *   declare module '@handsforbots/core' {
 *     interface Services { stt: SpeechToText }
 *   }
 */
export interface Services {
  transport: Transport
  storage: Storage
  retention: RetentionControl
  confirm: Confirmer
}

/**
 * `unmatched`: no capture or command took the input and `H4BOptions.unmatched`
 * is `'drop'`; the turn ended without a route, history or error.
 */
export type TurnPhase = 'received' | 'acting' | 'done' | 'error' | 'aborted' | 'unmatched'

export type TurnStatus = {
  turnId: string
  phase: TurnPhase
  route?: Route
  /** The trigger that started the turn (absent for push turns). */
  signal?: Signal
  error?: string
  /** On `error`: the code the backend or the transport gave, if any. */
  code?: string
  /** On `error`: `false` when trying again will not help. */
  retryable?: boolean
  /** On `error`: how long to wait before trying again. */
  retryAfterMs?: number
  /** This turn repeats a failed one (`h4b.retry()`): the `turnId` of the original. */
  retryOf?: string
  at: number
}

export type TurnResult = {
  status: TurnStatus
  /** Messages added by this turn, starting with the user message. */
  messages: Message[]
}

export type ActionInvocation = { name: string; args: unknown; origin: Origin; callId: string }

/**
 * Interception points. Interceptors run in priority order and are awaited, so
 * they may be sync or async. Return a new value to replace it, nothing to keep
 * it, or `null` to drop it (signals, stimuli) / cancel it (requests, actions).
 * Packages extend it with declaration merging.
 */
export interface Hooks {
  /** Before a signal is stored (context) or starts a turn (trigger). */
  'signal.before': Signal
  /** Before a turn request goes to the transport (e.g. redact PII). */
  'request.before': TurnRequest
  /** Before any action runs, whoever called it. */
  'action.before': ActionInvocation
  /** Before a stimulus reaches history and sinks. */
  'stimulus.before': Stimulus
  /**
   * Before the conversation is saved by the storage service (e.g. anonymize
   * what is kept). Return a new snapshot, never mutate the one received: it
   * shares objects with the conversation on screen. `null` skips this save.
   */
  'storage.before': SessionSnapshot
  /**
   * When `h4b.interrupt()` cuts an assistant message: set `keep` to how many
   * characters of `text` the user actually got (e.g. what was spoken). The
   * default keeps everything shown. `null` leaves the message untouched.
   */
  'interrupt.before': InterruptPoint
}

export type InterruptPoint = {
  messageId: string
  turnId?: string
  /** The message's text so far. */
  text: string
  /** Characters of `text` to keep. */
  keep: number
}

export type Interceptor<T> = (value: T) => T | null | undefined | void | Promise<T | null | undefined | void>

/** Return value accepted by an interceptor for hook `K`. `stimulus.before` may expand one stimulus into several. */
export type HookResult<K extends keyof Hooks> = K extends 'stimulus.before'
  ? Stimulus | Stimulus[] | null | undefined | void
  : Hooks[K] | null | undefined | void

export type HookInterceptor<K extends keyof Hooks> = (value: Hooks[K]) => HookResult<K> | Promise<HookResult<K>>

/** Kernel events. Packages extend it with declaration merging, like `Services`. */
export interface Events {
  signal: Signal
  'context.changed': Signal[]
  'turn.status': TurnStatus
  stimulus: { turnId: string; stimulus: Stimulus }
  'messages.changed': Message[]
  'state.changed': unknown
  'action.invoked': { name: string; origin: string; callId: string; result?: unknown; error?: string }
  'service.provided': { key: keyof Services; by: string }
  'service.removed': { key: keyof Services; by: string }
  'plugin.mounted': { name: string }
  'plugin.disposed': { name: string }
  /** Consent decisions, region or rule set changed. */
  'consent.changed': ConsentSnapshot
  /** `h4b.interrupt()` ran. `messageId` is absent when no assistant message was cut. */
  /** `by`: who cut the reply (`voice`, a modality for typed input, or what `interrupt({ by })` said; default `api`). */
  'turn.interrupted': { turnId?: string; messageId?: string; kept?: string; removed?: boolean; by?: string }
  /** Triggers were joined into `signal` (ADR 0011); `resumed`: the running turn was restarted with it. */
  'signal.merged': { signal: Signal; from: Signal[]; resumed: boolean }
  /** The conversation's attributes changed (ADR 0017): set, restored from storage or cleared by a new conversation. */
  'conversation.attributes': { attributes: ConversationAttributes; reason: 'set' | 'restored' | 'reset' }
  /** `h4b.expose()`: someone saw a variant of an experiment. */
  'experiment.exposed': Exposure
  /** A plugin's persisted conversation slot changed, was restored from storage, or was cleared on reset (ADR 0024). */
  'plugin.state': { key: string; value: unknown; reason: PluginSlotReason }
  /** The queue was held (first `pause()`) or released (last release); `reasons`: who holds it. */
  'queue.paused': { paused: boolean; reasons: string[] }
  error: { error: unknown; source: string }
}
