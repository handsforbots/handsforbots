import { memory, type MemoryOptions } from '@handsforbots/memory'
import { ActionError, ActionRegistry } from './actions.js'
import { isCitation } from './citations.js'
import { toInlineAction, type InlineAction } from './inline-actions.js'
import { isMediaPart } from './media.js'
import { ConsentManager, type ConsentControl, type ConsentOptions } from './consent.js'
import { cleanAttributes, isAttributeKey, mergeAttributes, type AttributeValue, type ConversationAttributes, type Exposure } from './attributes.js'
import { Conversation } from './conversation.js'
import { EventBus } from './events.js'
import { createId } from './id.js'
import { API_VERSION, PluginContext, purposeOf, type Plugin } from './plugin.js'
import { isJsonValue, isPluginSlotKey, MAX_PLUGIN_SLOTS, type PluginSlot, type PluginSlotOptions } from './plugin-state.js'
import type {
  ActionInvocation,
  Events,
  HookInterceptor,
  InterruptPoint,
  Hooks,
  Interceptor,
  Services,
  TurnPhase,
  TurnResult,
  TurnStatus,
} from './registry.js'
import { validate } from './standard-schema.js'
import type {
  ActionDefinition,
  AssistantMessage,
  Origin,
  CaptureHandler,
  CaptureOptions,
  Match,
  Matcher,
  Message,
  Modality,
  Part,
  Route,
  SessionSnapshot,
  Signal,
  SignalInput,
  Stimulus,
  TextPart,
  ToolCall,
  ToolMessage,
  TurnRequest,
  UserMessage,
  WhileBusy,
} from './types.js'
import { parseSessionSnapshot } from './session-snapshot.js'
import { textOf } from './util.js'

/** What conversational triggers do while the kernel is busy (ADR 0011). */
export type InputOptions = {
  /**
   * One policy for every conversational modality, one per modality (missing
   * ones use `interrupt`) or a function. Other modalities always queue.
   */
  whileBusy?: WhileBusy | Partial<Record<Modality, WhileBusy>> | ((signal: Signal) => WhileBusy)
  /**
   * After an interruption that cut a reply, tell the backend on the next
   * turn: a one-turn context signal `conversation.interrupted` with
   * `{ messageId, kept, total, by }` (ADR 0015). Default true.
   */
  reportInterruptions?: boolean
}

export type H4BOptions = {
  plugins?: Plugin<any>[]
  /** Actions registered by the host. */
  actions?: ActionDefinition<any, any>[]
  threadId?: string
  /** Minimum confidence for a direct-command match. Default 0.75. */
  matchThreshold?: number
  /** Max assistant ↔ client action round trips per turn. Default 5. */
  maxActionRoundtrips?: number
  onError?: (error: unknown, source: string) => void
  /**
   * The memory policy (`@handsforbots/memory`), mounted by default: 20 turns
   * sent, 100 kept, older turns compacted. Pass options to tune it, false to
   * unplug it, or put your own `memory(...)` in `plugins`.
   */
  memory?: MemoryOptions | false
  /**
   * Turns consent on: plugins that require a purpose (storages require
   * `persistence`) are mounted only while it is granted, and unmounted with
   * what they stored erased when it is withdrawn. Feed decisions with
   * `h4b.consent.set()`. Absent = no gating (everything counts as granted).
   */
  consent?: ConsentOptions
  /**
   * What a typed or spoken message does when it arrives while a turn runs.
   * Default: it interrupts the reply in progress, and resumes the turn when no
   * reply came out yet (ADR 0011). Change it at runtime with `setInput()`.
   */
  input?: InputOptions
  /**
   * What happens to input that no capture or command takes. `'transport'`
   * (default): it goes to the transport, and is an error when there is none.
   * `'drop'`: the turn ends in the `unmatched` phase, with nothing added to
   * the history, no error and no transport call (ADR 0029).
   */
  unmatched?: 'transport' | 'drop'
}

export type H4BSnapshot = {
  threadId: string
  messages: Message[]
  state: unknown
  context: Signal[]
  busy: boolean
  turn?: TurnStatus
  /** Triggers waiting for the running turn (UIs can show them right away). */
  queued: Signal[]
  /** The input policy in force. */
  input: InputOptions
  /** Who is holding the queue (`h4b.pause()`), in order; empty when it runs. */
  paused: string[]
  /** The last transport turn failed and `h4b.retry()` would run it again (ADR 0033). */
  retriable: boolean
}

/** The job being processed, as far as interruption and resumption need it. */
type Current = {
  kind: 'signal' | 'push' | 'action'
  signal?: Signal
  turnId?: string
  route?: Route
  /** Something came out of the turn (text, a call, a render…): it can no longer be resumed. */
  output: boolean
  resumed?: boolean
  /** The turn repeats a failed one: the `turnId` of the original. */
  retryOf?: string
}

/** What an error said about trying again. */
type Failure = { message: string; code?: string; retryable?: boolean; retryAfterMs?: number }

/** The last transport turn that failed, while `retry()` can still run it again (ADR 0033). */
type FailedTurn = {
  turnId: string
  /** First turn of the retry chain. */
  root: string
  /** The trigger as it entered the turn: merged, before `signal.before`. */
  signal: Signal
  /** One-turn context signals its requests carried. */
  once: Signal[]
  /** An action that is not `readOnly` ran. */
  wrote: boolean
  retryable: boolean
}

/** A turn the backend ended with an `error` stimulus. */
class TurnFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message)
  }
}

function failureOf(error: unknown): Failure {
  if (error instanceof TurnFailure) return error.failure
  const raw = (error ?? {}) as { message?: unknown; retryable?: unknown; retryAfterMs?: unknown }
  return cleanFailure({
    message: typeof raw.message === 'string' ? raw.message : String(error),
    retryable: raw.retryable,
    retryAfterMs: raw.retryAfterMs,
  })
}

function cleanFailure(raw: { message: string; code?: unknown; retryable?: unknown; retryAfterMs?: unknown }): Failure {
  const wait = raw.retryAfterMs
  return {
    message: raw.message,
    ...(typeof raw.code === 'string' && raw.code ? { code: raw.code } : {}),
    ...(typeof raw.retryable === 'boolean' ? { retryable: raw.retryable } : {}),
    ...(typeof wait === 'number' && Number.isFinite(wait) && wait >= 0 ? { retryAfterMs: wait } : {}),
  }
}

/** Modalities the input policy applies to. */
const CONVERSATIONAL = new Set<Modality>(['text', 'transcript', 'audio'])

type RoundState = {
  turnId: string
  route: Route
  lastAssistantId?: string
  pending: ToolCall[]
  resolved: Set<string>
  callIdsInRound: Set<string>
  /** Rejected stimulus message ids mapped to the assistant message that received their content. */
  redirectedMessageIds: Map<string, string>
  rejectedMessageErrors: Set<string>
  failure?: Failure
}

/** Work processed one at a time, in arrival order. */
type ActionOutcome = { result?: unknown; error?: string }

type Job =
  | { kind: 'signal'; signal: Signal; retryOf?: string }
  | { kind: 'push'; stimuli: Iterable<Stimulus> | AsyncIterable<Stimulus>; done: () => void }
  | { kind: 'action'; name: string; args: unknown; origin: Origin; done: (outcome: ActionOutcome) => void }

const FINAL_PHASES: TurnPhase[] = ['done', 'error', 'aborted', 'unmatched']

export function createH4B(options: H4BOptions = {}): H4B {
  return new H4B(options)
}

export class H4B {
  readonly actions: ActionRegistry
  readonly conversation: Conversation
  /** Consent decisions and the rule set in force (see `H4BOptions.consent`). */
  readonly consent: ConsentControl

  private bus: EventBus<Events>
  private services = new Map<keyof Services, { service: unknown; by: string }>()
  private mounted = new Map<Plugin<any>, { ctx: PluginContext; inject: (keyof Services)[] }>()
  private interceptors = new Map<keyof Hooks, { fn: (...args: any[]) => any; priority: number }[]>()
  private matchers: Matcher[] = []
  private captures: { handler: CaptureHandler; accepts?: CaptureOptions['accepts'] }[] = []
  private contextSignals = new Map<string, Signal>()
  private queue: Job[] = []
  private running = false
  /** Open pauses (`pause()`), each with its reason. */
  private holds = new Map<symbol, string>()
  private controller?: AbortController
  private current?: Current
  private input: InputOptions
  private turn?: TurnStatus
  private failed?: FailedTurn
  /** The running turn when it repeats a failed one. */
  private retrying?: { turnId: string; retryOf: string }
  /** One-turn context signals the running turn sent. */
  private spent: Signal[] = []
  /** The running turn ran an action that is not `readOnly`. */
  private wrote = false
  private snapshotCache?: H4BSnapshot
  private subscribers = new Set<() => void>()
  private disconnectTransport?: () => void
  private started = false
  private stopping = false
  private consentManager: ConsentManager
  /** Every plugin that requires a consent purpose, mounted or not. */
  private gated = new Map<Plugin<any>, string>()
  /** Gated plugins whose leftovers were already erased while denied. */
  private erased = new Set<Plugin<any>>()
  private reconciling: Promise<void> = Promise.resolve()
  private saving: Promise<void> = Promise.resolve()
  /** `reset` policy of each slot key, fixed by the first `slot()` call that gives one. */
  private slotPolicies = new Map<string, 'clear' | 'keep'>()
  private _exposures: readonly Exposure[] = []

  constructor(private options: H4BOptions = {}) {
    const report = options.onError ?? ((error, source) => console.error(`[h4b] ${source}:`, error))
    this.bus = new EventBus<Events>((error, event) => report(error, `listener:${String(event)}`))
    this.bus.on('error', ({ error, source }) => report(error, source))
    this.actions = new ActionRegistry(
      () => this.get('confirm'),
      (invocation) => this.runHooks('action.before', invocation),
    )
    this.conversation = new Conversation(
      options.threadId,
      (messages) => {
        this.bus.emit('messages.changed', messages)
        this.invalidate()
      },
      (state) => {
        this.bus.emit('state.changed', state)
        this.invalidate()
      },
      (attributes, reason) => {
        this.bus.emit('conversation.attributes', { attributes, reason })
      },
      (key, value, reason) => {
        this.bus.emit('plugin.state', { key, value, reason })
      },
    )
    for (const action of options.actions ?? []) this.actions.register(action)
    this.input = { ...options.input }
    this.consentManager = new ConsentManager(options.consent, async () => {
      this.emit('consent.changed', this.consentManager.snapshot())
      await this.reconcileConsent()
    })
    this.consent = this.consentManager
  }

  /* ------------------------------------------------------------------------ */
  /* Lifecycle                                                                */
  /* ------------------------------------------------------------------------ */

  async start(): Promise<this> {
    if (this.started) return this
    this.started = true

    this.consentManager.open()
    let pending: Plugin<any>[] = []
    for (const plugin of this.options.plugins ?? []) {
      const purpose = purposeOf(plugin)
      if (purpose) this.gated.set(plugin, purpose)
      if (!purpose || this.consent.granted(purpose)) pending.push(plugin)
    }
    if (this.options.memory !== false && !pending.some((p) => p.definition.name === 'memory')) {
      pending.unshift(memory(this.options.memory || undefined))
    }
    while (pending.length > 0) {
      const ready = pending.filter((p) => this.missing(p).length === 0)
      if (ready.length === 0) {
        const detail = pending
          .map((p) => `${p.definition.name} (needs ${this.missing(p).join(', ')})`)
          .join('; ')
        throw new Error(`[h4b] unresolved plugin dependencies: ${detail}`)
      }
      for (const plugin of ready) await this.mount(plugin)
      pending = pending.filter((p) => !ready.includes(p))
    }

    const storage = this.get('storage')
    if (storage) {
      try {
        const snapshot = await storage.load()
        if (snapshot) this.restoreFromStorage(snapshot)
      } catch (error) {
        this.emit('error', { error, source: 'storage' })
      }
    }
    // Decisions or the region may have changed while plugins were mounting.
    await this.reconcileConsent()
    return this
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.abort({ clearQueue: true })
    for (const plugin of [...this.mounted.keys()].reverse()) await this.unmount(plugin)
    this.consentManager.close()
    this.gated.clear()
    this.stopping = false
    this.started = false
  }

  /**
   * Mounts a plugin at runtime. Resolves to a disposer. A plugin that requires
   * a consent purpose waits for it (and follows it) like the ones in `plugins`.
   */
  async use(plugin: Plugin<any>): Promise<() => Promise<void>> {
    const purpose = purposeOf(plugin)
    const dispose = async () => {
      this.gated.delete(plugin)
      await this.unmount(plugin)
    }
    if (purpose) {
      this.gated.set(plugin, purpose)
      if (!this.consent.granted(purpose)) return dispose
    }
    const missing = this.missing(plugin)
    if (missing.length > 0) {
      this.gated.delete(plugin)
      throw new Error(`[h4b] plugin "${plugin.definition.name}" needs ${missing.join(', ')}`)
    }
    await this.mount(plugin)
    if (purpose) await this.adoptStorage(plugin)
    return dispose
  }

  /* ------------------------------------------------------------------------ */
  /* Consent                                                                  */
  /* ------------------------------------------------------------------------ */

  /** Mounts and unmounts gated plugins to match consent. Serialized. */
  private reconcileConsent(): Promise<void> {
    const run = async () => {
      if (!this.started || this.stopping) return
      for (const [plugin, purpose] of [...this.gated]) {
        const state = this.consent.state(purpose)
        const mounted = this.mounted.has(plugin)
        try {
          if (state === 'granted' && !mounted) {
            this.erased.delete(plugin)
            const missing = this.missing(plugin)
            if (missing.length > 0) {
              throw new Error(`[h4b] plugin "${plugin.definition.name}" needs ${missing.join(', ')}`)
            }
            await this.mount(plugin)
            await this.adoptStorage(plugin)
          } else if (state !== 'granted' && mounted) {
            await this.revoke(plugin, purpose)
          } else if (state === 'denied' && !mounted && !this.erased.has(plugin) && this.consentManager.erases(purpose)) {
            // Stored on an earlier visit: erase it without mounting, so `apply` never runs while denied.
            this.erased.add(plugin)
            await plugin.definition.erase?.(this, await this.configOf(plugin))
          }
        } catch (error) {
          this.emit('error', { error, source: 'consent' })
        }
      }
    }
    this.reconciling = this.reconciling.then(run, run)
    return this.reconciling
  }

  /**
   * A storage mounted after start: restores what it kept if nothing was typed
   * yet; otherwise the conversation on screen wins and is saved.
   */
  private async adoptStorage(plugin: Plugin<any>) {
    if (this.services.get('storage')?.by !== plugin.definition.name) return
    const storage = this.get('storage')!
    try {
      const stored = await storage.load()
      const typed = this.conversation.messages.some((m) => m.role === 'user')
      if (this.running) return // the job saves when it ends
      if (stored && !typed) this.restoreFromStorage(stored)
      else if (
        this.conversation.messages.length > 0 ||
        Object.keys(this.conversation.attributes).length > 0 ||
        Object.keys(this.conversation.pluginStates).length > 0
      ) {
        await this.persist()
      }
    } catch (error) {
      this.emit('error', { error, source: 'storage' })
    }
  }

  /** Unmounts a plugin whose purpose is no longer granted and erases what it stored. The conversation in memory stays. */
  private async revoke(plugin: Plugin<any>, purpose: string) {
    const entry = this.mounted.get(plugin)
    if (!entry) return
    const storage = this.services.get('storage')?.by === plugin.definition.name ? this.get('storage') : undefined
    const handlers = entry.ctx.revokeHandlers
    await this.unmount(plugin) // from here on nothing new is saved through it
    this.erased.add(plugin)
    if (!this.consentManager.erases(purpose)) return
    await this.saving // a save already under way must not land after the erase
    try {
      await storage?.clear()
    } catch (error) {
      this.emit('error', { error, source: 'storage' })
    }
    for (const handler of handlers) {
      try {
        await handler()
      } catch (error) {
        this.emit('error', { error, source: plugin.definition.name })
      }
    }
  }

  private missing(plugin: Plugin<any>): (keyof Services)[] {
    return (plugin.definition.inject ?? []).filter((key) => !this.services.has(key))
  }

  private async mount(plugin: Plugin<any>) {
    const { definition } = plugin
    if (this.mounted.has(plugin)) return
    const apiVersion = definition.apiVersion ?? API_VERSION
    if (apiVersion !== API_VERSION) {
      throw new Error(
        `[h4b] plugin "${definition.name}" targets API ${apiVersion}, kernel provides ${API_VERSION}`,
      )
    }
    const config = await this.configOf(plugin)
    const ctx = new PluginContext(this, definition.name)
    this.mounted.set(plugin, { ctx, inject: definition.inject ?? [] })
    try {
      await definition.apply(ctx, config)
    } catch (error) {
      this.mounted.delete(plugin)
      await ctx.dispose()
      throw new Error(`[h4b] plugin "${definition.name}" failed to mount: ${(error as Error).message}`, {
        cause: error,
      })
    }
    for (const key of definition.provides ?? []) {
      if (this.services.get(key)?.by !== definition.name) {
        console.warn(`[h4b] plugin "${definition.name}" declares "${String(key)}" but did not provide it`)
      }
    }
    this.emit('plugin.mounted', { name: definition.name })
  }

  private async configOf(plugin: Plugin<any>): Promise<unknown> {
    const { definition } = plugin
    if (!definition.config) return plugin.config
    try {
      return await validate(definition.config, plugin.config ?? {})
    } catch (error) {
      throw new Error(`[h4b] invalid config for plugin "${definition.name}": ${(error as Error).message}`)
    }
  }

  private async unmount(plugin: Plugin<any>) {
    const entry = this.mounted.get(plugin)
    if (!entry) return
    this.mounted.delete(plugin)
    await entry.ctx.dispose()
    this.emit('plugin.disposed', { name: plugin.definition.name })
  }

  /* ------------------------------------------------------------------------ */
  /* Services, events and interceptors                                        */
  /* ------------------------------------------------------------------------ */

  provide<K extends keyof Services>(key: K, service: Services[K], by = 'host'): () => void {
    const current = this.services.get(key)
    if (current) {
      throw new Error(`[h4b] service "${String(key)}" is already provided by "${current.by}"`)
    }
    const entry = { service, by }
    this.services.set(key, entry)
    if (key === 'transport') this.connectTransport(service as Services['transport'])
    this.emit('service.provided', { key, by })
    return () => {
      if (this.services.get(key) !== entry) return
      this.services.delete(key)
      if (key === 'transport') this.disconnectTransport?.()
      this.emit('service.removed', { key, by })
      if (this.stopping) return
      // Plugins that injected this service can't keep running without it.
      for (const [plugin, mounted] of this.mounted) {
        if (mounted.inject.includes(key)) void this.unmount(plugin)
      }
    }
  }

  get<K extends keyof Services>(key: K): Services[K] | undefined {
    return this.services.get(key)?.service as Services[K] | undefined
  }

  /** Notification listener: never blocks the flow; may be sync or async. */
  on<K extends keyof Events>(event: K, listener: (payload: Events[K]) => unknown): () => void {
    return this.bus.on(event, listener)
  }

  once<K extends keyof Events>(event: K, listener: (payload: Events[K]) => unknown): () => void {
    return this.bus.once(event, listener)
  }

  emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    this.bus.emit(event, payload)
  }

  /** Resolves with the next event payload that satisfies `predicate`. */
  when<K extends keyof Events>(
    event: K,
    predicate: (payload: Events[K]) => boolean = () => true,
    options: { signal?: AbortSignal; timeout?: number } = {},
  ): Promise<Events[K]> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = () => {
        off()
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const off = this.bus.on(event, (payload) => {
        if (!predicate(payload)) return
        cleanup()
        resolve(payload)
      })
      const onAbort = () => {
        cleanup()
        reject(options.signal?.reason ?? new Error('Aborted'))
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.timeout !== undefined) {
        timer = setTimeout(() => {
          cleanup()
          reject(new Error(`Timed out waiting for "${String(event)}"`))
        }, options.timeout)
      }
    })
  }

  /**
   * Registers an interceptor. Interceptors are awaited in priority order (lower
   * first) and may be sync or async.
   */
  intercept<K extends keyof Hooks>(hook: K, interceptor: HookInterceptor<K>, priority = 0): () => void {
    const entry = { fn: interceptor, priority }
    const list = [...(this.interceptors.get(hook) ?? []), entry].sort((a, b) => a.priority - b.priority)
    this.interceptors.set(hook, list)
    return () => {
      this.interceptors.set(hook, (this.interceptors.get(hook) ?? []).filter((e) => e !== entry))
    }
  }

  private hasInterceptors(hook: keyof Hooks): boolean {
    return (this.interceptors.get(hook)?.length ?? 0) > 0
  }

  private async runHooks<K extends keyof Hooks>(hook: K, value: Hooks[K]): Promise<Hooks[K] | null> {
    let current = value
    for (const { fn } of this.interceptors.get(hook) ?? []) {
      const next = await fn(current)
      if (next === null) return null
      if (next !== undefined) current = next as Hooks[K]
    }
    return current
  }

  /* ------------------------------------------------------------------------ */
  /* Store (for UI bindings)                                                  */
  /* ------------------------------------------------------------------------ */

  subscribe(listener: () => void): () => void {
    this.subscribers.add(listener)
    return () => this.subscribers.delete(listener)
  }

  getSnapshot(): H4BSnapshot {
    this.snapshotCache ??= {
      threadId: this.conversation.threadId,
      messages: this.conversation.messages,
      state: this.conversation.state,
      context: [...this.contextSignals.values()],
      busy: this.running,
      turn: this.turn,
      queued: this.queue.flatMap((job) => (job.kind === 'signal' ? [job.signal] : [])),
      input: this.input,
      paused: [...this.holds.values()],
      retriable: this.retriable,
    }
    return this.snapshotCache
  }

  get messages(): Message[] {
    return this.conversation.messages
  }

  get state(): unknown {
    return this.conversation.state
  }

  get busy(): boolean {
    return this.running
  }

  /** Someone is holding the queue (`pause()`): queued jobs wait. */
  get paused(): boolean {
    return this.holds.size > 0
  }

  /**
   * Holds the queue: the job running now finishes, and turns, `runAction`
   * and `push` wait in order until every pause is released. Returns the
   * release (calling it again does nothing). Pauses add up: with several,
   * the queue runs once the last one is released. `reason` shows in
   * `getSnapshot().paused` and on `queue.paused` (default `app`).
   */
  pause(reason = 'app'): () => void {
    const key = Symbol(reason)
    this.holds.set(key, reason)
    if (this.holds.size === 1) this.emit('queue.paused', { paused: true, reasons: [reason] })
    this.invalidate()
    return () => {
      if (!this.holds.delete(key)) return
      this.invalidate()
      if (this.holds.size > 0) return
      this.emit('queue.paused', { paused: false, reasons: [] })
      void this.drain()
    }
  }

  private invalidate() {
    this.snapshotCache = undefined
    for (const listener of this.subscribers) listener()
  }

  /* ------------------------------------------------------------------------ */
  /* Signals                                                                  */
  /* ------------------------------------------------------------------------ */

  /**
   * Fire-and-forget entry point for any input. Triggers are queued and run as
   * turns; context signals are kept for the next turns. Use `ask` to await the
   * outcome.
   */
  signal(input: SignalInput): Signal {
    const signal: Signal = {
      ...input,
      id: input.id ?? createId('sig'),
      kind: input.kind ?? 'trigger',
      timestamp: input.timestamp ?? Date.now(),
    }
    this.emit('signal', signal)
    if (signal.kind === 'context') {
      if (this.hasInterceptors('signal.before')) {
        void this.runHooks('signal.before', signal).then(
          (accepted) => accepted && this.storeContext(accepted),
          (error) => this.emit('error', { error, source: 'hook:signal.before' }),
        )
      } else {
        this.storeContext(signal)
      }
    } else {
      // New input closes the retry window: the failed turn stays as it is.
      this.failed = undefined
      this.admit(signal)
    }
    return signal
  }

  /** Changes the input policy (ADR 0011); applies to the next triggers. */
  setInput(input: InputOptions) {
    this.input = { ...this.input, ...input }
    this.invalidate()
  }

  private policyOf(signal: Signal): WhileBusy {
    if (!CONVERSATIONAL.has(signal.modality)) return 'queue'
    if (signal.whileBusy) return signal.whileBusy
    const rule = this.input.whileBusy ?? 'interrupt'
    if (typeof rule === 'string') return rule
    if (typeof rule === 'object') return rule[signal.modality] ?? 'interrupt'
    try {
      return rule(signal)
    } catch (error) {
      this.emit('error', { error, source: 'input.whileBusy' })
      return 'interrupt'
    }
  }

  /**
   * A transport turn that its own policy lets later input cut or resume.
   * While the route is unknown, input just queues: `runTurn` absorbs it if
   * the route turns out to be the transport (never a command or a capture).
   */
  private interruptible(current = this.current): current is Current & { signal: Signal } {
    return (
      current?.kind === 'signal' &&
      !!current.signal &&
      !current.resumed &&
      current.route === 'transport' &&
      this.policyOf(current.signal) !== 'queue'
    )
  }

  /** Leading queued triggers that may join `signal` (ADR 0011), removed from the queue. */
  private takeJoinable(signal: Signal): Signal[] {
    if (!CONVERSATIONAL.has(signal.modality) || this.policyOf(signal) === 'queue') return []
    const taken: Signal[] = []
    while (true) {
      const next = this.queue[0]
      if (next?.kind !== 'signal' || this.policyOf(next.signal) === 'queue') break
      taken.push(next.signal)
      this.queue.shift()
    }
    if (taken.length > 0) this.invalidate()
    return taken
  }

  /** Queues a trigger, or joins it to one not answered yet, per the input policy. */
  private admit(signal: Signal) {
    const policy = this.running ? this.policyOf(signal) : 'queue'
    if (policy === 'queue') return this.enqueue({ kind: 'signal', signal })

    const last = this.queue.at(-1)
    if (last?.kind === 'signal' && this.policyOf(last.signal) !== 'queue') {
      const merged = mergeSignals(last.signal, signal)
      this.queue[this.queue.length - 1] = { ...last, signal: merged }
      this.emit('signal.merged', { signal: merged, from: [last.signal, signal], resumed: false })
      if (policy === 'interrupt' && this.interruptible()) void this.interrupt({ by: signal.modality })
      this.invalidate()
      return
    }

    const current = this.current
    if (this.interruptible(current) && !current.output) {
      // Nothing came out yet: run the turn again with both inputs as one message.
      current.resumed = true
      const merged = mergeSignals(current.signal, signal)
      const turnId = current.turnId
      if (turnId) this.conversation.removeWhere((m) => m.turnId === turnId)
      this.controller?.abort()
      this.queue.unshift({ kind: 'signal', signal: merged, retryOf: current.retryOf })
      this.emit('signal.merged', { signal: merged, from: [current.signal, signal], resumed: true })
      this.invalidate()
      return
    }

    if (policy === 'interrupt' && this.interruptible(current)) void this.interrupt({ by: signal.modality })
    this.enqueue({ kind: 'signal', signal })
  }

  /** Shortcut for a text trigger. */
  send(text: string, source = 'host'): Signal {
    return this.signal({ modality: 'text', parts: [{ type: 'text', text }], source })
  }

  /** The last transport turn failed and `retry()` would run it again. */
  get retriable(): boolean {
    return !!this.failed && this.failed.retryable && !this.failed.wrote
  }

  /**
   * Runs the last failed transport turn again (ADR 0033): what it left in the
   * history goes away and its trigger is queued as a new turn, with the
   * original `turnId` in `TurnRequest.retryOf`. No new user message is added.
   * Returns the trigger, or `undefined` when there is nothing to retry: no
   * failed turn, new input since, or an error with `retryable: false`. When
   * the failed turn ran an action that is not `readOnly`, it only runs again
   * with `force`.
   */
  retry(options: { force?: boolean } = {}): Signal | undefined {
    const failed = this.failed
    if (!failed || !failed.retryable || (failed.wrote && !options.force)) return undefined
    this.failed = undefined
    this.conversation.removeWhere((m) => m.turnId === failed.turnId)
    let restored = false
    for (const signal of failed.once) {
      const key = signal.key ?? signal.source
      // A newer signal under the same key wins.
      if (this.contextSignals.has(key)) continue
      this.contextSignals.set(key, signal)
      restored = true
    }
    if (restored) this.contextChanged()
    this.enqueue({ kind: 'signal', signal: failed.signal, retryOf: failed.root })
    return failed.signal
  }

  /** Sends a trigger and resolves when its turn finishes. */
  async ask(input: string | SignalInput, options: { signal?: AbortSignal; timeout?: number } = {}): Promise<TurnResult> {
    const signalInput: SignalInput =
      typeof input === 'string' ? { modality: 'text', parts: [{ type: 'text', text: input }], source: 'host' } : input
    const id = signalInput.id ?? createId('sig')
    // Its result is awaited: never merged with other input unless asked.
    signalInput.whileBusy ??= 'queue'
    const finished = this.when(
      'turn.status',
      (status) => status.signal?.id === id && FINAL_PHASES.includes(status.phase),
      options,
    )
    this.signal({ ...signalInput, id, kind: 'trigger' })
    const status = await finished
    const start = this.messages.findIndex((m) => m.role === 'user' && m.signalId === id)
    return { status, messages: start >= 0 ? this.messages.slice(start) : [] }
  }

  /**
   * Delivers stimuli that arrive outside a request/response turn (server push,
   * long-running jobs, proactive messages). They are queued with the turns, so
   * ordering is preserved. Resolves when they have been applied.
   */
  push(stimuli: Iterable<Stimulus> | AsyncIterable<Stimulus>): Promise<void> {
    return new Promise((resolve) => this.enqueue({ kind: 'push', stimuli, done: resolve }))
  }

  /**
   * Runs an action through the queue and records it in history, like a turn
   * without a transport: for external agents (route `agent`) or host UI that
   * wants a visible trace (route `direct`). Never throws: resolves the outcome.
   */
  runAction(name: string, args: unknown = {}, options: { origin?: Origin } = {}): Promise<ActionOutcome> {
    return new Promise((done) => this.enqueue({ kind: 'action', name, args, origin: options.origin ?? 'user', done }))
  }

  removeContext(key: string) {
    if (this.contextSignals.delete(key)) this.contextChanged()
  }

  get context(): Signal[] {
    return [...this.contextSignals.values()]
  }

  /** Removes one-turn context signals that a request to the transport carried (ADR 0015). */
  private consumeOnce(sent: Signal[]) {
    let changed = false
    for (const signal of sent) {
      if (!signal.once) continue
      const key = signal.key ?? signal.source
      // A newer signal under the same key was not sent yet: keep it.
      if (this.contextSignals.get(key) !== signal) continue
      this.contextSignals.delete(key)
      this.spent.push(signal)
      changed = true
    }
    if (changed) this.contextChanged()
  }

  private storeContext(signal: Signal) {
    this.contextSignals.set(signal.key ?? signal.source, signal)
    this.contextChanged()
  }

  private contextChanged() {
    this.emit('context.changed', this.context)
    this.invalidate()
  }

  private connectTransport(transport: Services['transport']) {
    if (!transport.connect) return
    this.disconnectTransport = transport.connect((stimuli) => void this.push(stimuli))
  }

  /* ------------------------------------------------------------------------ */
  /* Router                                                                   */
  /* ------------------------------------------------------------------------ */

  addMatcher(matcher: Matcher): () => void {
    this.matchers = [...this.matchers, matcher].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
    return () => {
      this.matchers = this.matchers.filter((m) => m !== matcher)
    }
  }

  /**
   * Routes trigger signals to `handler` (bypassing menu and transport) until
   * released. The most recent capture wins; `accepts` lets it take only some.
   */
  capture(handler: CaptureHandler, options: CaptureOptions = {}): () => void {
    const entry = { handler, accepts: options.accepts }
    this.captures = [...this.captures, entry]
    return () => {
      this.captures = this.captures.filter((c) => c !== entry)
    }
  }

  private async findCapture(signal: Signal): Promise<CaptureHandler | undefined> {
    for (const entry of [...this.captures].reverse()) {
      try {
        if (!entry.accepts || (await entry.accepts(signal))) return entry.handler
      } catch (error) {
        this.emit('error', { error, source: 'capture.accepts' })
      }
    }
    return undefined
  }

  /** Cancels the running turn (e.g. barge-in). */
  abort(options: { clearQueue?: boolean } = {}) {
    if (options.clearQueue) {
      for (const job of this.queue) if (job.kind === 'push') job.done()
      this.queue = []
    }
    this.controller?.abort()
  }

  /**
   * Interrupts the reply (barge-in, "stop and send"): aborts the running job
   * and marks the assistant message in progress as `interrupted`, cut where
   * the `interrupt.before` interceptors say the user stopped getting it (by
   * default, everything shown). When idle, it cuts the last assistant message
   * only if an interceptor says part of it was not delivered (e.g. speech).
   * `by` says who cut it (default `api`); it goes to `turn.interrupted` and,
   * unless `input.reportInterruptions` is false, to the backend on the next
   * turn as the one-turn context signal `conversation.interrupted` (ADR 0015).
   */
  async interrupt(options: { clearQueue?: boolean; by?: string } = {}): Promise<void> {
    const by = options.by ?? 'api'
    // A turn still producing its reply (not one that finished and is being saved).
    const turnId = this.running ? this.current?.turnId : undefined
    const busy = !!turnId && this.turn?.turnId === turnId && !FINAL_PHASES.includes(this.turn.phase)
    const messages = this.conversation.messages
    const target = [...messages]
      .reverse()
      .find((m): m is AssistantMessage => m.role === 'assistant' && (!busy || m.turnId === turnId))
    const cut = busy && !!target
    if (target && cut) this.conversation.update<AssistantMessage>(target.id, (m) => ({ ...m, interrupted: true }))
    if (this.running || options.clearQueue) this.abort(options)
    if (!target) {
      this.emit('turn.interrupted', { turnId, by })
      return
    }

    const text = textOf(target)
    let point: InterruptPoint | null = { messageId: target.id, turnId: target.turnId, text, keep: text.length }
    try {
      if (this.hasInterceptors('interrupt.before')) point = await this.runHooks('interrupt.before', point)
    } catch (error) {
      this.emit('error', { error, source: 'hook:interrupt.before' })
    }
    const keep = point ? Math.max(0, Math.min(text.length, Math.floor(point.keep))) : text.length
    if (!cut && keep >= text.length) {
      this.emit('turn.interrupted', { turnId, by })
      return
    }

    const message = this.conversation.find(target.id) as AssistantMessage | undefined
    if (!message) return
    const parts = cutText(message.parts, keep)
    const removed = parts.length === 0 && !message.toolCalls?.length
    if (removed) this.conversation.removeWhere((m) => m.id === message.id)
    else this.conversation.update<AssistantMessage>(message.id, (m) => ({ ...m, parts, interrupted: true, streaming: false }))
    this.emit('turn.interrupted', { turnId: message.turnId, messageId: message.id, kept: text.slice(0, keep), removed, by })
    if (this.input.reportInterruptions !== false) {
      this.signal({
        kind: 'context',
        key: 'conversation.interrupted',
        once: true,
        modality: 'gui-event',
        source: 'h4b',
        parts: [{ type: 'data', name: 'interrupted', value: { messageId: message.id, kept: keep, total: text.length, by } }],
      })
    }
    await this.persist()
  }

  /* ------------------------------------------------------------------------ */
  /* Conversation attributes and experiments (ADR 0017)                       */
  /* ------------------------------------------------------------------------ */

  /**
   * Merges codes into the conversation's attributes: `null` removes a key.
   * Keys are lowercase (`greeting.kind`), values numbers, booleans or codes
   * without spaces (at most 64 characters, 16 attributes); anything else is
   * left out with an `error` (`source: 'conversation.attributes'`). They are
   * saved with the conversation and, through `observability`, go on spans and
   * to the backend as `baggage`. Never put the visitor's text in them.
   */
  setConversationAttributes(changes: Readonly<Record<string, AttributeValue | null | undefined>>): ConversationAttributes {
    const { attributes, rejected } = mergeAttributes(this.conversation.attributes, changes)
    if (rejected.length > 0) {
      this.emit('error', {
        error: new Error(`[h4b] invalid conversation attributes left out: ${rejected.join(', ')}`),
        source: 'conversation.attributes',
      })
    }
    const before = this.conversation.attributes
    const changed =
      Object.keys(before).length !== Object.keys(attributes).length ||
      Object.entries(attributes).some(([key, value]) => before[key] !== value)
    if (!changed) return before
    this.conversation.setAttributes(attributes)
    if (!this.running) void this.persist() // a running job saves when it ends
    return attributes
  }

  /**
   * Records that the visitor saw a variant of `experiment` (e.g. the greeting
   * drawn). Kept in memory for the current conversation, never stored, so
   * `observability` records it even when `analytics` is granted later.
   */
  expose(experiment: string, attributes: Readonly<Record<string, AttributeValue>> = this.conversation.attributes): Exposure | undefined {
    if (!isAttributeKey(experiment)) {
      this.emit('error', { error: new Error(`[h4b] invalid experiment name: ${experiment}`), source: 'experiment' })
      return undefined
    }
    const exposure: Exposure = Object.freeze({
      experiment,
      attributes: cleanAttributes(attributes),
      threadId: this.conversation.threadId,
      at: Date.now(),
    })
    this._exposures = [...this._exposures, exposure]
    this.emit('experiment.exposed', exposure)
    return exposure
  }

  /* ------------------------------------------------------------------------ */
  /* Persisted plugin slots (ADR 0024)                                        */
  /* ------------------------------------------------------------------------ */

  /**
   * Returns a per-conversation persisted slot stored in `SessionSnapshot.plugins`
   * (ADR 0024). Plugins should prefer `ctx.slot(key?)`, which defaults `key` to
   * the plugin's name and cleans up subscriptions on dispose.
   */
  slot<T = unknown>(key: string, options: PluginSlotOptions = {}): PluginSlot<T> {
    const reset = options.reset
    // The first call that says `reset` fixes the policy; calls without it only read and write.
    if (reset && isPluginSlotKey(key)) {
      const known = this.slotPolicies.get(key)
      if (known === undefined) {
        this.slotPolicies.set(key, reset)
        if (reset === 'keep') this.conversation.keepOnReset(key)
      } else if (known !== reset) {
        this.emit('error', {
          error: new Error(`[h4b] plugin slot "${key}" already uses reset: '${known}'; reset: '${reset}' was ignored.`),
          source: 'plugin.state',
        })
      }
    }
    const clear = () => {
      if (!isPluginSlotKey(key)) {
        this.emit('error', { error: new Error(`[h4b] invalid plugin slot key: ${key}`), source: 'plugin.state' })
        return
      }
      if (this.conversation.clearPluginState(key) && (!this.running || !this.controller)) {
        void this.persist()
      }
    }
    return {
      key,
      get: () => this.conversation.getPluginState<T>(key),
      set: (value) => {
        if (!isPluginSlotKey(key)) {
          this.emit('error', { error: new Error(`[h4b] invalid plugin slot key: ${key}`), source: 'plugin.state' })
          return
        }
        if (value === undefined) {
          clear()
          return
        }
        if (!isJsonValue(value)) {
          this.emit('error', {
            error: new Error(`[h4b] plugin slot "${key}" value must be plain JSON-serializable data.`),
            source: 'plugin.state',
          })
          return
        }
        if (
          !Object.hasOwn(this.conversation.pluginStates, key) &&
          Object.keys(this.conversation.pluginStates).length >= MAX_PLUGIN_SLOTS
        ) {
          this.emit('error', {
            error: new Error(`[h4b] plugin slot limit (${MAX_PLUGIN_SLOTS}) reached; "${key}" was not saved.`),
            source: 'plugin.state',
          })
          return
        }
        if (this.conversation.setPluginState(key, value) && (!this.running || !this.controller)) {
          void this.persist()
        }
      },
      clear,
      subscribe: (listener) =>
        this.bus.on('plugin.state', (event) => {
          if (event.key === key) listener(event.value as T | undefined, event.reason)
        }),
    }
  }

  /** Exposures belong to the conversation that was on screen, not to the one restored. */
  private restoreFromStorage(snapshot: unknown) {
    const parsed = parseSessionSnapshot(snapshot, {
      onRejectedPluginSlots: (keys) => {
        this.emit('error', {
          error: new Error(`[h4b] invalid plugin state slots left out: ${keys.join(', ')}`),
          source: 'plugin.state',
        })
      },
    })
    if (!parsed) {
      this.emit('error', { error: new Error('Invalid session snapshot was rejected.'), source: 'storage' })
      return
    }
    this._exposures = []
    this.failed = undefined
    this.conversation.restore(parsed)
  }

  /** Exposures of the conversation on screen (see `expose`). Cleared by `reset()` and by a restore. */
  get exposures(): readonly Exposure[] {
    return this._exposures
  }

  /** Starts a new thread and clears stored history. Slots marked `reset: 'keep'` move to the new thread and are saved with it. */
  async reset(threadId?: string) {
    this.abort({ clearQueue: true })
    this._exposures = []
    this.failed = undefined
    this.conversation.reset(threadId)
    await this.get('storage')?.clear()
    if (Object.keys(this.conversation.pluginStates).length > 0) await this.persist()
  }

  /* ------------------------------------------------------------------------ */
  /* Turns                                                                    */
  /* ------------------------------------------------------------------------ */

  private enqueue(job: Job) {
    this.queue.push(job)
    this.invalidate()
    void this.drain()
  }

  private async drain() {
    if (this.running) return
    this.running = true
    this.invalidate()
    try {
      while (this.queue.length > 0 && this.holds.size === 0) {
        const job = this.queue.shift()!
        this.current = {
          kind: job.kind,
          signal: job.kind === 'signal' ? job.signal : undefined,
          output: false,
          retryOf: job.kind === 'signal' ? job.retryOf : undefined,
        }
        this.invalidate()
        if (job.kind === 'signal') await this.runTurn(job.signal, job.retryOf)
        else if (job.kind === 'push') await this.runPush(job)
        else await this.runActionJob(job)
      }
    } finally {
      this.running = false
      this.current = undefined
      this.invalidate()
    }
  }

  private setStatus(turnId: string, phase: TurnPhase, route?: Route, signal?: Signal, error?: string, failure?: Failure) {
    const retryOf = this.retrying?.turnId === turnId ? this.retrying.retryOf : undefined
    const { message: _message, ...details } = failure ?? { message: '' }
    this.turn = { turnId, phase, route, signal, error, ...details, ...(retryOf ? { retryOf } : {}), at: Date.now() }
    this.emit('turn.status', this.turn)
    this.invalidate()
  }

  private async runTurn(incoming: Signal, retryOf?: string) {
    const turnId = createId('turn')
    const controller = new AbortController()
    this.controller = controller
    this.retrying = retryOf ? { turnId, retryOf } : undefined
    this.spent = []
    this.wrote = false
    let route: Route | undefined
    let raw = incoming
    let signal = incoming
    if (this.current?.signal === incoming) this.current.turnId = turnId
    this.setStatus(turnId, 'received', undefined, signal)

    try {
      let capture: CaptureHandler | undefined
      let match: Match | undefined
      while (true) {
        const accepted = await this.runHooks('signal.before', raw)
        if (!accepted) {
          this.setStatus(turnId, 'aborted', undefined, raw, 'Dropped by signal.before interceptor')
          return
        }
        signal = { ...accepted, id: raw.id }
        capture = await this.findCapture(signal)
        match = capture ? undefined : await this.findMatch(signal)
        route = capture ? 'capture' : match ? 'direct' : 'transport'
        if (route !== 'transport' || controller.signal.aborted) break
        // Input that arrived while this one was being routed joins it.
        const joinable = this.takeJoinable(raw)
        if (joinable.length === 0) break
        const merged = joinable.reduce(mergeSignals, raw)
        this.emit('signal.merged', { signal: merged, from: [raw, ...joinable], resumed: false })
        raw = merged
        if (this.current?.turnId === turnId) this.current.signal = merged
      }
      // Interrupted before it started.
      if (controller.signal.aborted) {
        this.setStatus(turnId, 'aborted', route, signal)
        return
      }
      if (route === 'transport' && this.options.unmatched === 'drop') {
        this.setStatus(turnId, 'unmatched', undefined, signal)
        return
      }
      if (this.current?.turnId === turnId) this.current.route = route
      this.appendUser(signal, route, turnId)
      this.setStatus(turnId, 'acting', route, signal)

      if (capture) await capture(signal)
      else if (match) await this.runDirect(turnId, match, controller.signal)
      else await this.runTransport(turnId, controller.signal)

      this.setStatus(turnId, controller.signal.aborted ? 'aborted' : 'done', route, signal)
    } catch (error) {
      if (controller.signal.aborted) {
        this.setStatus(turnId, 'aborted', route, signal)
      } else {
        const failure = failureOf(error)
        const message = failure.message
        this.emit('error', { error, source: `turn:${route ?? 'unknown'}` })
        this.emit('stimulus', { turnId, stimulus: { type: 'error', ...failure } })
        // Input that arrived meanwhile already closed the retry window.
        if (route === 'transport' && !this.queue.some((job) => job.kind === 'signal')) {
          this.failed = {
            turnId,
            root: retryOf ?? turnId,
            signal: raw,
            once: this.spent,
            wrote: this.wrote,
            retryable: failure.retryable !== false,
          }
        }
        this.setStatus(turnId, 'error', route, signal, message, failure)
      }
    } finally {
      if (this.controller === controller) this.controller = undefined
      await this.persist()
    }
  }

  private async runPush(job: Extract<Job, { kind: 'push' }>) {
    const turnId = createId('turn')
    const controller = new AbortController()
    this.controller = controller
    const round: RoundState = { turnId, route: 'push', pending: [], resolved: new Set(), callIdsInRound: new Set(), redirectedMessageIds: new Map(), rejectedMessageErrors: new Set() }
    this.setStatus(turnId, 'acting', 'push')
    try {
      for await (const stimulus of job.stimuli) {
        if (controller.signal.aborted) break
        await this.deliver(turnId, stimulus, round)
      }
      this.closeStreaming(round)
      // Pushed action calls run like assistant calls; results are recorded but no turn continues.
      for (const call of round.pending.filter((c) => !round.resolved.has(c.id))) {
        await this.invokeAction(turnId, call, 'assistant', controller.signal, round)
      }
      this.setStatus(turnId, controller.signal.aborted ? 'aborted' : 'done', 'push')
    } catch (error) {
      const message = (error as Error)?.message ?? String(error)
      this.emit('error', { error, source: 'turn:push' })
      this.setStatus(turnId, 'error', 'push', undefined, message)
    } finally {
      if (this.controller === controller) this.controller = undefined
      await this.persist()
      job.done()
    }
  }

  private async runActionJob(job: Extract<Job, { kind: 'action' }>) {
    const turnId = createId('turn')
    const controller = new AbortController()
    this.controller = controller
    const route: Route = job.origin === 'agent' ? 'agent' : 'direct'
    const round: RoundState = { turnId, route, pending: [], resolved: new Set(), callIdsInRound: new Set(), redirectedMessageIds: new Map(), rejectedMessageErrors: new Set() }
    const call: ToolCall = { id: createId('call'), name: job.name, args: job.args }
    let outcome: ActionOutcome = {}
    this.setStatus(turnId, 'acting', route)
    try {
      await this.deliver(turnId, { type: 'action.call', callId: call.id, name: call.name, args: call.args }, round)
      this.closeStreaming(round)
      outcome = await this.invokeAction(turnId, call, job.origin, controller.signal, round)
      this.setStatus(turnId, outcome.error ? 'error' : 'done', route, undefined, outcome.error)
    } catch (error) {
      outcome = { error: (error as Error)?.message ?? String(error) }
      this.setStatus(turnId, 'error', route, undefined, outcome.error)
    } finally {
      if (this.controller === controller) this.controller = undefined
      await this.persist()
      job.done(outcome)
    }
  }

  private async findMatch(signal: Signal): Promise<Match | undefined> {
    const threshold = this.options.matchThreshold ?? 0.75
    for (const matcher of this.matchers) {
      try {
        const match = await matcher.match(signal)
        if (!match || (match.confidence ?? 1) < threshold) continue
        const action = this.actions.get(match.action)
        if (action && (!action.exposeTo || action.exposeTo.includes('user'))) return match
      } catch (error) {
        this.emit('error', { error, source: `matcher:${matcher.name}` })
      }
    }
    return undefined
  }

  private appendUser(signal: Signal, route: Route, turnId: string) {
    this.conversation.append<UserMessage>({
      id: createId('msg'),
      role: 'user',
      turnId,
      parts: signal.parts,
      modality: signal.modality,
      source: signal.source,
      signalId: signal.id,
      route,
      createdAt: signal.timestamp,
    })
  }

  /** Direct command: run the action without a transport, recorded as a synthetic tool call. */
  private async runDirect(turnId: string, match: Match, abortSignal: AbortSignal) {
    const round: RoundState = { turnId, route: 'direct', pending: [], resolved: new Set(), callIdsInRound: new Set(), redirectedMessageIds: new Map(), rejectedMessageErrors: new Set() }
    const callId = createId('call')
    const args = match.args ?? {}
    await this.deliver(turnId, { type: 'action.call', callId, name: match.action, args }, round)

    const outcome = await this.invokeAction(turnId, { id: callId, name: match.action, args }, 'user', abortSignal, round)
    const action = this.actions.get(match.action)
    const reply = outcome.error
      ? outcome.error
      : (match.reply?.(outcome.result) ?? action?.describeResult?.(outcome.result, args))
    const parts = outcome.error ? [] : (match.parts ?? [])
    if (reply || parts.length) {
      const messageId = createId('msg')
      await this.deliver(turnId, { type: 'message.start', messageId }, round)
      if (reply) await this.deliver(turnId, { type: 'message.delta', messageId, delta: reply }, round)
      for (const part of parts) await this.deliver(turnId, { type: 'message.part', messageId, part }, round)
      await this.deliver(turnId, { type: 'message.end', messageId }, round)
    }
    this.closeStreaming(round)
    if (outcome.error) throw new ActionError(outcome.error, 'failed')
  }

  private async runTransport(turnId: string, abortSignal: AbortSignal) {
    const transport = this.get('transport')
    if (!transport) throw new Error('No transport configured')
    const maxRoundtrips = this.options.maxActionRoundtrips ?? 5

    for (let roundIndex = 0; roundIndex <= maxRoundtrips; roundIndex++) {
      const round: RoundState = { turnId, route: 'transport', pending: [], resolved: new Set(), callIdsInRound: new Set(), redirectedMessageIds: new Map(), rejectedMessageErrors: new Set() }
      const request = await this.runHooks('request.before', {
        threadId: this.conversation.threadId,
        turnId,
        requestId: `${turnId}.${roundIndex}`,
        ...(this.retrying?.turnId === turnId ? { retryOf: this.retrying.retryOf } : {}),
        messages: this.conversation.messages,
        context: this.context,
        actions: this.actions.describe('assistant'),
        state: this.conversation.state,
      } satisfies TurnRequest)
      if (!request) throw new Error('Request cancelled by request.before interceptor')
      this.consumeOnce(request.context)

      for await (const stimulus of transport.run(request, abortSignal)) {
        if (abortSignal.aborted) break
        await this.deliver(turnId, stimulus, round)
      }
      this.closeStreaming(round)
      if (abortSignal.aborted) return
      if (round.failure) throw new TurnFailure(round.failure)

      const unresolved = round.pending.filter((call) => !round.resolved.has(call.id))
      if (unresolved.length === 0) return
      if (roundIndex === maxRoundtrips) {
        throw new Error(`Stopped after ${maxRoundtrips} action round trips`)
      }
      for (const call of unresolved) {
        if (abortSignal.aborted) return
        await this.invokeAction(turnId, call, 'assistant', abortSignal, round)
      }
    }
  }

  private async invokeAction(
    turnId: string,
    call: ToolCall,
    origin: Origin,
    abortSignal: AbortSignal,
    round: RoundState,
  ): Promise<ActionOutcome> {
    let outcome: ActionOutcome
    let toolError: string | undefined
    // The handler ran: a refusal before it (not exposed, invalid arguments, denied) changes nothing.
    let ran = true
    try {
      const result = await this.actions.invoke(call.name, call.args, {
        origin,
        ...(origin === 'assistant' ? { channel: 'tool' as const } : {}),
        callId: call.id,
        signal: abortSignal,
        surface: (surface) => this.applyStimulus(turnId, { type: 'ui.surface', ...surface }, round),
      })
      outcome = { result }
    } catch (error) {
      if (error instanceof ActionError) {
        outcome = { error: error.message }
        if (error.code === 'failed') toolError = `Action "${call.name}" failed`
        else ran = false
      } else {
        outcome = { error: (error as Error)?.message ?? String(error) }
        toolError = `Action "${call.name}" failed`
      }
    }
    if (ran && round.route === 'transport' && !this.actions.get(call.name)?.readOnly) this.wrote = true
    this.conversation.rememberCallId(call.id)
    this.emit('action.invoked', { name: call.name, origin, callId: call.id, ...outcome })
    this.conversation.append<ToolMessage>({
      id: createId('msg'),
      role: 'tool',
      toolCallId: call.id,
      name: call.name,
      ...(outcome.result !== undefined ? { result: outcome.result } : { result: null }),
      ...(outcome.error !== undefined ? { error: toolError ?? outcome.error } : {}),
      route: round.route,
      turnId: round.turnId,
      createdAt: Date.now(),
    })
    round.resolved.add(call.id)
    this.emit('stimulus', {
      turnId,
      stimulus: {
        type: 'action.result',
        callId: call.id,
        name: call.name,
        result: outcome.error ? { error: outcome.error } : outcome.result,
      },
    })
    return outcome
  }

  private openAssistant(round: RoundState, id: string): string {
    if (!this.conversation.find(id)) {
      this.conversation.append<AssistantMessage>({
        id,
        role: 'assistant',
        parts: [],
        route: round.route,
        turnId: round.turnId,
        streaming: true,
        createdAt: Date.now(),
      })
    }
    round.lastAssistantId = id
    return id
  }

  private redirectRejectedMessageId(round: RoundState, rejected: string): string {
    let replacement = round.redirectedMessageIds.get(rejected)
    if (!replacement) {
      replacement = createId('msg')
      round.redirectedMessageIds.set(rejected, replacement)
      if (!round.rejectedMessageErrors.has(rejected)) {
        round.rejectedMessageErrors.add(rejected)
        this.emit('error', {
          error: new Error(`Rejected stimulus message id "${rejected}" (not an assistant message of the current turn).`),
          source: 'stimulus',
        })
      }
    }
    return this.openAssistant(round, replacement)
  }

  private resolveAssistantMessageId(round: RoundState, messageId?: string): string {
    if (messageId) {
      const redirected = round.redirectedMessageIds.get(messageId)
      if (redirected) return redirected

      const existing = this.conversation.find(messageId)
      if (existing) {
        if (existing.role === 'assistant' && existing.turnId === round.turnId) {
          round.lastAssistantId = messageId
          return messageId
        }
        return this.redirectRejectedMessageId(round, messageId)
      }
      return this.openAssistant(round, messageId)
    }
    return this.openAssistant(round, round.lastAssistantId ?? createId('msg'))
  }

  /** A call id runs at most once per conversation, so a transport that repeats `action.call` can't run an action twice. */
  private hasToolCall(callId: string, round: RoundState): boolean {
    if (round.callIdsInRound.has(callId)) return true
    if (this.conversation.hasSeenCallId(callId)) return true
    return this.conversation.messages.some(
      (m) => (m.role === 'assistant' && m.toolCalls?.some((c) => c.id === callId)) || (m.role === 'tool' && m.toolCallId === callId),
    )
  }

  /** Runs `stimulus.before` interceptors (which may expand one stimulus into several), then applies each stimulus. */
  private async deliver(turnId: string, stimulus: Stimulus, round: RoundState) {
    if (!this.hasInterceptors('stimulus.before')) {
      this.applyStimulus(turnId, stimulus, round)
      return
    }
    let items: Stimulus[] = [stimulus]
    for (const { fn } of this.interceptors.get('stimulus.before') ?? []) {
      const next: Stimulus[] = []
      for (const item of items) {
        const result = await fn(item)
        if (result === null) continue
        if (result === undefined) next.push(item)
        else if (Array.isArray(result)) next.push(...result)
        else next.push(result as Stimulus)
      }
      items = next
      if (items.length === 0) return
    }
    for (const item of items) this.applyStimulus(turnId, item, round)
  }

  private applyStimulus(turnId: string, stimulus: Stimulus, round: RoundState) {
    const conversation = this.conversation
    let outgoing: Stimulus = stimulus
    switch (stimulus.type) {
      case 'message.start':
        this.resolveAssistantMessageId(round, stimulus.messageId)
        break
      case 'message.delta': {
        const id = this.resolveAssistantMessageId(round, stimulus.messageId)
        if ((conversation.find(id) as AssistantMessage).interrupted) return
        conversation.appendText(id, stimulus.delta)
        break
      }
      case 'message.part': {
        const id = this.resolveAssistantMessageId(round, stimulus.messageId)
        if ((conversation.find(id) as AssistantMessage).interrupted) return
        const part = stimulus.part
        conversation.update<AssistantMessage>(id, (m) => {
          const index =
            part.type === 'source'
              ? m.parts.findIndex((p) => p.type === 'source' && p.id === part.id)
              : isMediaPart(part) && part.id
                ? m.parts.findIndex((p) => isMediaPart(p) && p.id === part.id)
                : -1
          return { ...m, parts: index < 0 ? [...m.parts, part] : m.parts.with(index, part) }
        })
        break
      }
      case 'message.citations': {
        const id = this.resolveAssistantMessageId(round, stimulus.messageId)
        if ((conversation.find(id) as AssistantMessage).interrupted) return
        const citations = (Array.isArray(stimulus.citations) ? stimulus.citations : []).filter(isCitation)
        if (citations.length !== (stimulus.citations?.length ?? 0)) {
          this.emit('error', { error: new Error('Malformed citations were dropped.'), source: 'message.citations' })
        }
        const message = conversation.find(id) as AssistantMessage
        const index = message.parts.findLastIndex((p) => p.type === 'text')
        if (index < 0) {
          this.emit('error', { error: new Error('Citations need a text part to point into.'), source: 'message.citations' })
          return
        }
        if (!citations.length) return
        conversation.update<AssistantMessage>(id, (m) => {
          const text = m.parts[index] as TextPart
          return { ...m, parts: m.parts.with(index, { ...text, citations: [...(text.citations ?? []), ...citations] }) }
        })
        break
      }
      case 'message.inline_actions': {
        const id = this.resolveAssistantMessageId(round, stimulus.messageId)
        if ((conversation.find(id) as AssistantMessage).interrupted) return
        const raw = Array.isArray(stimulus.actions) ? stimulus.actions : []
        const actions: InlineAction[] = []
        for (const item of raw) {
          const clean = toInlineAction(item)
          if (clean) actions.push(clean)
        }
        if (actions.length !== raw.length) {
          this.emit('error', { error: new Error('Malformed inline actions were dropped.'), source: 'message.inline_actions' })
        }
        if (!actions.length) return
        outgoing = { type: 'message.inline_actions', messageId: id, actions }
        break
      }
      case 'message.end': {
        const id = this.resolveAssistantMessageId(round, stimulus.messageId)
        conversation.update<AssistantMessage>(id, (m) => ({ ...m, streaming: false }))
        break
      }
      case 'action.call': {
        if (this.hasToolCall(stimulus.callId, round)) {
          this.emit('error', {
            error: new Error(`Action call "${stimulus.callId}" (${stimulus.name}) was already received; the repeat was ignored.`),
            source: 'action.call',
          })
          break
        }
        round.callIdsInRound.add(stimulus.callId)
        this.conversation.rememberCallId(stimulus.callId)
        const id = this.resolveAssistantMessageId(round, stimulus.messageId)
        const call: ToolCall = { id: stimulus.callId, name: stimulus.name, args: stimulus.args }
        conversation.update<AssistantMessage>(id, (m) => ({ ...m, toolCalls: [...(m.toolCalls ?? []), call] }))
        round.pending.push(call)
        break
      }
      case 'action.result':
        if (!round.resolved.has(stimulus.callId)) {
          round.resolved.add(stimulus.callId)
          conversation.append<ToolMessage>({
            id: createId('msg'),
            role: 'tool',
            toolCallId: stimulus.callId,
            name: stimulus.name ?? round.pending.find((c) => c.id === stimulus.callId)?.name ?? 'unknown',
            result: stimulus.result,
            route: round.route,
            turnId: round.turnId,
            createdAt: Date.now(),
          })
        }
        break
      case 'ui.surface':
        if (!stimulus.slot || stimulus.slot === 'message') {
          const op = stimulus.op ?? 'snapshot'
          if (op === 'snapshot') {
            const surfaceId = stimulus.surfaceId ?? createId('sfc')
            const kind = stimulus.kind ?? (stimulus.component ? 'component' : 'custom')
            const value = {
              surfaceId,
              kind,
              ...(stimulus.component !== undefined ? { component: stimulus.component } : {}),
              ...(stimulus.payload !== undefined ? { payload: stimulus.payload } : {}),
            }
            const id = this.resolveAssistantMessageId(round, stimulus.messageId)
            const part = { type: 'data' as const, name: 'surface', value }
            conversation.update<AssistantMessage>(id, (m) => {
              const idx = m.parts.findIndex(
                (p) => p.type === 'data' && p.name === 'surface' && (p.value as { surfaceId?: unknown } | undefined)?.surfaceId === surfaceId,
              )
              const parts = idx >= 0 ? m.parts.with(idx, part) : [...m.parts, part]
              return { ...m, parts }
            })
          } else if (op === 'delete' && stimulus.surfaceId) {
            const id = this.resolveAssistantMessageId(round, stimulus.messageId)
            const targetId = stimulus.surfaceId
            conversation.update<AssistantMessage>(id, (m) => ({
              ...m,
              parts: m.parts.filter(
                (p) => !(p.type === 'data' && p.name === 'surface' && (p.value as { surfaceId?: unknown } | undefined)?.surfaceId === targetId),
              ),
            }))
          }
        }
        break
      case 'state.snapshot':
        conversation.setState(stimulus.state)
        break
      case 'state.patch':
        try {
          conversation.patchState(stimulus.patch)
        } catch (error) {
          this.emit('error', { error, source: 'state.patch' })
        }
        break
      case 'error':
        round.failure = cleanFailure(stimulus)
        return // the turn error path emits the error stimulus
    }
    if (this.current?.turnId === turnId && stimulus.type !== 'message.start' && stimulus.type !== 'message.end') {
      this.current.output = true
    }
    const emitted =
      'messageId' in outgoing && typeof outgoing.messageId === 'string'
        ? { ...outgoing, messageId: round.redirectedMessageIds.get(outgoing.messageId) ?? outgoing.messageId }
        : outgoing
    this.emit('stimulus', { turnId, stimulus: emitted })
  }

  private closeStreaming(round: RoundState) {
    for (const message of this.conversation.messages) {
      if (message.role === 'assistant' && message.streaming && message.route === round.route) {
        this.conversation.update<AssistantMessage>(message.id, (m) => ({ ...m, streaming: false }))
      }
    }
  }

  /**
   * Saves the conversation now through the storage service, after the
   * `storage.before` interceptors. Saves run one at a time. Never throws:
   * failures are reported as `error` events from `storage`. The kernel calls
   * it after every job.
   */
  persist(): Promise<void> {
    const run = async () => {
      const storage = this.get('storage')
      if (!storage) return
      try {
        const snapshot = this.hasInterceptors('storage.before')
          ? await this.runHooks('storage.before', this.conversation.snapshot())
          : this.conversation.snapshot()
        if (snapshot) await storage.save(snapshot)
      } catch (error) {
        this.emit('error', { error, source: 'storage' })
      }
    }
    this.saving = this.saving.then(run, run)
    return this.saving
  }
}

/** Joins two triggers into one message: the later one's identity, both inputs. */
function mergeSignals(first: Signal, second: Signal): Signal {
  const parts: Part[] = [...first.parts]
  for (const part of second.parts) {
    const last = parts.at(-1)
    if (last?.type === 'text' && part.type === 'text') {
      // Speech continues a sentence; typed messages are separate lines.
      const glue = second.modality === 'text' && first.modality === 'text' ? '\n' : ' '
      parts[parts.length - 1] = { type: 'text', text: `${last.text}${glue}${part.text}` }
    } else {
      parts.push(part)
    }
  }
  const mergedFrom = [...((first.meta?.mergedFrom as string[] | undefined) ?? []), first.id]
  return { ...second, parts, meta: { ...first.meta, ...second.meta, mergedFrom } }
}

/** Keeps the first `keep` characters of the text parts (and the citations inside them); other parts stay. */
function cutText(parts: Part[], keep: number): Part[] {
  let left = keep
  const result: Part[] = []
  for (const part of parts) {
    if (part.type !== 'text') {
      result.push(part)
      continue
    }
    const text = part.text.slice(0, Math.max(0, left))
    left -= part.text.length
    if (!text) continue
    // Citations past the cut point to text that is gone.
    const citations = part.citations?.filter((c) => c.end <= text.length)
    result.push(citations?.length ? { type: 'text', text, citations } : { type: 'text', text })
  }
  return result
}
