# Inline actions in speech

Inline actions let an assistant embed **fire-and-forget** commands directly inside streamed text — such as `[@wink]` or `[@open_gallery {"id":"autotrac"}]` — so they run through the `ActionRegistry` at the **exact word** where the bot mentions them, synced with `@handsforbots/voice` (ADR [0020](../adr/0020-legendas-palavra-por-palavra.md)) or `@handsforbots/captions` (ADR [0021](../adr/0021-legendas-sem-voz-cadencia-e-apresentacao.md)).

Full architectural rationale: [ADR 0031](../adr/0031-acoes-inline-na-fala.md).

## Choosing the right channel

Hands for Bots has six complementary channels. Pick the one that matches who triggers it, whether it needs a round-trip, and whether it is macro state or a timed moment inside speech:

| Channel | Triggered by | Needs LLM? | Round-trip to LLM? | Scope & timing | Typical use |
|---|---|---|---|---|---|
| **`@handsforbots/menu`** | Visitor directly | No | No (synthetic tool call) | Immediate, deterministic | Navigation, quick commands, shortcuts |
| **`action.call` (`ActionRegistry` tool call)** | Assistant / external agent | Yes | Yes (returns result to LLM) | Turn-level, supports `destructive` + `confirm` | Queries, mutations, forms, anything needing confirmation or a return value |
| **`@handsforbots/cues`** | Backend / `set_cues` / client rules | Optional | Optional | Macro state per message (`persist: 'message' \| 'sticky'`, `streak`, `count`, `levels`, `max`) | Base mood/tone, scene, urgency, conversation mode |
| **`inlineCitations` (`[c1]`)** | Backend / transport | Yes | No | Positioned UTF-16 anchors in text | RAG source references |
| **`inlineMedia` (`[m1]`)** | Backend / transport | Yes | No | Known media ids in turn | Inline images, charts, videos |
| **`@handsforbots/inline-actions` (`[@...]`)** | Assistant in text stream | Yes (even text-only LLMs) | No (fire-and-forget) | Exact UTF-16 offset in speech (`voice.word` / `captions`) or arrival | Micro-acting (wink, gesture), opening a gallery right when saying *"look how it turned out"*, legacy chatbots without tool calling |

## Syntax

Default delimiters are `[@` and `]` (ASCII, 1-to-1 bracket balance so `}]` after JSON matches natural LLM output, and never collide with `[c1]`, `[m1]`, Markdown `[label](url)`, 2D arrays `[[1], [2]]`, or ordinary brackets):

- **Without arguments:** `[@wink]` or `[@character.wink]` → `{ name: 'wink', args: {} }`
- **With JSON arguments:** `[@open_gallery {"id":"autotrac"}]` → `{ name: 'open_gallery', args: { id: 'autotrac' } }`
- **Legacy v1 migration (opt-in):** pass `{ delimiters: ['[•', '•]'], legacyV1: true }` to accept `[•{"action":"myPlugin.alert","params":"Hello"}•]` while still enforcing `ActionRegistry` validation and zero `window[...]` dispatch.

The streaming scanner tracks JSON string literals and `{}`/`[]` nesting depth (so `]` inside strings or nested arrays never closes a marker early), aborts a broken marker if a new opening delimiter appears (preserving intermediate text), and with the default `['[@', ']']` delimiters recovers gracefully if the model omits the closing `]` right after a complete, safe root JSON object `{...}`.

Any closed marker matching the delimiters — valid, unknown, malformed, unsafe, or over `maxPerMessage` — is **always stripped from the text** so raw markers never leak to Markdown, captions, TTS, or saved history.

## Two extraction modes

### 1. H4B-aware backend (AG-UI / HTTP)

Extract markers on the server with `inlineActions()` from `@handsforbots/core` (zero browser dependencies), send clean text in `TEXT_MESSAGE_CONTENT` / SSE, and send the positioned actions in `h4b.inline.actions` (AG-UI) or `inline_actions` (HTTP):

```ts
import { inlineActions } from '@handsforbots/core'

const extractor = inlineActions({
  known: ['wink', 'open_gallery'],
  maxPerMessage: 10,
})

for await (const delta of llmStream) {
  const { text, actions } = extractor.push(delta)
  if (text) sendAgui({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: text })
  if (actions.length) {
    sendAgui({ type: 'CUSTOM', name: 'h4b.inline.actions', value: { messageId, actions } })
  }
}
const tail = extractor.end()
if (tail.text) sendAgui({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: tail.text })
if (tail.actions.length) {
  sendAgui({ type: 'CUSTOM', name: 'h4b.inline.actions', value: { messageId, actions: tail.actions } })
}
```

On the client, mount `inlineActionsPlugin()`:

```ts
import { createH4B } from '@handsforbots/core'
import { inlineActionsPlugin } from '@handsforbots/inline-actions'
import { agui } from '@handsforbots/transport-agui'

const h4b = createH4B({
  actions: [
    {
      name: 'open_gallery',
      description: 'Open project gallery',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      handler: ({ id }) => openGallery(id),
    },
  ],
  plugins: [
    agui({ url: '/api/agent' }),
    inlineActionsPlugin({ allow: ['wink', 'open_gallery'] }),
  ],
})
```

### 2. Legacy text-only backend (client-side extraction)

If your backend does not know H4B and streams raw `[@...]` markers in plain text, enable `extract: true` (or pass `InlineActionsOptions`) on the plugin. It runs in `stimulus.before` before text enters history, Markdown, captions, or TTS:

```ts
import { inlineActionsPlugin } from '@handsforbots/inline-actions'

// Works with any transport (http, rasa, agui, custom…)
inlineActionsPlugin({
  extract: true,
  allow: ['wink', 'open_gallery'],
})

// Migrating a v1 bot that still emits [•{"action":"...","params":...}•]:
inlineActionsPlugin({
  extract: { delimiters: ['[•', '•]'], legacyV1: true },
  allow: ['myPlugin.alert'],
})
```

## Timing and speech synchronization

By default `sync: 'speech'`:

- **With `@handsforbots/voice` speaking:** actions schedule against `voice.word` UTF-16 offsets.
- **Silent mode with `@handsforbots/captions` (`driver: 'text'`):** actions schedule against `captions.forMessage(messageId)` reading cadence.
- **Offset rules:**
  - `at === 0` fires when the first word becomes active.
  - `0 < at < text.length` fires when the first word with `word.to > at` becomes active.
  - `at >= text.length` fires when speech/cadence finishes normally (`done` + `replyEnded`).
- **Interruption (`barge-in`, `h4b.interrupt()`, `h4b.abort()`, `reset()`):** all pending actions whose offset has not been reached are **cancelled** (`inline-action.cancelled`).
- **Fallback and override:** when neither voice nor captions is active for the reply, actions fall back to `'arrival'`. Use `sync: 'arrival'` or a function `sync: (action) => ...` to override per action.

## Composition patterns

### Combining `cues` + `inline-actions`

Use `@handsforbots/cues` for the **base attitude** of the reply (persisted in history, counted across turns with `streak`/`levels`/`max`), and `@handsforbots/inline-actions` for **timed beats** inside the sentence (a wink, a gesture, opening a case study right as the bot mentions it).

### Combining `inlineMedia` + `inlineActions` + `inlineCitations`

Because both `inlineActions` and `inlineCitations` compute UTF-16 offsets into the clean text, chaining them naively would shift the first extractor's offsets when the second strips markers. Use `composeInline()` from `@handsforbots/core` to keep **all** UTF-16 offsets exact in one streaming pipeline:

```ts
import { composeInline } from '@handsforbots/core'

const pipe = composeInline({
  media: { known: ['m1'] },
  actions: { known: ['wink', 'open_gallery'] },
  citations: { known: ['c1', 'c2'] },
})

for await (const delta of llmStream) {
  const { text, mediaIds, actions, citations } = pipe.push(delta)
  // text is clean; actions[].at and citations[].start/end match `text` exactly
}
const tail = pipe.end()
```

## Security

- **Allowlist on server and client:** pass `known` to `inlineActions()` on the server and `allow` to `inlineActionsPlugin()` on the client.
- **`ActionRegistry` enforcement:** every inline action runs through `ActionRegistry.invoke` (`exposeTo: ['assistant']`, `assistantChannels`, `action.before`, Standard Schema `input` or `validateJsonSchema(parameters)`).
- **Keep inline-only actions out of `body.tools`:** set `assistantChannels: ['inline']` on fire-and-forget actions so `actions.describe('assistant')` omits them from `request.actions` / transport `tools` and rejects round-trip `action.call`. Set `assistantChannels: ['tool']` to restrict an action to round-trip tool calls only. Default is `['tool', 'inline']`.
- **No `destructive` or `confirm: 'always'` actions:** blocked on the inline channel (`inline-action.rejected` with `reason: 'destructive'`); use explicit `action.call` instead.
- **Anti-spam & JSON hardening:** `maxPerMessage` (default `20`), `maxMarkerLength` (default `1024`), `maxDepth` (default `16`), and rejection of `__proto__`/`constructor`/`prototype` keys.
- **Never re-executed on restore:** inline actions are ephemeral stream stimuli, never stored as replayable history — restoring from storage or `tab-sync` never re-runs them.
