# Hands for Bots v2 packages

| Package | What it does |
|---------|--------------|
| [`@handsforbots/core`](./core) | Headless kernel: plugins, signals → turns → stimuli, router (direct / capture / transport / agent / push), actions with confirmation and origin policies, interceptors, shared state, storage, conversation attributes, experiment exposures, and device capabilities (`readDeviceCapabilities`, `selectByDevice`) |
| [`@handsforbots/transport-agui`](./transport-agui) | AG-UI transport (HTTP + SSE, or any AG-UI agent) |
| [`@handsforbots/transport-rasa`](./transport-rasa) | Rasa REST channel; `custom.h4b` drives GUI actions |
| [`@handsforbots/transport-http`](./transport-http) | Generic HTTP turns (sessions, SSE, tool calls) + `universalLLM` and `openAICompatible` presets |
| [`@handsforbots/transport-ai-sdk`](./transport-ai-sdk) | Vercel AI SDK UI message stream (tested against real `streamText`) |
| [`@handsforbots/widget`](./widget) | `<h4b-chat>` Web Component: layouts, themes, rich content, voice/attach/camera controls, composer focus, greetings with A/B variants |
| [`@handsforbots/react`](./react) | React bindings: provider, store hooks, `useAction`, `useContextSignal`, `useStore`, `useTextFocus` |
| [`@handsforbots/vue`](./vue) | Vue composables: `h4bVue` plugin, store refs, `useAction`, `useContextSignal`, `useService`, `useStore`, `useTextFocus`, `v-text-focus` |
| [`@handsforbots/copilotkit`](./copilotkit) | CopilotKit bridge: actions as frontend tools, context, input through the CopilotKit agent |
| [`@handsforbots/assistant-ui`](./assistant-ui) | assistant-ui runtime backed by H4B |
| [`@handsforbots/menu`](./menu) | Direct commands without the LLM: slash, patterns, fuzzy phrases, suggestions |
| [`@handsforbots/voice`](./voice) | Speech in and out with pluggable providers (browser, HTTP with VAD/WAV/PCM16 streaming, WebSocket), push-to-talk, hands-free, barge-in, pluggable VAD, and dynamic `unload()` / `setProviders()` |
| [`@handsforbots/voice-models`](./voice-models) | Neural speech in the page (Piper, Kokoro, transformers.js, `whisperSTT`, `sileroVad`, `whisperAligner`); models from Hugging Face, mirror lists (`endpoints`/`mirrors`), any URL or local bytes, verified by `bytes` + SHA-256, cached, with `unload()` / `idleUnloadMs` |
| [`@handsforbots/voice-effects`](./voice-effects) | Effects for synthesized speech as JSON (Web Audio terms), presets, offline rendering, SSML and FFmpeg export |
| [`@handsforbots/keyboard`](./keyboard) | Shortcuts: hold-to-talk, interrupt, command palette |
| [`@handsforbots/inputs`](./inputs) | Camera (photos, video frames), files, GUI events (Poke successor), sensors |
| [`@handsforbots/guided`](./guided) | Guided tours, highlights, `show_section`, `image_gallery` |
| [`@handsforbots/expose-webmcp`](./expose-webmcp) | Publishes actions to browser agents through WebMCP |
| [`@handsforbots/mcp-apps`](./mcp-apps) | Hosts MCP Apps (`ui://`) in sandboxed iframes, bridging their tool calls to actions |
| [`@handsforbots/captions`](./captions) | Word-by-word captions of the bot's speech (spoken, current with progress, upcoming) from the voice's word timings, for the widget or your own UI |
| [`@handsforbots/a2ui`](./a2ui) | Headless A2UI 1.0 surface host over `@a2ui/web_core`, leaving presentation to the host app |
| [`@handsforbots/cues`](./cues) | Cues: closed-vocabulary presentation categories (mood, scenery, urgency…) from the backend, an action or content rules, with repetition counts and policies |
| [`@handsforbots/inline-actions`](./inline-actions) | Inline actions in speech: fire-and-forget commands embedded in streamed text (`[[...]]`), validated through `ActionRegistry`, synced word-by-word with `voice` and `captions`, with optional client-side extraction for legacy text-only bots |
| [`@handsforbots/conversation-state`](./conversation-state) | Explicit conversation state: topic, goal, entities, decisions, sourced facts and pending items, changed only by checked operations and sent with every request; `/server` reads it on the backend |
| [`@handsforbots/memory`](./memory) | Memory policy: turns sent and kept, compaction (mounted by default) |
| [`@handsforbots/storage-local`](./storage-local) | Conversation persistence in the browser, encrypted with a key that expires |
| [`@handsforbots/storage-backend`](./storage-backend) | Conversation persistence on your server |
| [`@handsforbots/tab-sync`](./tab-sync) | Tabs share the conversation, hear about each other's actions, or stay isolated |
| [`@handsforbots/consent`](./consent) | Consent rule sets per legislation (JSON/YAML), region helpers, anonymization of what is stored |
| [`@handsforbots/observability`](./observability) | Turns, routes, actions and signals as semantic telemetry; conversation attributes on spans and as `baggage`, experiment counters; `/server` reads the attributes on the backend |
| [`@handsforbots/testkit`](./testkit) | Test helpers and the transport conformance suite |
| [`@handsforbots/semantic-event-observability`](./semantic-event-observability) | The underlying observability library (Grafana, OTel, Langfuse, LangSmith) |

```ts
import { createH4B } from '@handsforbots/core'
import { agui } from '@handsforbots/transport-agui'
import { menu } from '@handsforbots/menu'
import { voice, webSpeechSTT, webSpeechTTS } from '@handsforbots/voice'

const h4b = createH4B({
  plugins: [agui({ url: '/api/agent' }), menu({ commands }), voice({ stt: webSpeechSTT(), tts: webSpeechTTS() })],
  actions: [{ name: 'filter_orders', description: 'Filter orders', handler: ({ status }) => store.filter(status) }],
})
await h4b.start()
const { messages } = await h4b.ask('show late orders')
```

Development, from the repository root:

```bash
pnpm install
pnpm test          # all packages
pnpm typecheck
pnpm --filter @handsforbots/example-react-agui dev
```

Docs: [docs/en-us](../docs/en-us/getting-started.md) · [docs/pt-br](../docs/pt-br/getting-started.md). Architecture and plan: [ROADMAP.md](../ROADMAP.md). Examples: [react-agui](../examples/react-agui), [vite (Rasa)](../examples/README.md).

Choosing packages, what each needs and what it works with: [docs/en-us/packages.md](../docs/en-us/packages.md) · [docs/pt-br/packages.md](../docs/pt-br/packages.md).
