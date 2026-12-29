import {
  ActionError,
  createId,
  DEFAULT_MAX_INLINE_ACTIONS,
  definePlugin,
  inlineActions as createInlineActionsExtractor,
  textOf,
  type Events,
  type InlineAction,
  type InlineActionRejectedReason,
  type InlineActionsOptions,
  type PluginContext,
  type Services,
  type Stimulus,
} from '@handsforbots/core'

export type InlineActionSync = 'speech' | 'arrival'

export type InlineActionRejectReason =
  | InlineActionRejectedReason
  | 'destructive'
  | 'forbidden'
  | 'invalid_args'
  | 'not_found'
  | 'declined'

export type InlineActionsPluginOptions = {
  /**
   * Optional client-side allowlist of action names permitted over the inline
   * channel. When omitted, any action registered in `ActionRegistry` that is
   * exposed to `'assistant'` and does not require confirmation may run.
   */
  allow?: Iterable<string> | ((name: string) => boolean)
  /** Max inline actions accepted per assistant message. Default 20. */
  maxPerMessage?: number
  /**
   * When inline actions fire:
   * - `'speech'` (default): synced to the UTF-16 offset in speech (`voice.word`)
   *   or silent reading cadence (`captions`), falling back to `'arrival'` when
   *   neither is active for the reply.
   * - `'arrival'`: fire as soon as the action arrives in the stream.
   * May also be a function per action to override selectively.
   */
  sync?: InlineActionSync | ((action: InlineAction) => InlineActionSync)
  /**
   * Client-side extraction for legacy text-only backends that do not strip
   * inline markers on the server. Runs `inlineActions()` in `stimulus.before`
   * so markers never reach history, Markdown, captions or TTS.
   */
  extract?: boolean | InlineActionsOptions
}

export type InlineActionsControl = {
  /** Pending scheduled inline actions, optionally filtered by `messageId`. */
  pending(messageId?: string): readonly InlineAction[]
  /** Cancels pending scheduled inline actions, optionally for one `messageId`. */
  cancel(messageId?: string): void
}

declare module '@handsforbots/core' {
  interface Services {
    inlineActions: InlineActionsControl
  }
  interface Events {
    /** An inline action finished running (fire-and-forget; ADR 0031). */
    'inline-action.invoked': {
      messageId: string
      name: string
      args: unknown
      at: number
      callId: string
      result?: unknown
      error?: string
    }
    /** An inline action marker or payload was rejected (ADR 0031). */
    'inline-action.rejected': {
      messageId: string
      name?: string
      at: number
      reason: InlineActionRejectReason
      raw?: string
    }
    /** A pending inline action was cancelled before its speech offset was reached (ADR 0031). */
    'inline-action.cancelled': {
      messageId: string
      name: string
      at: number
      reason: 'interrupted' | 'disposed' | 'reset'
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Structural shapes for optional integration with voice and captions         */
/* -------------------------------------------------------------------------- */

type VoiceLike = { willSpeakReplies?(): boolean }
type VoiceTrackEventLike = { messageId: string; speak: boolean }
type VoiceSpeechEventLike = { phase: string; messageId?: string; reason?: string }
type VoiceWordEventLike = {
  messageId?: string
  from?: number
  to?: number
} & (
  | { phase: 'chunk'; words: ReadonlyArray<{ from: number; to: number }> }
  | { phase: 'word'; index: number; word: { from: number; to: number } }
  | { phase: 'gap'; index: number }
  | { phase: 'end'; reason: 'done' | 'interrupted' | 'error' }
)

type CaptionStateLike = {
  status: 'idle' | 'speaking' | 'gap'
  messageId?: string
  words: ReadonlyArray<{ from: number; to: number; state: string }>
  active: number
  ended?: 'done' | 'interrupted' | 'error'
  replyEnded?: boolean
  driver?: 'voice' | 'text'
}

type CaptionStoreLike = {
  getState(): CaptionStateLike
  subscribe(listener: () => void): () => void
}

type CaptionsServiceLike = CaptionStoreLike & {
  readonly follow?: 'auto' | 'voice' | 'text'
  forMessage(messageId: string): CaptionStoreLike
}

type ScheduledEntry = {
  action: InlineAction
  order: number
}

type MessageSchedule = {
  queue: ScheduledEntry[]
  count: number
  /** Highest UTF-16 `word.to` that has already become active (0 before any word). */
  reachedTo: number
  /** True once at least one word has become active (triggers `at === 0`). */
  started: boolean
  /** True once the speech/cadence for the whole reply completed normally. */
  speechDone: boolean
  /** True once `message.end` was seen. */
  messageEnded: boolean
  /** Last voice chunk `to` that completed with `done`. */
  lastVoiceDoneTo: number
  driver: 'voice' | 'captions' | 'arrival'
  unsubCaptions?: () => void
  controller: AbortController
}

function makeAllowFn(allow: InlineActionsPluginOptions['allow']): (name: string) => boolean {
  if (!allow) return () => true
  if (typeof allow === 'function') return allow
  const set = new Set(allow)
  return (name) => set.has(name)
}

function apply(ctx: PluginContext, options: InlineActionsPluginOptions = {}) {
  const app = ctx.app
  const allowed = makeAllowFn(options.allow)
  const maxPerMessage = options.maxPerMessage ?? DEFAULT_MAX_INLINE_ACTIONS
  const syncOption = options.sync ?? 'speech'

  const schedules = new Map<string, MessageSchedule>()
  const voiceTracks = new Map<string, boolean>()
  const extractors = new Map<string, ReturnType<typeof createInlineActionsExtractor>>()
  let seq = 0

  const voice = () => app.get('voice' as keyof Services) as unknown as VoiceLike | undefined
  const captions = () => app.get('captions' as keyof Services) as unknown as CaptionsServiceLike | undefined

  const report = (error: unknown) => ctx.emit('error', { error, source: 'inline-actions' })

  const syncFor = (action: InlineAction): InlineActionSync => {
    if (typeof syncOption === 'function') {
      try {
        return syncOption(action) === 'arrival' ? 'arrival' : 'speech'
      } catch (error) {
        report(error)
        return 'speech'
      }
    }
    return syncOption
  }

  const pickDriver = (messageId: string): 'voice' | 'captions' | 'arrival' => {
    const cap = captions()
    if (cap?.follow === 'text') return 'captions'
    const track = voiceTracks.get(messageId)
    if (track === true) return 'voice'
    if (track === undefined && voice()?.willSpeakReplies?.()) return 'voice'
    if (cap && cap.follow !== 'voice') return 'captions'
    return 'arrival'
  }

  const getSchedule = (messageId: string): MessageSchedule => {
    let schedule = schedules.get(messageId)
    if (!schedule) {
      schedule = {
        queue: [],
        count: 0,
        reachedTo: 0,
        started: false,
        speechDone: false,
        messageEnded: false,
        lastVoiceDoneTo: -1,
        driver: pickDriver(messageId),
        controller: new AbortController(),
      }
      schedules.set(messageId, schedule)
      if (schedule.driver === 'captions') attachCaptions(messageId, schedule)
    }
    return schedule
  }

  const detachCaptions = (schedule: MessageSchedule) => {
    schedule.unsubCaptions?.()
    schedule.unsubCaptions = undefined
  }

  const reject = (
    messageId: string,
    at: number,
    reason: InlineActionRejectReason,
    name?: string,
    raw?: string,
  ) => {
    ctx.emit('inline-action.rejected', {
      messageId,
      ...(name !== undefined ? { name } : {}),
      at,
      reason,
      ...(raw !== undefined ? { raw } : {}),
    })
    report(new Error(`Inline action${name ? ` "${name}"` : ''} rejected (${reason}).`))
  }

  const invoke = (messageId: string, action: InlineAction, signal: AbortSignal) => {
    if (!allowed(action.name)) {
      reject(messageId, action.at, 'unknown', action.name)
      return
    }
    const def = app.actions.get(action.name)
    if (!def) {
      reject(messageId, action.at, 'not_found', action.name)
      return
    }
    if (
      (def.exposeTo && !def.exposeTo.includes('assistant')) ||
      (def.assistantChannels && !def.assistantChannels.includes('inline'))
    ) {
      reject(messageId, action.at, 'forbidden', action.name)
      return
    }
    // Destructive or always-confirmed actions must use explicit `action.call`, never fire-and-forget inline markers.
    const confirmPolicy = def.confirm ?? 'destructive'
    if (confirmPolicy === 'always' || (confirmPolicy === 'destructive' && def.destructive === true)) {
      reject(messageId, action.at, 'destructive', action.name)
      return
    }

    const callId = createId('inl')
    void app.actions
      .invoke(action.name, action.args, { origin: 'assistant', channel: 'inline', callId, signal })
      .then(
        (result) => {
          ctx.emit('inline-action.invoked', {
            messageId,
            name: action.name,
            args: action.args,
            at: action.at,
            callId,
            result,
          })
        },
        (error) => {
          if (error instanceof ActionError) {
            if (
              error.code === 'not_found' ||
              error.code === 'forbidden' ||
              error.code === 'invalid_args' ||
              error.code === 'declined'
            ) {
              reject(messageId, action.at, error.code, action.name)
            } else {
              report(error)
            }
            ctx.emit('inline-action.invoked', {
              messageId,
              name: action.name,
              args: action.args,
              at: action.at,
              callId,
              error: error.message,
            })
            return
          }
          const message = (error as Error)?.message ?? String(error)
          report(error)
          ctx.emit('inline-action.invoked', {
            messageId,
            name: action.name,
            args: action.args,
            at: action.at,
            callId,
            error: message,
          })
        },
      )
  }

  const fireMatching = (messageId: string, schedule: MessageSchedule, predicate: (action: InlineAction) => boolean) => {
    if (!schedule.queue.length) return
    const remaining: ScheduledEntry[] = []
    const toRun: ScheduledEntry[] = []
    for (const entry of schedule.queue) {
      if (predicate(entry.action)) toRun.push(entry)
      else remaining.push(entry)
    }
    schedule.queue = remaining
    for (const entry of toRun) invoke(messageId, entry.action, schedule.controller.signal)
  }

  const flushAll = (messageId: string, schedule: MessageSchedule) => {
    fireMatching(messageId, schedule, () => true)
  }

  const cancelSchedule = (messageId: string, reason: 'interrupted' | 'disposed' | 'reset') => {
    const schedule = schedules.get(messageId)
    if (!schedule) return
    schedule.controller.abort()
    detachCaptions(schedule)
    const pending = schedule.queue
    schedule.queue = []
    for (const entry of pending) {
      ctx.emit('inline-action.cancelled', {
        messageId,
        name: entry.action.name,
        at: entry.action.at,
        reason,
      })
    }
    schedules.delete(messageId)
  }

  const cancelAll = (reason: 'interrupted' | 'disposed' | 'reset') => {
    for (const messageId of [...schedules.keys()]) cancelSchedule(messageId, reason)
    voiceTracks.clear()
    extractors.clear()
  }

  const trimmedLengthOf = (messageId: string): number => {
    const msg = app.conversation.find(messageId)
    return msg ? textOf(msg).trimEnd().length : 0
  }

  const maybeFinishVoice = (messageId: string, schedule: MessageSchedule) => {
    if (!schedule.messageEnded || schedule.lastVoiceDoneTo < 0) return
    const trimmed = trimmedLengthOf(messageId)
    if (schedule.lastVoiceDoneTo >= trimmed) {
      schedule.speechDone = true
      flushAll(messageId, schedule)
    }
  }

  const handleCaptionState = (messageId: string, schedule: MessageSchedule, state: CaptionStateLike) => {
    if (state.ended === 'interrupted') {
      cancelSchedule(messageId, 'interrupted')
      return
    }
    if (state.active >= 0) {
      const word = state.words[state.active]
      if (word) {
        schedule.started = true
        schedule.reachedTo = Math.max(schedule.reachedTo, word.to)
        fireMatching(messageId, schedule, (a) => a.at === 0 || a.at < schedule.reachedTo)
      }
    }
    if (state.replyEnded && state.ended === 'done') {
      schedule.speechDone = true
      flushAll(messageId, schedule)
      detachCaptions(schedule)
    }
  }

  const attachCaptions = (messageId: string, schedule: MessageSchedule) => {
    if (schedule.unsubCaptions) return
    const cap = captions()
    if (!cap) {
      schedule.driver = 'arrival'
      flushAll(messageId, schedule)
      return
    }
    const store = cap.forMessage(messageId)
    schedule.unsubCaptions = store.subscribe(() => {
      handleCaptionState(messageId, schedule, store.getState())
    })
    handleCaptionState(messageId, schedule, store.getState())
  }

  const enqueueAction = (messageId: string, action: InlineAction) => {
    const schedule = getSchedule(messageId)
    if (schedule.count >= maxPerMessage) {
      reject(messageId, action.at, 'limit', action.name)
      return
    }
    schedule.count++

    if (syncFor(action) === 'arrival' || schedule.driver === 'arrival') {
      invoke(messageId, action, schedule.controller.signal)
      return
    }

    // Already past this offset or reply speech already finished.
    if (
      schedule.speechDone ||
      (action.at === 0 && schedule.started) ||
      (action.at > 0 && action.at < schedule.reachedTo)
    ) {
      invoke(messageId, action, schedule.controller.signal)
      return
    }

    schedule.queue.push({ action, order: seq++ })
    schedule.queue.sort((a, b) => a.action.at - b.action.at || a.order - b.order)
  }

  /* ---------------------------------------------------------------------- */
  /* Client-side extraction for legacy text-only backends                   */
  /* ---------------------------------------------------------------------- */

  if (options.extract) {
    const baseOpts: InlineActionsOptions = options.extract === true ? {} : options.extract
    const extractorOpts: InlineActionsOptions = {
      ...baseOpts,
      known: baseOpts.known ?? options.allow,
      maxPerMessage: baseOpts.maxPerMessage ?? maxPerMessage,
    }

    ctx.intercept(
      'stimulus.before',
      (stimulus): Stimulus | Stimulus[] | null | undefined => {
        if (stimulus.type === 'message.start') {
          extractors.set(stimulus.messageId, createInlineActionsExtractor(extractorOpts))
          return undefined
        }
        if (stimulus.type === 'message.delta') {
          let stream = extractors.get(stimulus.messageId)
          if (!stream) {
            stream = createInlineActionsExtractor(extractorOpts)
            extractors.set(stimulus.messageId, stream)
          }
          const chunk = stream.push(stimulus.delta)
          for (const r of chunk.rejected) {
            reject(stimulus.messageId, r.at, r.reason, r.name, r.raw)
          }
          const out: Stimulus[] = []
          if (chunk.text) out.push({ ...stimulus, delta: chunk.text })
          if (chunk.actions.length) {
            out.push({ type: 'message.inline_actions', messageId: stimulus.messageId, actions: chunk.actions })
          }
          return out.length ? out : null
        }
        if (stimulus.type === 'message.end') {
          const stream = extractors.get(stimulus.messageId)
          if (!stream) return undefined
          extractors.delete(stimulus.messageId)
          const chunk = stream.end()
          for (const r of chunk.rejected) {
            reject(stimulus.messageId, r.at, r.reason, r.name, r.raw)
          }
          const out: Stimulus[] = []
          if (chunk.text) out.push({ type: 'message.delta', messageId: stimulus.messageId, delta: chunk.text })
          if (chunk.actions.length) {
            out.push({ type: 'message.inline_actions', messageId: stimulus.messageId, actions: chunk.actions })
          }
          out.push(stimulus)
          return out
        }
        return undefined
      },
      -100,
    )
  }

  /* ---------------------------------------------------------------------- */
  /* Kernel, voice and captions wiring                                      */
  /* ---------------------------------------------------------------------- */

  ctx.on('stimulus', ({ stimulus }) => {
    if (stimulus.type === 'message.inline_actions') {
      const msg = app.conversation.find(stimulus.messageId)
      if (msg?.role === 'assistant' && msg.interrupted) return
      for (const action of stimulus.actions) enqueueAction(stimulus.messageId, action)
      return
    }
    if (stimulus.type === 'message.end') {
      const schedule = schedules.get(stimulus.messageId)
      if (!schedule) return
      schedule.messageEnded = true
      if (trimmedLengthOf(stimulus.messageId) === 0) {
        schedule.speechDone = true
        flushAll(stimulus.messageId, schedule)
        detachCaptions(schedule)
        return
      }
      if (schedule.driver === 'voice') maybeFinishVoice(stimulus.messageId, schedule)
    }
  })

  ctx.on('voice.track' as keyof Events, ((event: VoiceTrackEventLike) => {
    voiceTracks.set(event.messageId, event.speak)
    const schedule = schedules.get(event.messageId)
    if (!schedule) return
    if (event.speak) {
      if (captions()?.follow === 'text') return
      detachCaptions(schedule)
      schedule.driver = 'voice'
    } else if (schedule.driver === 'voice') {
      const cap = captions()
      if (cap && cap.follow !== 'voice') {
        schedule.driver = 'captions'
        attachCaptions(event.messageId, schedule)
      } else {
        schedule.driver = 'arrival'
        flushAll(event.messageId, schedule)
      }
    }
  }) as never)

  ctx.on('voice.word' as keyof Events, ((event: VoiceWordEventLike) => {
    if (!event.messageId) return
    const schedule = schedules.get(event.messageId)
    if (!schedule || schedule.driver !== 'voice') return

    if (event.phase === 'word') {
      schedule.started = true
      schedule.reachedTo = Math.max(schedule.reachedTo, event.word.to)
      fireMatching(event.messageId, schedule, (a) => a.at === 0 || a.at < schedule.reachedTo)
      return
    }
    if (event.phase === 'end') {
      if (event.reason === 'interrupted') {
        cancelSchedule(event.messageId, 'interrupted')
        return
      }
      if (event.reason === 'done') {
        schedule.lastVoiceDoneTo = Math.max(schedule.lastVoiceDoneTo, event.to ?? 0)
        maybeFinishVoice(event.messageId, schedule)
      }
    }
  }) as never)

  ctx.on('voice.speech' as keyof Events, ((event: VoiceSpeechEventLike) => {
    if (event.phase !== 'skip' || !event.messageId) return
    const schedule = schedules.get(event.messageId)
    if (!schedule || schedule.driver !== 'voice') return
    if (event.reason === 'cancelled') {
      cancelSchedule(event.messageId, 'interrupted')
    } else if (event.reason === 'no-provider') {
      const cap = captions()
      if (cap && cap.follow !== 'voice') {
        schedule.driver = 'captions'
        attachCaptions(event.messageId, schedule)
      } else {
        schedule.driver = 'arrival'
        flushAll(event.messageId, schedule)
      }
    }
  }) as never)

  ctx.on('turn.interrupted', ({ messageId }) => {
    if (messageId) {
      extractors.delete(messageId)
      cancelSchedule(messageId, 'interrupted')
    } else {
      cancelAll('interrupted')
    }
  })

  ctx.on('turn.status', (status) => {
    if (status.phase === 'aborted') {
      for (const messageId of [...schedules.keys()]) {
        const msg = app.conversation.find(messageId)
        if (msg?.turnId === status.turnId) cancelSchedule(messageId, 'interrupted')
      }
    }
  })

  ctx.on('messages.changed', (messages) => {
    // On reset(), conversation messages become empty: cancel any pending scheduled actions.
    if (messages.length === 0 && schedules.size > 0) {
      cancelAll('reset')
    }
  })

  ctx.on('service.removed', ({ key }) => {
    if (key === ('voice' as keyof Services)) {
      for (const [messageId, schedule] of schedules) {
        if (schedule.driver !== 'voice') continue
        const cap = captions()
        if (cap && cap.follow !== 'voice') {
          schedule.driver = 'captions'
          attachCaptions(messageId, schedule)
        } else {
          schedule.driver = 'arrival'
          flushAll(messageId, schedule)
        }
      }
    } else if (key === ('captions' as keyof Services)) {
      for (const [messageId, schedule] of schedules) {
        if (schedule.driver !== 'captions') continue
        detachCaptions(schedule)
        schedule.driver = 'arrival'
        flushAll(messageId, schedule)
      }
    }
  })

  const service: InlineActionsControl = {
    pending(messageId) {
      if (messageId !== undefined) {
        return (schedules.get(messageId)?.queue ?? []).map((e) => e.action)
      }
      const all: InlineAction[] = []
      for (const schedule of schedules.values()) {
        for (const entry of schedule.queue) all.push(entry.action)
      }
      return all
    },
    cancel(messageId) {
      if (messageId !== undefined) cancelSchedule(messageId, 'interrupted')
      else cancelAll('interrupted')
    },
  }

  ctx.provide('inlineActions', service)
  ctx.onDispose(() => {
    cancelAll('disposed')
  })
}

/**
 * Executes fire-and-forget inline actions embedded in assistant speech
 * (ADR 0031), validated through `ActionRegistry` and synced word-by-word with
 * `@handsforbots/voice` and `@handsforbots/captions`.
 */
export const inlineActionsPlugin = definePlugin<InlineActionsPluginOptions | undefined>({
  name: 'inline-actions',
  provides: ['inlineActions'],
  apply,
})
