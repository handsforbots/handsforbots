import { cleanAttributes, EMPTY_ATTRIBUTES, type ConversationAttributes } from './attributes.js'
import { createId } from './id.js'
import { isMediaPart } from './media.js'
import { applyPatch } from './patch.js'
import {
  cleanPluginStates,
  EMPTY_PLUGIN_STATES,
  isPlainObject,
  type PluginSlotReason,
  type PluginStates,
} from './plugin-state.js'
import type { AssistantMessage, JsonPatchOperation, Message, SessionSnapshot } from './types.js'

const MAX_SEEN_CALL_IDS = 1000

/**
 * Conversation store. Every change replaces the affected objects, so
 * snapshots can be compared by reference (React's useSyncExternalStore).
 */
export class Conversation {
  threadId: string
  private _messages: Message[] = []
  private _state: unknown = undefined
  /** Opaque slot for the `memory` plugin; saved and restored with the conversation. */
  memory: unknown = undefined
  /** Opaque slot for the `conversation-state` plugin (ADR 0019); saved and restored with the conversation. */
  conversationState: unknown = undefined
  private _attributes: ConversationAttributes = EMPTY_ATTRIBUTES
  private _seenCallIds: string[] = []
  private _plugins: PluginStates = EMPTY_PLUGIN_STATES
  private _keptOnReset = new Set<string>()

  constructor(
    threadId: string | undefined,
    private onMessages: (messages: Message[]) => void,
    private onState: (state: unknown) => void,
    private onAttributes: (attributes: ConversationAttributes, reason: 'set' | 'restored' | 'reset') => void = () => {},
    private onPluginState: (key: string, value: unknown, reason: PluginSlotReason) => void = () => {},
  ) {
    this.threadId = threadId ?? createId('thread')
  }

  get messages(): Message[] {
    return this._messages
  }

  get state(): unknown {
    return this._state
  }

  /** Codes attached to this conversation (ADR 0017). Replaced, never mutated. */
  get attributes(): ConversationAttributes {
    return this._attributes
  }

  /** Replaces the attributes. Use `h4b.setConversationAttributes()`, which validates and saves. */
  setAttributes(attributes: ConversationAttributes) {
    this._attributes = attributes
    this.onAttributes(attributes, 'set')
  }

  /** Persisted plugin slots (ADR 0024). Replaced, never mutated. */
  get pluginStates(): PluginStates {
    return this._plugins
  }

  getPluginState<T = unknown>(key: string): T | undefined {
    return Object.hasOwn(this._plugins, key) ? (this._plugins[key] as T) : undefined
  }

  /** Low-level setter. Prefer `ctx.slot(key)` or `h4b.slot(key)`, which validate and persist. */
  setPluginState(key: string, value: unknown): boolean {
    if (value === undefined) return this.clearPluginState(key)
    if (Object.hasOwn(this._plugins, key) && Object.is(this._plugins[key], value)) return false
    this._plugins = Object.freeze({ ...this._plugins, [key]: value })
    this.onPluginState(key, value, 'set')
    return true
  }

  /** Low-level remover. Prefer `ctx.slot(key).clear()` or `h4b.slot(key).clear()`. */
  clearPluginState(key: string): boolean {
    if (!Object.hasOwn(this._plugins, key)) return false
    const next = { ...this._plugins }
    delete next[key]
    this._plugins = Object.keys(next).length === 0 ? EMPTY_PLUGIN_STATES : Object.freeze(next)
    this.onPluginState(key, undefined, 'clear')
    return true
  }

  /** Marks a plugin slot that `reset()` carries into the new conversation (ADR 0026). */
  keepOnReset(key: string) {
    this._keptOnReset.add(key)
  }

  restore(snapshot: SessionSnapshot) {
    this.threadId = snapshot.threadId
    this._messages = snapshot.messages
    this._state = snapshot.state
    this.memory = snapshot.memory
    this.conversationState = snapshot.conversationState
    const hadAttributes = Object.keys(this._attributes).length > 0
    this._attributes = cleanAttributes(snapshot.attributes)
    this._seenCallIds = Array.isArray(snapshot.seenCallIds)
      ? snapshot.seenCallIds.filter((id): id is string => typeof id === 'string').slice(-MAX_SEEN_CALL_IDS)
      : this.collectCallIds(this._messages)
    const prevPlugins = this._plugins
    const nextPlugins = isPlainObject(snapshot.plugins) ? cleanPluginStates(snapshot.plugins).plugins : EMPTY_PLUGIN_STATES
    this._plugins = nextPlugins
    this.onMessages(this._messages)
    this.onState(this._state)
    if (hadAttributes || Object.keys(this._attributes).length > 0) this.onAttributes(this._attributes, 'restored')
    const keys = new Set([...Object.keys(prevPlugins), ...Object.keys(nextPlugins)])
    for (const key of keys) {
      const prevHas = Object.hasOwn(prevPlugins, key)
      const nextHas = Object.hasOwn(nextPlugins, key)
      if (prevHas && nextHas && Object.is(prevPlugins[key], nextPlugins[key])) continue
      this.onPluginState(key, nextHas ? nextPlugins[key] : undefined, 'restored')
    }
  }

  reset(threadId?: string) {
    this.threadId = threadId ?? createId('thread')
    this._messages = []
    this._state = undefined
    this.memory = undefined
    this.conversationState = undefined
    const hadAttributes = Object.keys(this._attributes).length > 0
    this._attributes = EMPTY_ATTRIBUTES
    this._seenCallIds = []
    const prevPlugins = this._plugins
    const kept = Object.keys(prevPlugins).filter((key) => this._keptOnReset.has(key))
    this._plugins = kept.length === 0 ? EMPTY_PLUGIN_STATES : Object.freeze(Object.fromEntries(kept.map((key) => [key, prevPlugins[key]])))
    this.onMessages(this._messages)
    this.onState(this._state)
    if (hadAttributes) this.onAttributes(this._attributes, 'reset')
    for (const key of Object.keys(prevPlugins)) {
      if (!this._keptOnReset.has(key)) this.onPluginState(key, undefined, 'reset')
    }
  }

  snapshot(): SessionSnapshot {
    return {
      threadId: this.threadId,
      messages: this._messages,
      state: this._state,
      ...(this.memory === undefined ? {} : { memory: this.memory }),
      ...(this.conversationState === undefined ? {} : { conversationState: this.conversationState }),
      ...(Object.keys(this._attributes).length === 0 ? {} : { attributes: this._attributes }),
      ...(this._seenCallIds.length === 0 ? {} : { seenCallIds: this._seenCallIds }),
      ...(Object.keys(this._plugins).length === 0 ? {} : { plugins: { ...this._plugins } }),
    }
  }

  rememberCallId(callId: string) {
    if (!callId || this._seenCallIds.includes(callId)) return
    this._seenCallIds = [...this._seenCallIds, callId].slice(-MAX_SEEN_CALL_IDS)
  }

  hasSeenCallId(callId: string): boolean {
    return this._seenCallIds.includes(callId)
  }

  private collectCallIds(messages: Message[]): string[] {
    const ids: string[] = []
    for (const message of messages) {
      if (message.role === 'assistant') {
        for (const call of message.toolCalls ?? []) ids.push(call.id)
      } else if (message.role === 'tool') {
        ids.push(message.toolCallId)
      }
    }
    return [...new Set(ids)].slice(-MAX_SEEN_CALL_IDS)
  }

  append<M extends Message>(message: M): M {
    this._messages = [...this._messages, message]
    this.onMessages(this._messages)
    return message
  }

  find(id: string): Message | undefined {
    return this._messages.find((m) => m.id === id)
  }

  update<M extends Message>(id: string, change: (message: M) => M): M | undefined {
    const index = this._messages.findIndex((m) => m.id === id)
    if (index < 0) return undefined
    const next = change(this._messages[index] as M)
    this._messages = this._messages.with(index, next)
    this.onMessages(this._messages)
    return next
  }

  /** Removes the messages that match, if any. */
  removeWhere(predicate: (message: Message) => boolean) {
    const kept = this._messages.filter((m) => !predicate(m))
    if (kept.length === this._messages.length) return
    this._messages = kept
    this.onMessages(this._messages)
  }

  /**
   * Appends to the last text part. `source` and media parts do not break the
   * text: a delta after them continues the text before them, so citation
   * positions stay within one part (ADR 0014, ADR 0030).
   */
  appendText(messageId: string, delta: string) {
    this.update<AssistantMessage>(messageId, (message) => {
      const parts = [...message.parts]
      let index = parts.length - 1
      while (index >= 0 && (parts[index]!.type === 'source' || isMediaPart(parts[index]!))) index--
      const last = parts[index]
      if (last?.type === 'text') parts[index] = { ...last, text: last.text + delta }
      else parts.push({ type: 'text', text: delta })
      return { ...message, parts }
    })
  }

  setState(state: unknown) {
    this._state = state
    this.onState(state)
  }

  patchState(patch: JsonPatchOperation[]) {
    this.setState(applyPatch(this._state ?? {}, patch))
  }
}
