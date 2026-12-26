# Hands for Bots v2 — runtime reference

Verified against `packages/core/src/kernel.ts`, `actions.ts`, the transports and `storage-local` / `storage-backend` / `tab-sync`. When the code in the project disagrees with this file, trust the code.

## `createH4B(options)`

| Option | Default | Notes |
|---|---|---|
| `plugins` | `[]` | Mounted on `start()` in dependency order (`inject`); unresolved dependencies throw. |
| `actions` | `[]` | Host actions, registered immediately (before `start()`). |
| `threadId` | random | Conversation id; storage may replace it on restore. |
| `matchThreshold` | `0.75` | Minimum confidence for a direct-command match (menu). |
| `maxActionRoundtrips` | `5` | Assistant ↔ client action rounds per turn before the turn errors. |
| `onError` | `console.error` | Receives listener, storage, matcher and turn errors with a `source`. |
| `input` | `{ whileBusy: 'interrupt' }` | What typed/spoken triggers do while a turn runs: `interrupt`, `merge`, `queue`, per modality or a function. Change with `setInput()`; read from `getSnapshot().input`. See below. |
| `unmatched` | `'transport'` | Input no capture or command takes. `'drop'`: the turn ends `received → unmatched` with no route, nothing in the history, no `error`, no stimulus and no transport call (even with one mounted); `once` context signals stay. `ask()`/`when()` resolve on it (`messages: []`). ADR 0029. |
| `memory` | `{ send: 20, keep: 100, compact: 'local' }` | The memory plugin, mounted automatically. `false` unplugs it; a `memory(...)` in `plugins` replaces it. See below. |

## The queue

Signals (triggers), `runAction` and `push` are jobs processed **one at a time, in arrival order**. Consequences:

- A `runAction` or `push` issued during a slow LLM turn runs only after it. If the GUI must react instantly, change it in your code first.
- `getSnapshot().queued` lists queued **signals** only (so UIs can show pending user messages), not actions or pushes.
- `pause(reason?)` holds the queue (ADR 0025): the running job finishes, later jobs (pushes and their text included) wait until the returned release runs. Pauses add up; the queue runs after the last release (a release runs once). `paused`, `getSnapshot().paused` (reasons, default `app`), event `queue.paused` `{ paused, reasons }`. Plugins: `ctx.pause(reason = ctx.name)`, released on dispose. `busy` is `false` while paused and idle; `ask()`'s `timeout` counts the pause.
- `abort()` cancels the running job; `abort({ clearQueue: true })` also drops the queue. `reset()` does both and clears storage.
- Exception (ADR 0011): `text`, `transcript` and `audio` triggers follow `whileBusy`. Default `interrupt`: the running transport turn is cut with `interrupt()`; if it produced no output yet it is resumed instead (its messages removed, both signals joined, run again first). `merge` joins the last queued trigger without cutting. Triggers arriving while the running one is still being routed queue, and are joined only if its route is `transport` (`signal.before` runs again on the joined signal). Direct commands and captures are never joined; `ask()` defaults to `queue`; a signal can carry its own `whileBusy`.
- `interrupt({ clearQueue? })` aborts, marks the running turn's assistant message `interrupted: true`, cuts its text at the `interrupt.before` result (default: all of it), removes it if empty, emits `turn.interrupted`. Idle, it only cuts if an interceptor lowers `keep`. Later deltas to an interrupted message are ignored.
- Context signals are not jobs: they apply immediately (after `signal.before` interceptors, if any). With `once: true` they go with the next request to the transport only (ADR 0015); the core uses this for `conversation.interrupted` and the voice plugin for `voice.reactions`.

## Routing a trigger

`signal.before` interceptors → most recent `capture` that accepts it (route `capture`) → first matcher above the threshold whose action is exposed to `user` (route `direct`) → transport (route `transport`), or, with `unmatched: 'drop'`, the end of the turn in phase `unmatched` (nothing appended). The user message is appended with the route before acting.

## What each transport sends

The `memory` plugin trims `request.messages` before any transport sees it (default: last 20 turns, older ones summarized in the context signal `memory.summary`). The table describes what each transport does with what it receives.

| Transport | History | Context signals | Actions as tools | Notes |
|---|---|---|---|---|
| `agui({ url })` | Full, AG-UI format (tool calls + results) | AG-UI `context` | Yes | CUSTOM `h4b.ui.effect` / `h4b.ui.surface` / `h4b.sources` / `h4b.citations` / `h4b.media` events; `ACTIVITY_*` (`a2ui-surface`) → `ui.surface` |
| `http({ url, ... })` | All received, as chat messages + `message` | `context` object | `tools` | Customize with `body` / `parse` / `parseChunk` |
| `universalLLM({ url, provider, model })` | All received (optional extra cap `contextWindow`) + the new message | `context.h4b_context` | `context.tools` | v1 PHP/Laravel backend format |
| `openAICompatible({ baseUrl, model })` | All received (optional extra cap `contextWindow`) | In the system prompt | native `tools` | Browser key only for localhost |
| `aiSdk({ url })` | Full, as UIMessages | `context` | `tools` (declare without `execute` on the route) | `data-ui-effect` / `data-ui-surface` / `data-state` parts become effects/surfaces/state |
| `rasa({ url })` | **No** (Rasa keeps its tracker; thread id = sender) | `metadata.h4b_context` | No (Rasa drives the GUI with `custom.h4b`) | `reportActionResults` sends results after assistant-requested actions |
| CopilotKit bridge | The agent's own history; direct commands are mirrored into it | agent context | frontend tools | |

Chat-format history includes recorded actions as assistant `tool_calls` + `tool` messages, including `runAction` calls and failed calls (with `{ error }`).

## Actions: invocation pipeline

`actions.invoke(name, args, { origin })`:

1. Not registered → `not_found`. Not in `exposeTo` for this origin → `forbidden`.
2. `action.before` interceptors (may rewrite; `null` → `declined`).
3. Schema validation → `invalid_args`: `input` (Standard Schema), or with only `parameters` the JSON Schema subset H4B emits (`type`, `enum`, `const`, `required`, `properties`, `additionalProperties`, `items`, numeric/length/item limits; `pattern` and other keywords are ignored).
4. Confirmation when `destructive: true` or `confirm: 'always'`: the `confirm` service decides; **no service → declined**.
5. Handler; thrown errors become `failed`.

Every outcome of a call made inside the kernel (assistant tool call, direct command, `runAction`, agent) is appended to the history as a `tool` message, with `result` or `error`, and emitted as `action.invoked`.

A call id runs at most once per conversation. If the transport repeats an `action.call` with an id already in the history, the repeat is ignored and the kernel emits `error` with `source: 'action.call'`, so the backend must give every tool call its own id. Handlers receive it as `ctx.callId`: use it as an idempotency key when the action writes on your server.

## Stimuli a backend (or `push`) can send

`message.start | message.delta | message.part | message.end` (assistant text and parts; a `source` part replaces the one with the same `id`), `message.citations` (citations into the last text part, UTF-16 positions; see `docs/en-us/sources.md`), `action.call` (client runs an action), `action.result` (a tool the backend already ran — recorded), `ui.surface` (persistent, addressable UI surface with lifecycle `snapshot` | `delta` | `delete`, unifying host components, MCP Apps and A2UI; in the message slot — omitted `slot` or `slot: 'message'` — `snapshot` becomes a `data` part named `surface` in the assistant message replaced by `surfaceId` and `delete` removes it, kept in history), `ui.effect` (ephemeral reaction/side-effect with no mounted state and no replay on reload, not in history), `state.snapshot | state.patch` (shared state, JSON Patch), `audio`, `custom`, `error`.

Push an assistant message outside a turn:

```ts
await h4b.push([
  { type: 'message.start', messageId: 'report-1' },
  { type: 'message.delta', messageId: 'report-1', delta: 'Your report is ready.' },
  { type: 'message.end', messageId: 'report-1' },
])
```

## Events (notifications; never block the flow)

`signal`, `context.changed`, `turn.status` (`received → acting → done | error | aborted`, or `received → unmatched` under `unmatched: 'drop'`; with `route`), `stimulus`, `messages.changed` (fires on every streamed delta), `state.changed`, `action.invoked`, `service.provided`, `service.removed`, `plugin.mounted`, `plugin.disposed`, `consent.changed`, `turn.interrupted`, `signal.merged`, `queue.paused`, `error` (plus plugin events such as `voice.decision` and `voice.speech`). A failing listener never breaks others; its error goes to `onError`.

## Storage and tabs

- `memory({ send: 20, keep: 100, compact: 'local', maxSummaryChars: 4000 })`: counts turns (messages carry `turnId`; one job = one turn). Before each request it updates the summary of turns that left the `send` window (`'local'`, a `Summarizer`, `httpSummarizer({ url })` → POST `{ previous, messages }` → `{ summary }`, or `false`) and sends the window + `memory.summary` context; `'none'` sends only the current turn, `'all'` everything. After each job it removes turns beyond `keep` (only summarized ones). Summary in `SessionSnapshot.memory`. Service `memory` (`options`, `summary`, `view`, `maintain`), event `memory.changed`.
- `storageLocal({ key: 'h4b:conversation', encrypt: true, keySource: cookieKey({ ttlMinutes: 30 }), retention: 'key', userChoices: [] })`: saves after every job (turn, action, push), restores on `start()`, replaces Blobs with `omitted_media` placeholders. AES-GCM encrypted by default; the key lives in a cookie (`Max-Age` renewed on use, `SameSite=Strict`) or, with `backendKey({ url })`, on the server (`GET` → `{ key }` or 404, `POST` creates). No key → the data is deleted on load or by the 1-minute sweep. `retention`: `'key'` (lasts while the key does), `{ ttlMinutes }` (also deleted after that much inactivity), `'tab'` (sessionStorage). `encrypt: false` → plain JSON. Not an XSS defense.
- `storageBackend({ url, retention: 'server', userChoices: [] })`: `GET`/`PUT`/`DELETE url` with headers `X-H4B-Conversation` (random id in localStorage, sessionStorage for `'tab'`) and `X-H4B-Retention` (`server` | `tab` | minutes). The server enforces retention and should tie the id to the user's session.
- Both provide the `retention` service (`current`, `choices`, `location`, `encrypted`, `keyTtlMinutes`, `set`, `subscribe`); the widget shows it behind 🔒 (`showPrivacy: false` hides it). `ask()` resolves at the end of the turn, possibly before the async save finishes; use `waitForIdle` in tests that reload.
- `tabSync({ mode: 'sync', channel })`: `sync` broadcasts snapshots (same thread → merge by message id ordered by `createdAt`; different thread → replace; snapshots arriving during a turn are applied after it). `notify` keeps histories apart and emits `tabs.activity` (actions, assistant turns, resets) plus a `tab-sync.activity` context signal with the last 10 (`context: false` disables it). `off` broadcasts nothing. With `notify`/`off`, use the `'tab'` retention so tabs don't overwrite each other's saved conversation.

## Testing

```ts
import { scriptedTransport, reply, waitForIdle } from '@handsforbots/testkit'
```

Or an inline `Transport` with `async *run(request) { yield ... }`. Await `h4b.ask(...)`; never use fixed sleeps (repo convention: wait for conditions).
