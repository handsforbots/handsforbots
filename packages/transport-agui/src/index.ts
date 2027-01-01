import type {
  BaseEvent,
  ContentPart,
  Context as AguiContext,
  Message as AguiMessage,
  RunAgentInput,
} from '@ag-ui/core'
import {
  createId,
  definePlugin,
  textOf,
  toInlineAction,
  toMediaPart,
  toSourcePart,
  type InlineAction,
  type Message,
  type Part,
  type Signal,
  type Stimulus,
  type Transport,
  type TurnRequest,
} from '@handsforbots/core'
import {
  assertResidualSSEWithinLimit,
  createSSEScanState,
  DEFAULT_MAX_EVENT_BYTES,
  drainSSEBlocks,
  isSSESizeLimitError,
} from './bounded.js'
import { retryAfterOf, retryHints, stimulusErrorCode, transportRouteError } from './transport-error.js'

/** Anything that turns a RunAgentInput into a stream of AG-UI events (HttpAgent, in-process agents…). */
export type AguiRunner = {
  run(input: RunAgentInput): {
    subscribe(observer: {
      next: (event: BaseEvent) => void
      error: (error: unknown) => void
      complete: () => void
    }): { unsubscribe(): void }
  }
}

export type AguiTransportOptions = {
  /** AG-UI endpoint (HTTP POST + SSE). Ignored when `agent` is given. */
  url?: string
  /** Static headers or a function (e.g. to refresh an auth token per run). */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>)
  /** Any AG-UI agent, e.g. `new HttpAgent(...)` from @ag-ui/client or an in-process agent. */
  agent?: AguiRunner | (() => AguiRunner)
  forwardedProps?: unknown
  /** Max bytes buffered for one SSE event while scanning. Default 1 MiB. */
  maxEventBytes?: number
  fetch?: typeof fetch
  /**
   * Also sends the request's idempotency key (`TurnRequest.requestId`) as an
   * HTTP header (with `url`): `true` for `Idempotency-Key`, or a header name.
   * Off by default, because a new header on a cross-origin request needs the
   * backend's CORS to allow it. The key always goes in `forwardedProps.h4b`.
   */
  idempotencyHeader?: boolean | string
  /**
   * Retries a run that failed before its first event (network error, or
   * HTTP 408, 425, 429, 500, 502, 503, 504), with the same input: same
   * `runId` and idempotency key. Once an event arrived, a failure is final.
   * `delayMs` (default 500) doubles at each attempt.
   */
  retry?: { attempts: number; delayMs?: number }
}

/** What H4B adds to `forwardedProps.h4b` (when `forwardedProps` is an object or absent). */
export type AguiForwardedH4B = { turnId: string; requestId: string; retryOf?: string }

/**
 * CUSTOM event names that map to H4B stimuli, so any AG-UI backend can drive
 * GUI effects and host-rendered components.
 */
export const CUSTOM_EVENTS = {
  uiEffect: 'h4b.ui.effect',
  uiSurface: 'h4b.ui.surface',
  /** `{ messageId?, sources: Array<Omit<SourcePart, 'type'>> }` → one `message.part` per source (ADR 0014). */
  sources: 'h4b.sources',
  /** `{ messageId?, citations: Citation[] }` → `message.citations` (ADR 0014). */
  citations: 'h4b.citations',
  /** `{ messageId?, media: MediaPart[] }` → one `message.part` per media item (ADR 0030). */
  media: 'h4b.media',
  /** `{ messageId?, actions: InlineAction[] }` → `message.inline_actions` (ADR 0031). */
  inlineActions: 'h4b.inline.actions',
} as const

/** AG-UI `activityType` emitted by `@ag-ui/a2ui-middleware` for A2UI surfaces. */
export const A2UI_ACTIVITY_TYPE = 'a2ui-surface'

export const agui = definePlugin<AguiTransportOptions>({
  name: 'transport-agui',
  provides: ['transport'],
  apply(ctx, options) {
    ctx.provide('transport', createAguiTransport(options))
  },
})

export function createAguiTransport(options: AguiTransportOptions): Transport {
  if (!options.agent && !options.url) throw new Error('[h4b] transport-agui needs `url` or `agent`')

  return {
    name: 'agui',
    capabilities: { streaming: true, tools: true, media: ['image/*', 'audio/*', 'video/*', 'application/pdf'] },
    async *run(request, signal) {
      const input = await toAguiInput(request, options.forwardedProps)
      const mapper = createEventMapper()
      const keyHeader = options.idempotencyHeader === true ? 'Idempotency-Key' : options.idempotencyHeader || undefined
      const attempts = Math.max(0, Math.floor(options.retry?.attempts ?? 0))
      for (let attempt = 0; ; attempt++) {
        let events: AsyncIterable<BaseEvent>
        if (options.agent) {
          const agent: AguiRunner & { abortRun?: () => void } =
            typeof options.agent === 'function' ? options.agent() : options.agent
          events = iterate(agent.run(input), signal, () => agent.abortRun?.())
        } else {
          const headers = typeof options.headers === 'function' ? await options.headers() : options.headers
          events = postSSE(
            options.url!,
            input,
            { ...(keyHeader ? { [keyHeader]: request.requestId } : {}), ...headers },
            signal,
            options.fetch ?? globalThis.fetch,
            options.maxEventBytes,
          )
        }
        let started = false
        try {
          for await (const event of events) {
            started = true
            yield* mapper(event)
          }
          return
        } catch (error) {
          if (started || attempt >= attempts || signal.aborted || !retryable(error)) throw error
        }
        await sleep((options.retry?.delayMs ?? 500) * 2 ** attempt, signal)
        if (signal.aborted) return
      }
    },
  }
}

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

/** A network failure (fetch rejects with a TypeError) or a status worth trying again. */
function retryable(error: unknown): boolean {
  const status = (error as { status?: unknown })?.status
  if (typeof status === 'number') return RETRY_STATUS.has(status)
  return error instanceof TypeError
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

/** POSTs a RunAgentInput and yields the AG-UI events of the SSE response. */
export async function* postSSE(
  url: string,
  input: RunAgentInput,
  headers: Record<string, string>,
  signal: AbortSignal,
  fetchFn: typeof fetch = globalThis.fetch,
  maxEventBytes = DEFAULT_MAX_EVENT_BYTES,
): AsyncGenerator<BaseEvent> {
  const response = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers },
    body: JSON.stringify(input),
    signal,
  })
  if (!response.ok || !response.body) {
    throw transportRouteError(`Agent request failed (HTTP ${response.status})`, response.status, undefined, retryAfterOf(response.headers))
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  const sse = createSSEScanState()
  let overflow = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      for (const block of drainSSEBlocks(sse, value, maxEventBytes)) {
        const event = parseSSEBlock(block)
        if (event) yield event
      }
    }
    assertResidualSSEWithinLimit(sse, maxEventBytes)
    const event = parseSSEBlock(sse.buffer)
    if (event) yield event
  } catch (error) {
    overflow = isSSESizeLimitError(error)
    throw error
  } finally {
    if (overflow) {
      try {
        await reader.cancel()
      } catch {
        /* ignore */
      }
    }
    reader.releaseLock()
  }
}

function parseSSEBlock(block: string): BaseEvent | undefined {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /, ''))
    .join('\n')
  if (!data || data === '[DONE]') return undefined
  try {
    return JSON.parse(data) as BaseEvent
  } catch {
    throw new Error(`AG-UI endpoint sent an event that is not JSON: ${data.slice(0, 80)}`)
  }
}

/* -------------------------------------------------------------------------- */
/* H4B → AG-UI                                                                */
/* -------------------------------------------------------------------------- */

export async function toAguiInput(request: TurnRequest, forwardedProps?: unknown): Promise<RunAgentInput> {
  const h4b: AguiForwardedH4B = {
    turnId: request.turnId,
    requestId: request.requestId,
    // The turn repeats a failed one (`h4b.retry()`).
    ...(request.retryOf ? { retryOf: request.retryOf } : {}),
  }
  const plain = forwardedProps === undefined || (typeof forwardedProps === 'object' && forwardedProps !== null && !Array.isArray(forwardedProps))
  return {
    threadId: request.threadId,
    runId: createId('run'),
    protocolVersion: '1.0',
    state: request.state ?? {},
    messages: await toAguiMessages(request.messages),
    tools: request.actions.map((action) => ({
      name: action.name,
      description: action.description,
      parameters: action.parameters,
    })),
    context: request.context.map(toAguiContext),
    // The idempotency key travels in the body: no CORS change needed. A non-object forwardedProps is left as it is.
    forwardedProps: plain ? { ...(forwardedProps as Record<string, unknown> | undefined), h4b } : forwardedProps,
  }
}

export async function toAguiMessages(messages: Message[]): Promise<AguiMessage[]> {
  const result: AguiMessage[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      const onlyText = message.parts.every((p) => p.type === 'text' || p.type === 'data')
      result.push({
        id: message.id,
        role: 'user',
        content: onlyText ? partsToText(message.parts) : await toContentParts(message.parts),
      })
    } else if (message.role === 'assistant') {
      const content = textOf(message)
      if (!content && !message.toolCalls?.length) continue
      result.push({
        id: message.id,
        role: 'assistant',
        ...(content ? { content } : {}),
        ...(message.toolCalls?.length
          ? {
              toolCalls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function' as const,
                function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
              })),
            }
          : {}),
      })
    } else {
      result.push({
        id: message.id,
        role: 'tool',
        toolCallId: message.toolCallId,
        content: message.error ? JSON.stringify({ error: message.error }) : JSON.stringify(message.result ?? null),
        ...(message.error ? { error: message.error } : {}),
      })
    }
  }
  return result
}

function toAguiContext(signal: Signal): AguiContext {
  return {
    description: `${signal.modality} from ${signal.key ?? signal.source}`,
    value: partsToText(signal.parts),
  }
}

/** Text and data parts as plain text; data parts become `name: json`. */
function partsToText(parts: Part[]): string {
  return parts
    .filter((part) => part.type !== 'source') // sources are for the page (ADR 0014)
    .map((part) => {
      if (part.type === 'text') return part.text
      if (part.type === 'data') return `${part.name}: ${JSON.stringify(part.value)}`
      return `[${part.type}${part.name ? ` ${part.name}` : ''}]`
    })
    .join('\n')
}

async function toContentParts(parts: Part[]): Promise<ContentPart[]> {
  const result: ContentPart[] = []
  for (const part of parts) {
    if (part.type === 'text') result.push({ type: 'text', text: part.text })
    else if (part.type === 'data') result.push({ type: 'text', text: `${part.name}: ${JSON.stringify(part.value)}` })
    else if (part.type === 'source') continue // sources are for the page; the backend has them (ADR 0014)
    else {
      const source =
        part.source.kind === 'url'
          ? { type: 'url' as const, value: part.source.url, mimeType: part.mimeType }
          : {
              type: 'data' as const,
              value: part.source.kind === 'base64' ? part.source.data : await blobToBase64(part.source.blob),
              mimeType: part.mimeType,
            }
      const type = part.type === 'file' ? 'document' : part.type
      result.push({ type, source } as ContentPart)
    }
  }
  return result
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

/* -------------------------------------------------------------------------- */
/* AG-UI → H4B                                                                */
/* -------------------------------------------------------------------------- */

type PendingCall = { name: string; args: string; parentMessageId?: string }

/** Stateful mapper for one run: AG-UI events in, H4B stimuli out. */
export function createEventMapper(): (event: BaseEvent) => Stimulus[] {
  const calls = new Map<string, PendingCall>()
  const openMessages = new Set<string>()
  let lastChunkMessage: string | undefined
  let lastChunkCall: string | undefined
  /** Message that sources and citations without `messageId` go to: the latest one seen. */
  let lastMessage: string | undefined
  const targetOf = (value: any): string => {
    const id = typeof value?.messageId === 'string' && value.messageId ? value.messageId : (lastMessage ?? createId('msg'))
    lastMessage = id
    return id
  }

  const finishCall = (id: string): Stimulus[] => {
    const call = calls.get(id)
    if (!call) return []
    calls.delete(id)
    let args: unknown = {}
    try {
      args = call.args ? JSON.parse(call.args) : {}
    } catch {
      args = { _raw: call.args }
    }
    return [{ type: 'action.call', callId: id, name: call.name, args, messageId: call.parentMessageId }]
  }

  return (raw) => {
    const event = raw as any
    switch (raw.type as string) {
      case 'TEXT_MESSAGE_START':
        openMessages.add(event.messageId)
        lastMessage = event.messageId
        return [{ type: 'message.start', messageId: event.messageId }]
      case 'TEXT_MESSAGE_CONTENT':
        lastMessage = event.messageId
        return [{ type: 'message.delta', messageId: event.messageId, delta: event.delta }]
      case 'TEXT_MESSAGE_END':
        openMessages.delete(event.messageId)
        return [{ type: 'message.end', messageId: event.messageId }]
      case 'TEXT_MESSAGE_CHUNK': {
        const messageId: string = event.messageId ?? lastChunkMessage ?? createId('msg')
        const out: Stimulus[] = []
        if (!openMessages.has(messageId)) {
          openMessages.add(messageId)
          out.push({ type: 'message.start', messageId })
        }
        lastChunkMessage = messageId
        lastMessage = messageId
        if (event.delta) out.push({ type: 'message.delta', messageId, delta: event.delta })
        return out
      }
      case 'TOOL_CALL_START':
        calls.set(event.toolCallId, { name: event.toolCallName, args: '', parentMessageId: event.parentMessageId })
        return []
      case 'TOOL_CALL_ARGS': {
        const call = calls.get(event.toolCallId)
        if (call) call.args += event.delta
        return []
      }
      case 'TOOL_CALL_END':
        return finishCall(event.toolCallId)
      case 'TOOL_CALL_CHUNK': {
        const id: string = event.toolCallId ?? lastChunkCall
        if (!id) return []
        const out: Stimulus[] = []
        if (event.toolCallId && event.toolCallId !== lastChunkCall && lastChunkCall) out.push(...finishCall(lastChunkCall))
        if (!calls.has(id)) calls.set(id, { name: event.toolCallName ?? '', args: '', parentMessageId: event.parentMessageId })
        const call = calls.get(id)!
        if (event.toolCallName) call.name = event.toolCallName
        if (event.delta) call.args += event.delta
        lastChunkCall = id
        return out
      }
      case 'TOOL_CALL_RESULT': {
        let result: unknown = event.content
        if (typeof result === 'string') {
          try {
            result = JSON.parse(result)
          } catch {
            /* keep as text */
          }
        }
        return [{ type: 'action.result', callId: event.toolCallId, result }]
      }
      case 'STATE_SNAPSHOT':
        return [{ type: 'state.snapshot', state: event.snapshot }]
      case 'STATE_DELTA':
        return [{ type: 'state.patch', patch: event.delta }]
      case 'ACTIVITY_SNAPSHOT':
        if (event.activityType === A2UI_ACTIVITY_TYPE) {
          return [{
            type: 'ui.surface',
            surfaceId: typeof event.messageId === 'string' ? event.messageId : undefined,
            kind: 'a2ui',
            op: 'snapshot',
            payload: {
              content: event.content,
              replace: typeof event.replace === 'boolean' ? event.replace : true,
            },
          }]
        }
        return [{ type: 'custom', name: `agui.${raw.type}`, value: raw }]
      case 'ACTIVITY_DELTA':
        if (event.activityType === A2UI_ACTIVITY_TYPE) {
          return [{
            type: 'ui.surface',
            surfaceId: typeof event.messageId === 'string' ? event.messageId : undefined,
            kind: 'a2ui',
            op: 'delta',
            payload: {
              patch: Array.isArray(event.patch) ? event.patch : [],
            },
          }]
        }
        return [{ type: 'custom', name: `agui.${raw.type}`, value: raw }]
      case 'CUSTOM':
        if (event.name === CUSTOM_EVENTS.uiEffect) {
          return [{ type: 'ui.effect', name: event.value?.name, value: event.value?.value }]
        }
        if (event.name === CUSTOM_EVENTS.uiSurface) {
          return [{
            type: 'ui.surface',
            surfaceId: event.value?.surfaceId,
            kind: event.value?.kind,
            op: event.value?.op,
            component: event.value?.component,
            payload: event.value?.payload,
            slot: event.value?.slot,
            messageId: event.value?.messageId,
          }]
        }
        if (event.name === CUSTOM_EVENTS.sources) {
          const messageId = targetOf(event.value)
          const sources: unknown[] = Array.isArray(event.value?.sources) ? event.value.sources : []
          return sources.flatMap((source): Stimulus[] => {
            const part = toSourcePart(source)
            return part ? [{ type: 'message.part', messageId, part }] : []
          })
        }
        if (event.name === CUSTOM_EVENTS.citations) {
          const citations = Array.isArray(event.value?.citations) ? event.value.citations : []
          return [{ type: 'message.citations', messageId: targetOf(event.value), citations }]
        }
        if (event.name === CUSTOM_EVENTS.media) {
          const messageId = targetOf(event.value)
          const items: unknown[] = Array.isArray(event.value?.media) ? event.value.media : []
          return items.flatMap((item): Stimulus[] => {
            const part = toMediaPart(item)
            return part ? [{ type: 'message.part', messageId, part }] : []
          })
        }
        if (event.name === CUSTOM_EVENTS.inlineActions) {
          const messageId = targetOf(event.value)
          const raw: unknown[] = Array.isArray(event.value?.actions) ? event.value.actions : []
          const actions = raw.map((item) => toInlineAction(item)).filter((a): a is InlineAction => a !== undefined)
          return actions.length ? [{ type: 'message.inline_actions', messageId, actions }] : []
        }
        return [{ type: 'custom', name: event.name, value: event.value }]
      case 'RUN_ERROR': {
        const code = stimulusErrorCode(event.code)
        const hints = retryHints((event as { retryable?: unknown }).retryable, (event as { retryAfterMs?: unknown }).retryAfterMs)
        return [{ type: 'error', message: 'Agent run failed', ...(code ? { code } : {}), ...hints }]
      }
      case 'RUN_FINISHED': {
        // Flush chunked calls/messages that never got an explicit end.
        const out: Stimulus[] = []
        for (const id of [...calls.keys()]) out.push(...finishCall(id))
        for (const id of openMessages) out.push({ type: 'message.end', messageId: id })
        openMessages.clear()
        return out
      }
      case 'RUN_STARTED':
        return []
      default:
        return [{ type: 'custom', name: `agui.${raw.type}`, value: raw }]
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Observable → AsyncIterable                                                 */
/* -------------------------------------------------------------------------- */

async function* iterate(
  observable: ReturnType<AguiRunner['run']>,
  signal: AbortSignal,
  onAbort: () => void,
): AsyncGenerator<BaseEvent> {
  const buffer: BaseEvent[] = []
  let done = false
  let failure: unknown
  let wake: (() => void) | undefined
  const notify = () => {
    wake?.()
    wake = undefined
  }

  const subscription = observable.subscribe({
    next: (event) => {
      buffer.push(event)
      notify()
    },
    error: (error) => {
      failure = error
      done = true
      notify()
    },
    complete: () => {
      done = true
      notify()
    },
  })
  const abort = () => {
    onAbort()
    subscription.unsubscribe()
    done = true
    notify()
  }
  signal.addEventListener('abort', abort, { once: true })

  try {
    while (true) {
      if (buffer.length > 0) {
        yield buffer.shift()!
        continue
      }
      if (done) break
      await new Promise<void>((resolve) => (wake = resolve))
    }
    if (failure && !signal.aborted) throw failure
  } finally {
    signal.removeEventListener('abort', abort)
    subscription.unsubscribe()
  }
}
