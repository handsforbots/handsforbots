# Concepts

## Signals → turns → stimuli

Everything that enters H4B is a **signal**; everything that comes back is a **stream of stimuli**.

```mermaid
flowchart LR
  S["Signal<br/>text, transcript, image, file,<br/>video, sensor, gui-event, command"] --> R{"Router"}
  R -->|"direct command"| A["Action"]
  R -->|"captured (e.g. tour)"| C["Capturing plugin"]
  R -->|"otherwise"| T["Transport"]
  T --> ST["Stimuli<br/>message, action.call, ui.surface,<br/>ui.effect, state, audio, error"]
  A --> ST
  ST --> H["History"]
  ST --> UI["UI / voice / GUI effects"]
```

- A **trigger** signal starts a turn. A **context** signal (`kind: 'context'`) is kept and sent with every turn until replaced (same `key`) or removed: current page, selection, sensor readings, camera frames. With `once: true` it goes with the next request to the backend only, for news such as an interruption ([ADR 0015](../adr/0015-retorno-da-interrupcao.md)).
- **Parts** carry content: `text` (optionally with `citations`), media (`image`, `audio`, `video`, `file` as Blob, base64 or URL), `data` (structured values) and `source` (where an answer came from; see [Sources and citations](./sources.md)).
- **Stimuli** are what backends (and direct commands) produce: `message.start/delta/part/end`, `message.citations`, `action.call`, `action.result`, `ui.surface`, `ui.effect`, `state.snapshot/patch`, `audio`, `custom`, `error`. A synchronous backend is just a stream with one batch.

## Surfaces and effects

H4B separates persistent interface surfaces from one-off reactions:

- **`ui.surface`** (`{ surfaceId?, kind?, op?: 'snapshot' | 'delta' | 'delete', component?, payload?, slot?, messageId? }`): persistent, addressable UI with a lifecycle (`snapshot` creates or replaces, `delta` updates incrementally, `delete` removes by `surfaceId`). When placed in the message slot (omitted `slot` or `slot: 'message'`), a `snapshot` is stored on the assistant message as a `data` part named `'surface'` (replacing any existing part with the same `surfaceId`) and removed on `delete`, so it stays in history and survives reloads; other `slot` values and `delta` events go to surface plugins and the host. It unifies host components (`kind: 'component'`, e.g. `gallery`), MCP Apps (`kind: 'mcp-app'`), and declarative surfaces (`kind: 'a2ui'`).
- **`ui.effect`** (`{ name, value? }`): an ephemeral reaction or side-effect with no mounted state, no update/delete lifecycle, and no replay on reload (e.g. `scroll`, `highlight`, sound, `cues`, or plugin channels such as `conversation.state`).

## Routes

Every trigger is resolved by one route, recorded on its messages and turn status:

| Route | When |
|-------|------|
| `direct` | A matcher (e.g. the menu) recognized a command: the action runs without any backend. Recorded as a synthetic tool call + result, so the LLM sees it next turn. |
| `capture` | A plugin is capturing input (e.g. "next" during a guided tour). Only signals it accepts are captured. |
| `transport` | The configured backend handles it. |
| `agent` | An external agent (WebMCP) ran an action. |
| `push` | The backend sent stimuli outside a turn (WebSocket, long jobs). |

Turns run one at a time, in order. Each has a status: `received → acting → done | error | aborted`. With `unmatched: 'drop'`, input that no command or capture takes ends `received → unmatched`, with nothing in the history and no error ([Outside the browser](./outside-the-browser.md#commands-without-a-conversation-backend)). What a typed or spoken message does when it arrives while a turn runs is the input policy (below). UIs should render both fast (direct) and slow (LLM) routes with the same states, holding each briefly so instant commands don't flicker. The widget does this for you.

## Actions

An action is a capability of your GUI: name, description, input schema (Standard Schema or JSON Schema), handler.

- **One action, three triggers:** the assistant (tool call), the user (menu, buttons, `runAction`) and browser agents (WebMCP).
- **Origins and trust:** `user` > `assistant` > `agent`. `exposeTo` limits who can call it; `destructive: true` asks for confirmation (through the `confirm` service) for every origin.
- **Validation** happens before the handler; invalid calls return an error to the caller, they never throw into your UI.
- `call.surface({ component, payload })` lets a handler show or update a rich UI surface in the reply (e.g. a gallery).

## Input while busy

Like the voice mode of mainstream assistants, a message typed or spoken while the assistant is replying **interrupts** the reply by default: the reply stops (the transport gets the abort), the assistant message keeps only what was shown, marked `interrupted: true`, and the new message becomes the next turn. If nothing came out of the running turn yet, it is **resumed** instead: aborted and run again with both inputs as one user message (one backend call instead of two). Messages sent in a quick sequence are joined the same way.

```ts
createH4B({ input: { whileBusy: 'interrupt' } })      // default
h4b.setInput({ whileBusy: 'queue' })                  // change at runtime: wait for the running turn
h4b.setInput({ whileBusy: { text: 'merge', transcript: 'interrupt' } }) // per modality
h4b.signal({ modality: 'text', parts, source: 'x', whileBusy: 'queue' }) // per signal
```

- `queue`: waits its turn. `interrupt`: cuts the reply in progress. `merge`: joins a message not answered yet, without cutting the reply.
- Only `text`, `transcript` and `audio` triggers follow the policy; GUI events, commands, actions and pushes always queue, and direct commands (menu) and captures are never joined. `ask()` queues unless told otherwise, since its result is awaited.
- `h4b.interrupt()` does the same cut on demand (stop button, Escape, barge-in). When idle it only cuts the last reply if a `interrupt.before` interceptor says part of it was not delivered (the voice plugin reports what was spoken). Events: `turn.interrupted`, `signal.merged`.
- Backends must accept truncated assistant messages and use the history they receive, not one of their own, and should stop generating when the request is aborted.

Full guide, including continuous voice conversation: [Interruption and voice conversation](./conversation.md).

## Synchronous and asynchronous

| Mechanism | Purpose | Does the flow wait? |
|-----------|---------|---------------------|
| Notification (`on` / `emit`) | Observe: UI, telemetry, sync | No. Slow or failing listeners never affect the turn |
| Interceptor (`intercept`) | Transform or veto: redact PII, block an action, drop a stimulus | Yes, in priority order. Return `null` to drop/cancel |
| Service contract | Do the work: transport, actions, matchers, storage, confirmation | Yes |
| Awaitable host API | Use H4B like a function | Yes |

All accept sync or async functions. Interception points: `signal.before`, `request.before`, `action.before`, `stimulus.before`, `storage.before` (what is saved; see [Consent](./consent.md)), `interrupt.before` (how much of an interrupted reply the user got).

```ts
const { status, messages } = await h4b.ask('show late orders')   // awaits the turn
await h4b.runAction('open_order', { id: '1042' })                // through the queue, recorded
await h4b.push([{ type: 'message.delta', messageId: 'x', delta: 'Your report is ready.' }]) // outside a turn
await h4b.when('turn.status', (s) => s.phase === 'done')         // wait for an event
h4b.interrupt()                                                  // stop the reply, keep what was shown (barge-in)
h4b.abort()                                                      // cancel the running turn, touching nothing
```

### Pausing the queue

`h4b.pause(reason?)` holds the queue: the running job finishes, and the turns, `runAction` calls and pushes that follow wait until the pause is released. That includes the text of replies, not only the voice. The call returns the release. Pauses add up, and the queue runs again only once the last one is released. Plugins use `ctx.pause()`, which is released on dispose. What triggers the release (a dialog, a gesture, consent) is up to the app.

```ts
const release = h4b.pause('dialog') // the greeting and replies wait
okButton.onclick = () => {
  h4b.get('voice')?.unlockAudio() // Safari: audio plays only after a gesture
  release()
}
h4b.paused                // true while any pause is held
h4b.getSnapshot().paused  // ['dialog'], plus 'voice' with whileLoading: 'hold'
h4b.on('queue.paused', ({ paused, reasons }) => {})
```

With `voice({ load: { whileLoading: 'hold' } })`, the voice also pauses the queue while its model downloads and replies would be spoken. If the app releases before the model is ready, the queue keeps waiting for it ([Speech](./speech.md)). With the queue paused, `busy` is `false`. Typed messages wait in the queue (`queued`), and `ask()`'s `timeout` counts the paused time ([ADR 0025](../adr/0025-pausa-da-fila.md)).

### Retrying a failed turn

When a turn that went to the transport ends in `error`, `h4b.retry()` runs it again. No new user message is added: what the failed turn left in the history (its user message, a partial reply, tool calls) is removed, and the same trigger is queued as a new turn. The request carries the original `turnId` in `retryOf`, so the backend can tell a repeat from new input. The context is collected again, and the one-turn context signals the failed turn had sent go along once more.

```ts
h4b.getSnapshot().retriable // true while the last transport turn failed and can run again
const signal = h4b.retry()  // the trigger of the new turn, or undefined when there is nothing to retry
h4b.on('turn.status', (s) => {
  if (s.phase === 'error') console.log(s.code, s.retryable, s.retryAfterMs) // what the backend or the transport said
  if (s.retryOf) console.log('repeats', s.retryOf)
})
```

The window closes when the person sends new input (the failed turn then stays in the history as it is), on `reset()` and when a conversation is restored. A `push` or a `runAction` in between does not close it. Three cases are not retried:

- The error said `retryable: false` (a refusal, a spent limit). `force` does not override it.
- The failed turn ran an action that is not `readOnly`: `retriable` is `false` and only `h4b.retry({ force: true })` runs it again, because the action may run twice. Mark actions that change nothing as `readOnly`.
- The turn did not go to the transport (direct command, capture), or it was a `push` or a `runAction`.

A backend ends a turn in `error` with the `error` stimulus: `{ type: 'error', message, code?, retryable?, retryAfterMs? }`. AG-UI maps `RUN_ERROR` to it and `http` maps an `error` body ([Plugins](./plugins.md)). An error the transport throws (network, HTTP status) can be retried, and `retryAfterMs` comes from the `Retry-After` header. The retried user message gets a new `id` and keeps its `signalId`. `ask()` on the original turn has already resolved with the error: to wait for the retry, listen to `turn.status` for the signal `retry()` returns. Widgets do not show a retry button yet ([ADR 0033](../adr/0033-reenvio-do-turno-que-falhou.md)).

## Plugins and services

The kernel is small; everything else is a plugin: `{ name, inject, provides, config, apply(ctx, config) }`. Plugins **provide services** under stable keys (`transport`, `storage`, `voice`, `menu`, `camera`…) and may **inject** others (they mount after their dependencies). Everything a plugin registers through `ctx` (listeners, services, actions, matchers, interceptors, effects) is undone when it is disposed, so plugins can be mounted and removed at runtime (`h4b.use(plugin)`). See [Writing plugins](./writing-plugins.md).

## State and history

- `h4b.messages`: user, assistant and tool messages (immutable; safe for React's `useSyncExternalStore`).
- `h4b.state`: shared state the backend can set with `state.snapshot` / `state.patch` (JSON Patch).
- Persistence and tab sync are plugins: `storage-local`, `storage-backend`, `tab-sync`; how much is sent and kept is the `memory` plugin, mounted by default.
- To record interface decisions in the history and build a timeline, see [History](./history.md).
