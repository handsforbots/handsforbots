# Outside the browser (React Native, Node)

The kernel (`@handsforbots/core`) has no DOM, and neither do the headless plugins. They run in any JavaScript runtime with ES2022, `AbortController` and `setTimeout`: browsers, Node, workers and React Native with Hermes ([ADR 0029](../adr/0029-nucleo-fora-do-navegador.md)).

## What runs where

| Runs anywhere | Browser only |
|---|---|
| `core`, `menu`, `memory`, `conversation-state`, `cues`, `captions` (service), `a2ui` (headless), network transports (`transport-agui`, `transport-http`, `transport-rasa`, `transport-ai-sdk`), `observability`, `consent` | `widget`, `react`, `copilotkit`, `assistant-ui`, microphone capture and audio playback in `voice`, `voice-models`, `storage-local`, `storage-backend` (keeps its id in `localStorage`), `tab-sync`, `expose-webmcp`, `mcp-apps` |

H4B has no UI package for React Native. Your app draws its own screens and reads the kernel through `subscribe()`/`getSnapshot()` and `on()`, the same way the React and Vue hosts do.

## Runtime requirements

- **Random ids.** `createId` uses `crypto.randomUUID` or `crypto.getRandomValues`. React Native has neither by default. Choose one of these:
  - Import a polyfill such as `react-native-get-random-values` before anything from `@handsforbots/*`.
  - Call `setIdSource(() => uuid())` with a cryptographically secure generator, such as `randomUUID` from `expo-crypto`. It applies to the whole process, so ids made by plugins and transports use it too. Call `setIdSource()` with no argument to go back to `crypto`.

  Without either one, the first id throws an error that names both options. Never use `Math.random`: conversation and call ids are keys in your backend.
- **`structuredClone`.** It is optional. When the runtime lacks it, `cloneJson` (used for state patches and A2UI) falls back to a JSON copy.
- **`URL`.** `safeSourceUrl` needs a `URL` that can read `protocol` and `hostname`. If the runtime's `URL` throws there, as React Native's does without `react-native-url-polyfill`, sources keep no URL and the turn goes on.
- **Streaming transports.** The transports read the reply with `response.body` (`ReadableStream`) and `TextDecoder`. React Native's built-in `fetch` does not stream the body. Pass one that does in the transport's `fetch` option, such as `fetch` from `expo/fetch`.
- **Check your engine.** The core also uses `Object.hasOwn` and `Array.prototype.at`. Make sure your Hermes version has them.

## Commands without a conversation backend

An app can use the kernel with only the `menu` and its own actions. By default, input that no command or `capture` takes goes to the transport, and with no transport the turn ends in `error`. With `unmatched: 'drop'`, the turn ends in the `unmatched` phase instead. In that case:

- nothing is added to the history;
- there is no `error` event and no stimulus;
- the transport is not called, even if one is mounted;
- `once` context signals stay for a later request.

```ts
import 'react-native-get-random-values' // before @handsforbots/*
import { createH4B } from '@handsforbots/core'
import { menu } from '@handsforbots/menu'

const h4b = createH4B({
  unmatched: 'drop',
  plugins: [menu({ commands: [{ action: 'open_orders', label: 'Open orders', slash: 'orders' }] })],
  actions: [{ name: 'open_orders', description: 'Opens the orders screen', handler: () => openOrders() }],
})
await h4b.start()

h4b.on('turn.status', (status) => {
  if (status.phase === 'unmatched') {
    // No command matched: show nothing, or a hint. status.signal has the input.
  }
})
```

- Typed text ending in `?` is never a command unless you set `typedQuestions: 'command'` in the `menu`. Under `'drop'` it ends `unmatched` too.
- Without `uncertain: 'ask'`, a tie between two commands (within `fuzzyMargin`) matches nothing. The fuzzy cutoffs are `fuzzyThreshold` (default 0.8) and `fuzzyMargin` (default 0.05), and you can calibrate both.
- `ask()` and `when()` resolve on `unmatched` too. `ask()` gives `messages: []`.
- The `memory` plugin, mounted by default, makes no network calls unless you give it a `Summarizer` such as `httpSummarizer`.

### Sentences with values

In an app without an LLM, the user can dictate the data of a form in one sentence. Use `slots`, and keep each screen's commands in a set that is on only while the screen is open:

```ts
const h4b = createH4B({
  unmatched: 'drop',
  plugins: [
    menu({
      language: 'en',
      sets: {
        'review-receipt': [
          {
            action: 'edit_item',
            trigger: ['on item {item:number}', 'item {item:number}'],
            fillers: ['change', 'set'],
            slots: {
              name: { keywords: ['name', 'product'] },
              price: { keywords: ['price', 'value'], type: 'money' },
            },
          },
          { action: 'discard_item', patterns: ['discard item {item:number}'] },
        ],
      },
    }),
  ],
  actions: [
    { name: 'edit_item', description: 'Edits a receipt item', handler: (args) => editItem(args) },
    { name: 'discard_item', description: 'Discards a receipt line', handler: (args) => discardItem(args) },
  ],
})

const off = h4b.get('menu').enable('review-receipt') // when the review opens
// "on item 2 change name to Camil rice and price to 39.90" → edit_item { item: 2, name: 'Camil rice', price: 39.9 }
off() // when it closes
```

The action gets only what was said. Merging it with what the form already holds is up to the app.

## Persistence

`storage-local` uses browser storage. `storage-backend` keeps the conversation id in `localStorage`. Outside the browser, provide your own `storage` service: `load()`, `save(snapshot)` and `clear()`, sync or async. The kernel validates what `load()` returns before restoring it. A store on the device, for example with AsyncStorage:

```ts
import AsyncStorage from '@react-native-async-storage/async-storage'
import { definePlugin } from '@handsforbots/core'

const ITEM = 'h4b-conversation'

export const deviceStorage = definePlugin({
  name: 'device-storage',
  provides: ['storage'],
  apply(ctx) {
    ctx.provide('storage', {
      async load() {
        const raw = await AsyncStorage.getItem(ITEM)
        return raw ? JSON.parse(raw) : null
      },
      save: (snapshot) => AsyncStorage.setItem(ITEM, JSON.stringify(snapshot)),
      clear: () => AsyncStorage.removeItem(ITEM),
    })
  },
})
// createH4B({ plugins: [deviceStorage()], ... })
```

AsyncStorage does not encrypt. If the conversation is sensitive, use encrypted storage (Keychain/Keystore) or save the conversation on your server.
