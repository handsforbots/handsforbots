---
name: handsforbots
description: Integrate Hands for Bots v2 (H4B, @handsforbots/* packages) into a web app - create the kernel with createH4B, pick a transport (AG-UI, Rasa, HTTP/UniversalLLM, OpenAI-compatible, Vercel AI SDK, CopilotKit), declare GUI actions the assistant, the user and browser agents can trigger, send context signals, add the <h4b-chat> widget or React/Vue bindings, voice, menu, guided tours, storage and tab sync, and write plugins. Use whenever code imports @handsforbots/*, calls createH4B, h4b.actions.register, h4b.signal/ask/runAction/push, or the user mentions Hands for Bots, H4B or HfB. For the conversation history (h4b.messages, recording GUI decisions, timelines), also load handsforbots-history. For consent tools, cookie banners, LGPD/GDPR or anonymization, also load handsforbots-consent. For messages sent while the assistant answers, stop buttons or continuous voice conversation (hands-free, end of turn, barge-in), also load handsforbots-conversation. For choosing and wiring a transport or backend (AG-UI, HTTP, AI SDK, Rasa), CopilotKit, assistant-ui, WebMCP browser agents or MCP Apps, also load handsforbots-integrations.
---

# Hands for Bots v2 — integration

H4B v2 is a headless TypeScript kernel plus plugins. It is **not a chat window**: it sits between people, the host GUI and any agent. Inputs become **signals**, signals become **turns**, backends answer with **stimuli** (messages, action calls, UI effects, state). GUI capabilities are declared once as **actions** and become available to the assistant (tool calls), to the user (direct commands, no LLM round trip) and to browser agents (WebMCP), under the same validation, confirmation and origin rules.

Source of truth: the repository docs, `docs/en-us/*.md` (`docs/pt-br` in Portuguese), at https://github.com/handsforbots/handsforbots. `docs/en-us/plugins.md` lists every package and option. v1 (`handsforbots/Bot.js`, `[•{...}•]` tags, `bot.eventEmitter`) is gone and nothing is compatible: if the project still uses v1, see `docs/en-us/migrating-from-v1.md` before touching it.

## Before writing code

1. Pick the packages by what the task needs and install them with the project's package manager, `@alpha` tag while v2 is in alpha: `npm install @handsforbots/core@alpha @handsforbots/transport-http@alpha @handsforbots/widget@alpha`. `core` is a peer of almost every package: install it explicitly. Imports, peers and third-party needs of every package: `references/packages.md`. Inside the H4B monorepo itself, packages come from the pnpm workspace instead.
2. Find the transport. It decides what the model receives (history, context, tools) — see the table in `references/runtime.md` and, for the backend side, the `handsforbots-integrations` skill.
3. List the GUI capabilities the assistant should drive. They become actions; most of the integration is designing them well.

## Minimal setup

```ts
import { createH4B } from '@handsforbots/core'
import { universalLLM } from '@handsforbots/transport-http'
import { widget } from '@handsforbots/widget'
import { storageLocal } from '@handsforbots/storage-local'
import { tabSync } from '@handsforbots/tab-sync'
import { z } from 'zod'

const h4b = createH4B({
  plugins: [
    universalLLM({ url: '/api/llm', provider: 'anthropic' }), // keys stay on the server
    widget({ botName: 'Assistant', language: 'en-us' }),
    storageLocal(), // encrypted; the key cookie expires after 30 min idle. Or storageBackend({ url })
    tabSync(), // mode: 'sync' | 'notify' | 'off'
  ],
  actions: [
    {
      name: 'filter_orders',
      description: 'Filters the orders table by status',
      input: z.object({ status: z.enum(['open', 'late', 'closed']) }),
      handler: ({ status }) => ordersTable.filter(status),
    },
  ],
})
await h4b.start() // mounts plugins in dependency order, then restores storage
```

Exactly one plugin may provide each service (`transport`, `storage`, `confirm`, …); providing it twice throws. A turn without a `transport` fails with "No transport configured" (direct commands still work); with `createH4B({ unmatched: 'drop' })` such input ends silently in phase `unmatched` instead, for command-only apps. Outside the browser (React Native, Node): `docs/en-us/outside-the-browser.md` (ids need `crypto.getRandomValues` or `setIdSource()`, transports need a streaming `fetch`; UI, `voice` capture, `storage-local`, `storage-backend` and `tab-sync` are browser-only).

## Designing actions (the core of an integration)

- Name: `[a-zA-Z0-9_.-]`, max 64, unique. Description written for the model: what it does on screen, when to use it.
- Validate with `input` (Zod/Valibot/ArkType, JSON Schema derived automatically) or give `parameters` (JSON Schema). Arguments are validated before the handler; invalid calls return an error to the caller.
- Return small, JSON-serializable results. They are stored in the history, persisted, and sent back to the model. Never return DOM nodes, class instances or secrets.
- `destructive: true` (or `confirm: 'always'`) needs a `confirm` service — **without one the call is refused**: `h4b.provide('confirm', async ({ description, origin }) => window.confirm(...))`.
- `exposeTo: ['user']` / `['assistant', 'user']` / include `'agent'` only for actions safe for browser agents (WebMCP publishes only those). `readOnly: true` for actions that change nothing.
- `handler(args, call)`: `call.origin`, `call.signal` (abort on barge-in), `call.render(component, props)` for rich content in the reply.
- In React or Vue register with `useAction(definition)` so it lives while the component is mounted.

## Telling the assistant what is on screen

Context signals travel with every turn until replaced (same `key`) or removed; they are not history:

```ts
h4b.signal({ kind: 'context', key: 'orders.view', modality: 'gui-event', source: 'app',
  parts: [{ type: 'data', name: 'view', value: { filter: 'late', selected: '1042' } }] })
h4b.removeContext('orders.view')
```

React/Vue: `useContextSignal(key, value)`. Declarative HTML (`data-h4b-context`, `data-h4b-say`, `data-h4b-command`; only with `gui({ declarative: true })` and trusted clicks), route (path only by default) and selection tracking (`selection: true`) come from `gui()` in `@handsforbots/inputs`.

## Host API cheat sheet

| Need | Call |
|---|---|
| Ask and wait for the answer | `const { status, messages } = await h4b.ask('…')` |
| Fire and forget input | `h4b.send(text)` / `h4b.signal({...})` |
| Run an action as the user, recorded in history | `await h4b.runAction(name, args)` (never throws; returns `{ result }` or `{ error }`) |
| Deliver stimuli outside a turn (server push, "report ready") | `await h4b.push([...])` |
| Stop the reply, keeping what was shown (stop button, barge-in) | `h4b.interrupt()` |
| Cancel the running turn / clear the queue | `h4b.abort()` / `h4b.abort({ clearQueue: true })` |
| Hold the bot (text included) until something happens, e.g. a Safari audio dialog | `const release = h4b.pause('dialog')`, then `release()`; pauses add up; with `voice({ load: { whileLoading: 'hold' } })` the queue also waits for the speech model |
| New conversation, clear storage | `await h4b.reset()` |
| Observe | `h4b.on(event, fn)`, `await h4b.when(event, predicate, { timeout })` |
| Transform or veto | `h4b.intercept('signal.before' | 'request.before' | 'action.before' | 'stimulus.before' | 'storage.before' | 'interrupt.before', fn)` |
| Bind a UI | `h4b.subscribe(fn)` + `h4b.getSnapshot()`, or `@handsforbots/react` hooks / `@handsforbots/vue` composables |
| Show where an answer came from (RAG) | Backend sends `source` parts + `message.citations` (positions in the text, no `[c3]` markers); render with `sourceView(message)` / `useSources(message)`. Group sections of one article with `sourceGroups(view)`. Links only through `safeSourceUrl` (widget does it). See `docs/en-us/sources.md` |

Everything goes through **one queue**: turns, `runAction` and `push` run one at a time, in order. A `runAction` issued during a long LLM turn waits for it. Typed and spoken messages are the exception: by default one sent during a reply interrupts it (the reply keeps what was shown, `interrupted: true`), and one sent before any reply came out is joined with the pending message. Choose with `createH4B({ input: { whileBusy: 'interrupt' | 'merge' | 'queue' } })` or `h4b.setInput()` at runtime; `ask()` queues unless given `whileBusy`. Full rules: the `handsforbots-conversation` skill. Details and pitfalls: `references/runtime.md`.

## Direct commands, tours, shortcuts and page inputs

These run on the device and reuse your actions; add them when the task asks for what they do, whatever the product.

```ts
import { menu } from '@handsforbots/menu'
import { guided } from '@handsforbots/guided'
import { keyboard } from '@handsforbots/keyboard'
import { gui, files, camera } from '@handsforbots/inputs'

createH4B({
  plugins: [
    transport,
    menu({
      language: 'en',
      commands: [
        { action: 'filter_orders', label: 'Late orders', slash: 'late', phrases: ['late orders'], args: { status: 'late' } },
        { action: 'filter_orders', patterns: ['show {status} orders'], args: ({ status }) => ({ status }) },
      ],
    }),
    guided({ tours: { onboarding: [{ target: '#new_order', text: 'Create an order here.' }, { text: 'That is all!' }] } }),
    keyboard(), // Alt+M hold to talk (needs voice), Escape interrupts, Mod+K emits keyboard.palette
    gui({ idle: { minutes: 2, text: 'Need help finding something?' } }),
    files({ maxSizeMB: 10 }),
    camera(),
  ],
})
```

- **`menu`**: each command runs one registered action open to the `user` origin (an action without `exposeTo` is open to every origin), recorded in history so the LLM sees it next turn. `phrases` are fuzzy and per language (good for speech); negations, typed questions ending in `?` and close calls go to the LLM; `uncertain: 'ask'` asks "Did you mean…?" instead. `slots` read values said after keywords, in any order (`trigger: ['item {item:number}']`, `slots: { price: { keywords: ['price'], type: 'money' } }`; types `text`, `number`, `money`, `quantity`, `flag`, `{ enum }`, function; pt/es/en number words); a sentence that does not fit whole does not match. `sets` hold per-screen commands, off until `enable(name)` (returns the off function). Service: `h4b.get('menu').suggest(text)` / `list()` / `add(command)` / `enable(set)` / `disable(set)` / `define(set, commands)` / `commandSignal(action, args, label)` for buttons and palettes.
- **`guided`**: registers the actions `guided_tour`, `guided_highlight`, `guided_close` (plus `show_section` with `sectionsAttribute`, `image_gallery` with `gallery: true`), so the assistant can point at things; the host uses `h4b.get('guided').start('onboarding')` or `.highlight('#field', 'Text')`. From the host, targets are CSS selectors, found inside open shadow roots too; in `guided_highlight` and `steps` from the assistant or an agent they are names (your `tours` keep their selectors) (`target: 'save'` → `[data-h4b-target="save"]`), the widget is skipped and `guided_highlight` always answers `{ shown: true }` (`allowAssistantSelectors: true` restores selectors). "next", "back", "skip" (and Portuguese) navigate an open tour.
- **`keyboard`**: `false` disables a shortcut; listen to `h4b.on('keyboard.palette', …)` to open your own palette.
- **`inputs`**: `gui()` keeps the route (path and title; `route: { query: true, hash: true }` for more) as context, the text selection with `selection: true`, and with `declarative: true` reads `data-h4b-say`, `data-h4b-command` + `data-h4b-args`, `data-h4b-context` + `data-h4b-value` from your HTML on clicks the person made (never turn it on over HTML you don't control: sanitizers keep `data-*`); `files()` and `camera()` provide services the widget turns into buttons (`h4b.get('files').pick()`, `h4b.get('camera').capture()`); `sensors({ enable: ['geolocation'] })` is opt-in.

## Voice with your own microphone UI

`voice({ stt, tts?, language })` from `@handsforbots/voice` provides the `voice` service; `stt` takes a provider or a list tried in order (`webSpeechSTT()`, `httpSTT({ url })`, …). Bind the UI to `getState()` + `subscribe()` (React: `useStore(useH4B().get('voice'))`; Vue: `useStore(useService('voice'))`).

| Need | Call |
|---|---|
| Click to talk, sent on the first pause | `voice.listen()` |
| Hold to talk across pauses, one message on release | `voice.listen({ until: 'stop' })`, then `voice.stop()` |
| Discard what was said (trash button) | `voice.cancel()` |
| Continuous conversation: open mic, sent when the user stops talking, talking over the bot interrupts it | `voice({ mode: 'hands-free', endOfTurn?: httpEndOfTurn({ url }) })`, then `voice.listen()` (details: `handsforbots-conversation` skill) |
| Hands-free "send now" / "trash" | `voice.endTurn()` / `voice.discardTurn()` |
| Draw the conversation state | `getState().phase` (`listening`, `userSpeaking`, `waitingEndOfTurn` from `pauseSince` until `endOfTurnAt`, earlier possible while `endOfTurnCheckAt` is set, `botSpeaking`), `interrupted` |
| Live transcript | `getState().partial` (in hold-to-talk: everything said so far) |
| Noisy rooms: check before hands-free, fall back to push-to-talk | `voice({ mode: 'hands-free', noise: true })`; state `checkingNoise`, `noise`, `noiseFallback` (details: `handsforbots-conversation` skill) |
| TV or people nearby interrupting the bot | `voice({ mode: 'hands-free', levelGate: true })`; state `userLevelDb`, `voice.decision` `reason: 'background'` |

- Show the microphone only when `getState().supported.stt` is true. `webSpeechSTT` is unsupported outside a secure context (plain `http`), so there is no need to check `isSecureContext` to decide that.
- Pick the help text from `getState().error?.code`: `not-allowed` means the microphone was denied (site permission); `service-not-allowed` means the microphone is fine but the browser's speech service is off (e.g. dictation disabled in Safari), which has different steps. Check `getState().error?.stage` first: `speak` means the bot's voice failed (`output-blocked`: tap to unlock audio; `synthesis-failed`: the reply is still in text), never the microphone. The widget shows a message per code and stage (override the texts with `strings: { micDenied, speechServiceOff, micMissing, voiceNetwork, voiceFailed, voiceOutputBlocked, voiceSpeakFailed }`, and for the noise check `noiseChecking, noiseHint, noiseTooLoud`); a custom UI must do it itself. Voice errors also reach `h4b.on('error', ({ error, source }) => …)` with `source: 'voice'` (or `voice:tts:<provider>` while speaking). Debug a silent voice with `h4b.on('voice.speech', …)`: a `start` with no `end` or `error` means the voice went silent.
- Put a cloud provider after `webSpeechSTT()` when dictation being off should not stop the user: `service-not-allowed`, `network`, `audio-capture` and `not-supported` fall back to the next provider; `not-allowed` does not.
- An end-of-turn model is optional and costs per pause (the remote ones); without it, silence decides (`turn.silence`). Audio models need `websocketSTT`, `whisperSTT` (from `@handsforbots/voice-models`), or `httpSTT` with a `vad`; with `webSpeechSTT` use a text model. An echo filter (`echo`, default `textEchoFilter()`, `false` to turn off) keeps the bot from hearing itself through the speakers. Debug interruptions, echo and turn ends with `h4b.on('voice.decision', …)`.
- Gate heavy local models by device capability using `readDeviceCapabilities` + `selectByDevice` (from `@handsforbots/core` or `@handsforbots/voice`), and free RAM dynamically with `idleUnloadMs`, `voice.unload('all' | 'stt' | 'tts' | 'align' | name)`, or `voice.setProviders({ stt?, tts?, align? })`.
- Message size limits are the app's job, not the plugin's: watch `partial.length` and call `voice.stop()` at your backend's limit.
- On Android, `webSpeechSTT()` listens one utterance per session and restarts while the user holds (Chrome repeats words in its continuous mode). Test hold-to-talk on a real Android device; `webSpeechSTT({ continuous: true })` restores the browser's continuous mode.

Provider options: `docs/en-us/plugins.md#voice`.

## Greeting

`widget({ greeting })` shows and records a greeting when the conversation has no messages as the widget mounts. A string is one message; an array is several messages in order. `{ random: [option, ...] }` draws one option per new conversation, where an option is a string or an array of messages, and skips the option shown last in that browser (index in `localStorage`, key `h4b-widget-greeting`). For your own UI, `pickGreeting(greeting, previous?, random?)` from `@handsforbots/widget` returns `{ lines, index?, attributes? }`.

## A/B tests (experiments)

Docs: `docs/en-us/experiments.md`, ADR 0017.

- **Variant on a greeting.** An option can be `{ text, attributes }` (codes only: `{ 'greeting.kind': 'directed', 'greeting.index': 1 }`). The widget calls `h4b.setConversationAttributes(attributes)` and `h4b.expose(experiment ?? 'greeting', attributes)` before showing it. With `pickGreeting` in your own UI, you call both yourself.
- **Conversation attributes.** Keys are lowercase; values are numbers, booleans or codes `[A-Za-z0-9_.:-]{1,64}` with no spaces; at most 16. Invalid ones are dropped with an `error` event (`source: 'conversation.attributes'`). They are stored, restored and reset with the conversation. Never put the visitor's text in them.
- **Exposures.** `h4b.expose(name, attributes?)` keeps the exposure in memory (`h4b.exposures`, never stored). `observability` records it even if `analytics` is granted later in the page (`late: true`).
- **What observability does with them.** Attributes go on every span; `getTraceHeaders()` adds a W3C `baggage` header (pass it to the transport's `headers`). The counters are `h4b_experiment_exposed_total` and `h4b_conversation_engaged_total`, never sampled.
- **Backend.** `readConversationAttributes(req.headers, { allow: { 'greeting.kind': 'string', 'greeting.index': 'number' } })` from `@handsforbots/observability/server`. Keep the allow list tight.
- **Draw for other tests.** Use `pickVariant(variants, previous?)` from `@handsforbots/core`. The analysis (queries, statistics) stays in the app.

## Cues (mood, scenery, urgency…)

Docs: `docs/en-us/plugins.md#cues`, ADR 0018. Use `@handsforbots/cues` when the page should react to the conversation with something other than text: a character's mood, the scenery, a highlight for urgency, a stricter mode.

- **Declare channels with closed lists.** `cues({ channels: { tone: { values: [...], default: 'neutral' } } })`. Values are codes (`[A-Za-z0-9_.:-]{1,64}`, so `sem-graça` becomes `sem-graca`); labels and drawings stay in the app. Invalid values become the `default` with an `error` (`source: 'cues'`).
- **Pick one input.** A backend that streams events sends `ui.effect` named `cues` (`{ tone: 'curious' }`); one that only uses tool calling gets the `set_cues` action (one `enum` per channel). Client `rules` tie values to sources (`urlPrefix`, `trail`, `taxonomy` through `classify`), actions, errors or the text. Backend beats rules; rules beat the default.
- **Repetition.** `repeat: { confused: { levels: [2, 4] } }` raises the level as the value repeats in a row; `{ max: 1, by: 'count', then: 'serious' }` lets a value apply once per conversation. This only changes what the page shows: turn on `report: true` so the backend gets `cues.state` and words its reply to match.
- **Backend.** Read the reported state with `readCuesState(input.context, { tone: [...] })` from `@handsforbots/cues/server` (AG-UI context, HTTP context object or signals). It drops unknown channels and values and out-of-range numbers. It is client data: fine for wording, not for enforcing a rule.
- **With voice.** By default (`sync: 'speech'`) a spoken reply's cues show when the voice starts speaking it, not when the text arrives; no delay to tune. `sync: 'arrival'` shows them at once.
- **Reacting.** CSS on `<h4b-chat data-cue-tone="…" data-cue-tone-level="…">`, or `useStore(h4b.get('cues'))` / the `cue.changed` and `cue.repeat` events. Each reply stores its cues, so reloads and other tabs show the same state.

## Focusing the text field

Two switches, each one on or off: focus when the screen loads, and focus when the user clicks a plain spot (message text, empty space, the page around the field). Clicks on buttons, links, other fields and text selections keep their own behavior. Turning a switch off leaves the caret where it is. A phone may ignore the load focus until the first tap.

- Widget composer: `widget({ autofocus: { onLoad: true, onClick: false } })`. `autofocus: true` is the load switch. It focuses when the window opens, including a page that loads already open. A click does not open a closed window.
- Plain JS, your own field: `<input data-h4b-text>` and `bindTextFocus({ onLoad, onClick, input?, within? })` from `@handsforbots/widget`. `input` is the element, a CSS selector, or a getter. With `input` omitted, the first `[data-h4b-text]` is the field. The returned function removes the listener. `within` limits the clicks; the default is the document.
- React: `useTextFocus(ref, { onLoad, onClick })` from `@handsforbots/react`. The ref names the field. The `autoFocus` prop is the load switch for a choice that stays fixed; the hook follows the switch when it changes.
- Vue: `v-text-focus="{ onLoad, onClick }"` (registered by `h4bVue`; `vTextFocus` is the same directive) or `useTextFocus(ref, options)` from `@handsforbots/vue`. `v-text-focus="true"` is the load switch. The `autofocus` attribute is that load switch applied once.

## Writing a plugin

`definePlugin({ name, inject?, provides?, config?, apply(ctx, config) })`. Register everything through `ctx` (`registerAction`, `on`, `intercept`, `provide`, `addMatcher`, `capture`, `effect`, `onDispose`) so it is undone on dispose. Don't import other plugins at runtime: `ctx.get('voice')` and react to `service.provided` / `service.removed`. Extend `Services`, `Events` and `Hooks` with declaration merging for types. Full guide: `docs/en-us/writing-plugins.md`.

## Checklist before finishing

- [ ] No API keys in the browser (`openAICompatible` with `apiKey` only for localhost development).
- [ ] Every action has a model-oriented description, a schema, a small JSON result and the narrowest `exposeTo` that works; destructive ones have a `confirm` service.
- [ ] Screen state the model needs goes as context signals, not as fake user messages.
- [ ] `await h4b.start()` before relying on restored history; `h4b.stop()` on teardown (SPAs, tests).
- [ ] Memory, storage, retention and tabs chosen on purpose (skill `handsforbots-persistence`).
- [ ] If the site has a consent tool: `createH4B({ consent })` wired to it (skill `handsforbots-consent`).
- [ ] If the backend sends sources: markers removed before sending (`inlineCitations`; pass `pattern` with the shape of your ids so made-up or broken markers such as `[c9]` and `[c-]` are removed too, and count them with `onDropped`), URLs absolute http(s) or `#anchors` only (relative paths are dropped), titles and excerpts rendered as text.
- [ ] If using inline actions in speech (`@handsforbots/inline-actions`): keep `allow`/`known` narrow, never rely on inline actions for `destructive` or round-trip calls (use `action.call`), and use `composeInline()` when combining with `inlineMedia` and `inlineCitations` so UTF-16 offsets stay exact.
- [ ] Tested with a scripted transport (`@handsforbots/testkit` or an inline `Transport`) and, in the browser, with a reload mid-conversation if `storage-local` is used.
