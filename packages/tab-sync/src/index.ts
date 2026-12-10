import { createId, definePlugin, parseSessionSnapshot, type Message, type PluginContext, type Route, type SessionSnapshot } from '@handsforbots/core'

const MAX_SEEN_CALL_IDS = 1000
const MAX_ACTIVITY_TEXT = 256
const ROUTES = new Set<Route>(['direct', 'transport', 'capture', 'push', 'agent'])

/**
 * - `sync`: tabs share one conversation (default).
 * - `notify`: each tab keeps its own conversation but learns what the others did
 *   (actions, finished assistant turns, resets) through the `tabs.activity` event and,
 *   optionally, a context signal the assistant sees.
 * - `off`: tabs are isolated; nothing is broadcast.
 */
export type TabSyncMode = 'sync' | 'notify' | 'off'

export type TabActivity =
  | { kind: 'action'; name: string; origin: string; ok: boolean; error?: string }
  | { kind: 'turn'; phase: 'done' | 'error' | 'aborted' | 'unmatched'; route?: Route }
  | { kind: 'reset' }

export type TabSyncOptions = {
  /** Channel name; tabs with the same name talk to each other. Default 'default'. */
  channel?: string
  /** Default 'sync'. */
  mode?: TabSyncMode
  /** Minimum interval between broadcasts while text streams, in ms. Default 120. */
  throttleMs?: number
  /** `notify` mode: keep the last `limit` activities of other tabs as a context signal. Default `{ limit: 10 }`; false = event only. */
  context?: false | { limit?: number }
  /** For tests or non-browser runtimes. */
  createChannel?: (name: string) => ChannelLike
}

export type ChannelLike = {
  postMessage(data: unknown): void
  addEventListener(type: 'message', listener: (event: { data: any }) => void): void
  removeEventListener(type: 'message', listener: (event: { data: any }) => void): void
  close(): void
}

declare module '@handsforbots/core' {
  interface Events {
    /** `tab-sync` in `notify` mode: something happened in another tab. */
    'tabs.activity': TabActivity & { tab: string; at: number }
  }
}

type Envelope =
  | { type: 'h4b:snapshot'; from: string; snapshot: SessionSnapshot; clearedPlugins?: string[] }
  | { type: 'h4b:activity'; from: string; activity: TabActivity; at: number }

/**
 * Connects tabs/windows of the same origin. In `sync` mode each tab runs its
 * own turns; histories of the same thread are merged by message id (ordered
 * by time), so nothing typed in one tab is lost in another. Snapshots that
 * arrive while a turn is running are merged when it ends. A different thread
 * (e.g. a reset in another tab) replaces the local one.
 */
export const tabSync = definePlugin<TabSyncOptions | undefined>({
  name: 'tab-sync',
  apply(ctx, options = {}) {
    const mode = options.mode ?? 'sync'
    if (mode === 'off') return
    const create =
      options.createChannel ??
      (typeof BroadcastChannel !== 'undefined' ? (name: string) => new BroadcastChannel(name) as ChannelLike : undefined)
    if (!create) return
    const channel = create(`h4b:${options.channel ?? 'default'}`)
    const tabId = createId('tab')
    const post = (envelope: Envelope) => {
      try {
        channel.postMessage(envelope)
      } catch (error) {
        ctx.emit('error', { error, source: 'tab-sync' }) // e.g. Blobs that can't be cloned
      }
    }
    ctx.onDispose(() => channel.close())
    if (mode === 'notify') notify(ctx, options, channel, tabId, post)
    else sync(ctx, options, channel, tabId, post)
  },
})

type Post = (envelope: Envelope) => void

function sync(ctx: PluginContext, options: TabSyncOptions, channel: ChannelLike, tabId: string, post: Post) {
  const throttle = options.throttleMs ?? 120
  let applying = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastSent = 0
  const clearedPlugins = new Set<string>()

  const send = () => {
    timer = undefined
    lastSent = Date.now()
    const cleared = clearedPlugins.size ? [...clearedPlugins] : undefined
    clearedPlugins.clear()
    post({
      type: 'h4b:snapshot',
      from: tabId,
      snapshot: ctx.app.conversation.snapshot(),
      ...(cleared ? { clearedPlugins: cleared } : {}),
    })
  }

  const scheduleSend = () => {
    if (applying || timer) return
    const wait = Math.max(0, throttle - (Date.now() - lastSent))
    timer = setTimeout(send, wait)
  }

  ctx.on('messages.changed', scheduleSend)
  ctx.on('plugin.state', ({ key, reason }) => {
    if (applying) return
    if (reason === 'set') {
      clearedPlugins.delete(key)
      scheduleSend()
    } else if (reason === 'clear') {
      clearedPlugins.add(key)
      scheduleSend()
    }
  })

  let deferred: { snapshot: SessionSnapshot; clearedPlugins?: string[] } | undefined

  const apply = (incoming: SessionSnapshot, cleared?: string[]) => {
    const local = ctx.app.conversation.snapshot()
    const sameThread = incoming.threadId === local.threadId
    const plugins = sameThread ? mergePlugins(local.plugins, incoming.plugins, cleared) : incoming.plugins
    const next: SessionSnapshot = sameThread
      ? {
          ...incoming,
          messages: merge(local.messages, incoming.messages),
          ...(local.seenCallIds || incoming.seenCallIds
            ? { seenCallIds: mergeSeenCallIds(local.seenCallIds, incoming.seenCallIds) }
            : {}),
          ...(plugins ? { plugins } : {}),
        }
      : incoming
    if (sameThread && !plugins) delete next.plugins
    applying = true
    try {
      ctx.app.conversation.restore(next)
    } finally {
      applying = false
    }
    // Tell the others if they are missing something we had.
    const incomingPluginCount = incoming.plugins ? Object.keys(incoming.plugins).length : 0
    const nextPluginCount = next.plugins ? Object.keys(next.plugins).length : 0
    if (next.messages.length > incoming.messages.length || nextPluginCount > incomingPluginCount) send()
  }

  const onMessage = ({ data }: { data: any }) => {
    if (!data || typeof data !== 'object' || data.type !== 'h4b:snapshot') return
    if (typeof data.from !== 'string' || data.from === tabId) return
    const parsed = parseSessionSnapshot(data.snapshot, {
      onRejectedPluginSlots: (keys) => {
        ctx.emit('error', {
          error: new Error(`[h4b] invalid plugin state slots left out: ${keys.join(', ')}`),
          source: 'plugin.state',
        })
      },
    })
    if (!parsed) {
      ctx.emit('error', { error: new Error('Invalid tab-sync snapshot was rejected.'), source: 'tab-sync' })
      return
    }
    const cleared = Array.isArray(data.clearedPlugins)
      ? data.clearedPlugins.filter((k: unknown): k is string => typeof k === 'string')
      : undefined
    if (ctx.app.busy) deferred = { snapshot: parsed, ...(cleared?.length ? { clearedPlugins: cleared } : {}) }
    else apply(parsed, cleared)
  }

  ctx.on('turn.status', (status) => {
    if (!deferred || (status.phase !== 'done' && status.phase !== 'error' && status.phase !== 'aborted' && status.phase !== 'unmatched')) return
    const pending = deferred
    deferred = undefined
    // Let the kernel finish its bookkeeping for the turn first.
    setTimeout(() => !ctx.isDisposed && apply(pending.snapshot, pending.clearedPlugins), 0)
  })
  channel.addEventListener('message', onMessage)
  ctx.onDispose(() => {
    clearTimeout(timer)
    channel.removeEventListener('message', onMessage)
  })
}

function notify(ctx: PluginContext, options: TabSyncOptions, channel: ChannelLike, tabId: string, post: Post) {
  const limit = options.context === false ? 0 : (options.context?.limit ?? 10)
  const recent: (TabActivity & { tab: string; at: number })[] = []
  const share = (activity: TabActivity) => post({ type: 'h4b:activity', from: tabId, activity, at: Date.now() })

  ctx.on('action.invoked', ({ name, origin, error }) =>
    share({ kind: 'action', name, origin, ok: !error, ...(error ? { error } : {}) }),
  )
  ctx.on('turn.status', ({ phase, route }) => {
    if (route === 'direct' || route === 'agent') return // reported as actions
    if (phase === 'done' || phase === 'error' || phase === 'aborted' || phase === 'unmatched') share({ kind: 'turn', phase, ...(route ? { route } : {}) })
  })
  let threadId = ctx.app.conversation.threadId
  ctx.on('messages.changed', () => {
    if (ctx.app.conversation.threadId === threadId) return
    threadId = ctx.app.conversation.threadId
    share({ kind: 'reset' })
  })

  const onMessage = ({ data }: { data: any }) => {
    if (!data || typeof data !== 'object' || data.type !== 'h4b:activity') return
    if (typeof data.from !== 'string' || data.from === tabId) return
    if (typeof data.at !== 'number' || !Number.isFinite(data.at)) return
    const activity = parseTabActivity(data.activity)
    if (!activity) return
    const entry = { ...activity, tab: data.from, at: data.at }
    ctx.emit('tabs.activity', entry)
    if (limit <= 0) return
    recent.push(entry)
    recent.splice(0, recent.length - limit)
    ctx.signal({
      kind: 'context',
      key: 'tab-sync.activity',
      modality: 'gui-event',
      source: 'tab-sync',
      parts: [{ type: 'data', name: 'other_tabs_activity', value: [...recent] }],
    })
  }
  channel.addEventListener('message', onMessage)
  ctx.onDispose(() => {
    channel.removeEventListener('message', onMessage)
    if (recent.length) ctx.app.removeContext('tab-sync.activity')
  })
}

function mergePlugins(
  local?: Record<string, unknown>,
  incoming?: Record<string, unknown>,
  cleared?: string[],
): Record<string, unknown> | undefined {
  if (!local && !incoming) return undefined
  const merged: Record<string, unknown> = { ...(local ?? {}), ...(incoming ?? {}) }
  for (const key of cleared ?? []) {
    if (!incoming || !Object.hasOwn(incoming, key)) delete merged[key]
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function mergeSeenCallIds(local?: string[], incoming?: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of [...(local ?? []), ...(incoming ?? [])]) {
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out.slice(-MAX_SEEN_CALL_IDS)
}

function shortText(value: unknown, max = MAX_ACTIVITY_TEXT): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined
}

function onlyKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every((k) => keys.includes(k))
}

function parseTabActivity(raw: unknown): TabActivity | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  if (value.kind === 'reset') return onlyKeys(value, ['kind']) ? { kind: 'reset' } : undefined
  if (value.kind === 'action') {
    const name = shortText(value.name)
    const origin = shortText(value.origin)
    if (!name || !origin || typeof value.ok !== 'boolean') return undefined
    if (!onlyKeys(value, value.error === undefined ? ['kind', 'name', 'origin', 'ok'] : ['kind', 'name', 'origin', 'ok', 'error'])) return undefined
    const error = shortText(value.error)
    return { kind: 'action', name, origin, ok: value.ok, ...(error ? { error } : {}) }
  }
  if (value.kind === 'turn') {
    if (value.phase !== 'done' && value.phase !== 'error' && value.phase !== 'aborted' && value.phase !== 'unmatched') return undefined
    const route = typeof value.route === 'string' && ROUTES.has(value.route as Route) ? (value.route as Route) : undefined
    if (!onlyKeys(value, route === undefined ? ['kind', 'phase'] : ['kind', 'phase', 'route'])) return undefined
    return { kind: 'turn', phase: value.phase, ...(route ? { route } : {}) }
  }
  return undefined
}

/** Union by id (incoming wins for the same id), ordered by creation time. */
export function merge(local: Message[], incoming: Message[]): Message[] {
  const byId = new Map<string, Message>()
  for (const message of local) byId.set(message.id, message)
  for (const message of incoming) byId.set(message.id, message)
  const order = new Map<string, number>()
  ;[...local, ...incoming].forEach((m, i) => order.has(m.id) || order.set(m.id, i))
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || order.get(a.id)! - order.get(b.id)!)
}
