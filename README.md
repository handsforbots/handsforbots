<div align="center"><img src="./docs/hands-for-bots-cover.png" alt="[•_•] Hands for Bots" style="max-width: 100%;width: 700px;margin: auto;display: block;"></div>

<div align="right">

[![pt-BR](https://img.shields.io/badge/pt-BR-white)](./docs/pt-br/README.md)
[![en-US](https://img.shields.io/badge/en-US-white)](./README.md)

</div>

<div align="center">

![Hands for Bots](https://img.shields.io/badge/[•__•]-Hands_for_Bots-purple?style=social) &nbsp; ![Collaborative GUI](https://img.shields.io/badge/🖐-Collaborative_GUI-purple?style=social) &nbsp; ![Multimodal](https://img.shields.io/badge/🎙-Multimodal-purple?style=social)

[![TypeScript](https://img.shields.io/badge/typescript-%23007ACC.svg?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org) &nbsp; [![MIT License](https://img.shields.io/badge/license-MIT-green?style=for-the-badge&color=%23750014)](./LICENSE.md) &nbsp; [![GitHub Repo](https://img.shields.io/badge/github-%23323330.svg?style=for-the-badge&logo=github&logoColor=%23FFFFFF)](https://github.com/handsforbots/handsforbots)

</div>

**Hands for Bots** gives assistants hands: a headless, plugin-based layer between people, your GUI and any agent.

- **Any input becomes a signal**: keyboard, voice (browser or cloud), photos, video frames, files, sensors, GUI events.
- **Any backend answers with messages and/or stimuli for the UI**: AG-UI, CopilotKit, Rasa, your own HTTP API, OpenAI-compatible LLMs.
- **Your GUI's actions are declared once** and become available to the in-app assistant (tool calls), to the user as instant commands (no LLM round trip, still in history) and to browser agents (WebMCP), under the same validation, confirmation and origin rules.

It is not a chat window. Use the ready-made `<h4b-chat>` widget, your own components (React and Vue bindings included) or CopilotKit's chat, and keep the collaboration on the page itself: guided tours, highlights, filters, galleries.

```ts
import { createH4B } from '@handsforbots/core'
import { agui } from '@handsforbots/transport-agui'
import { voice, webSpeechSTT, webSpeechTTS } from '@handsforbots/voice'
import { menu } from '@handsforbots/menu'
import { widget } from '@handsforbots/widget'

const h4b = createH4B({
  plugins: [
    agui({ url: '/api/agent' }),
    voice({ stt: webSpeechSTT(), tts: webSpeechTTS(), language: 'en-US' }),
    menu({ commands: [{ action: 'filter_orders', label: 'Late orders', slash: 'late', args: { status: 'late' } }] }),
    widget({ botName: 'Assistant' }),
  ],
  actions: [{ name: 'filter_orders', description: 'Filters orders by status', handler: ({ status }) => table.filter(status) }],
})
await h4b.start()
```

## Install

```bash
npm install @handsforbots/core@alpha @handsforbots/transport-agui@alpha @handsforbots/widget@alpha
```

Add only the packages your interface uses: [Packages](./docs/en-us/packages.md) says what each one does, what it needs and what it works with.

### What you can add

Beyond the kernel, a transport and a UI, each capability is its own package:

| To… | Packages | What they bring |
|---|---|---|
| Talk and listen | [`voice`](https://www.npmjs.com/package/@handsforbots/voice) · [`voice-models`](https://www.npmjs.com/package/@handsforbots/voice-models) · [`voice-effects`](https://www.npmjs.com/package/@handsforbots/voice-effects) · [`captions`](https://www.npmjs.com/package/@handsforbots/captions) | speech in and out, hands-free, barge-in; neural voices in the page; voice effects; word-by-word captions |
| Run commands without the LLM | [`menu`](https://www.npmjs.com/package/@handsforbots/menu) · [`keyboard`](https://www.npmjs.com/package/@handsforbots/keyboard) | slash commands, phrases, shortcuts, push-to-talk, palette |
| Show and guide on the page | [`guided`](https://www.npmjs.com/package/@handsforbots/guided) · [`cues`](https://www.npmjs.com/package/@handsforbots/cues) · [`inline-actions`](https://www.npmjs.com/package/@handsforbots/inline-actions) | tours, highlights, sections, galleries; tone and scene states; fire-and-forget inline actions synced to speech |
| Take in more than text | [`inputs`](https://www.npmjs.com/package/@handsforbots/inputs) | camera, files, GUI events, idle, sensors |
| Open the page to other agents and apps | [`expose-webmcp`](https://www.npmjs.com/package/@handsforbots/expose-webmcp) · [`mcp-apps`](https://www.npmjs.com/package/@handsforbots/mcp-apps) · [`a2ui`](https://www.npmjs.com/package/@handsforbots/a2ui) | browser agents (WebMCP), MCP Apps in sandboxed iframes, headless A2UI surfaces |
| Remember and continue | [`memory`](https://www.npmjs.com/package/@handsforbots/memory) · [`storage-local`](https://www.npmjs.com/package/@handsforbots/storage-local) · [`storage-backend`](https://www.npmjs.com/package/@handsforbots/storage-backend) · [`tab-sync`](https://www.npmjs.com/package/@handsforbots/tab-sync) · [`conversation-state`](https://www.npmjs.com/package/@handsforbots/conversation-state) | what is sent and kept, encrypted browser or server storage, tabs, explicit conversation state |
| Respect privacy | [`consent`](https://www.npmjs.com/package/@handsforbots/consent) | consent rules per law and region, erasure, anonymization |
| Measure | [`observability`](https://www.npmjs.com/package/@handsforbots/observability) · [`semantic-event-observability`](https://www.npmjs.com/package/@handsforbots/semantic-event-observability) | semantic logs, metrics and traces (Grafana, OTel, Langfuse, LangSmith) |
| Test | [`testkit`](https://www.npmjs.com/package/@handsforbots/testkit) | scripted transports, transport conformance |

### Agent skills

Coding agents integrate H4B better with its [skills](./skills/README.md). In Claude Code:

```
/plugin marketplace add handsforbots/handsforbots
/plugin install handsforbots@handsforbots
```

## Documentation

- [Getting started](./docs/en-us/getting-started.md)
- [Concepts](./docs/en-us/concepts.md): signals, turns, stimuli, routes, sync/async
- [Ecosystem: A2UI, MCP Apps, AG-UI and CopilotKit](./docs/en-us/ecosystem.md): boundaries, combinations and when to use each piece
- [Packages](./docs/en-us/packages.md): what each package is for, what it needs, what it works with
- [Plugins](./docs/en-us/plugins.md): every package and its options
- [Writing plugins](./docs/en-us/writing-plugins.md)
- [History](./docs/en-us/history.md): reading it, recording GUI decisions, timelines
- [Interruption and voice conversation](./docs/en-us/conversation.md): messages sent while the assistant answers, stop buttons, open-microphone conversation, end-of-turn models, barge-in
- [Sources and citations](./docs/en-us/sources.md): sources in assistant messages, citations as spans of the text, transports, widget references and lists, grouping sections of one article, safe URLs
- [Inline actions in speech](./docs/en-us/inline-actions.md): fire-and-forget commands embedded in streamed text (`[[...]]`), synced word-by-word with voice and captions, legacy chatbot extraction, channel comparison and composition patterns
- [Speech synthesis and voice effects](./docs/en-us/speech.md): the browser voice, a backend or models in the page (Piper, Kokoro, transformers.js), when models download and who speaks meanwhile, effects as JSON, presets, SSML and FFmpeg export, word-by-word captions
- [Persistence, memory and privacy](./docs/en-us/persistence.md): what is sent, kept and stored, encryption, retention, tabs
- [Explicit conversation state](./docs/en-us/conversation-state.md): a small, auditable record of topic, goal, entities, decisions, sourced facts and pending items, with checks against invented facts
- [Outside the browser](./docs/en-us/outside-the-browser.md): React Native and Node, runtime requirements, commands without a conversation backend (`unmatched: 'drop'`) and sentences with values (`slots`, per-screen sets)
- [Experiments and conversation attributes](./docs/en-us/experiments.md): A/B tests, codes attached to a conversation, exposures, counters, W3C `baggage` to the backend
- [Consent](./docs/en-us/consent.md): working with your consent tool, rule sets per legislation and region, erasing on revoke, anonymization for human review
- [Security](./docs/en-us/security.md)
- [Development](./docs/en-us/development.md)
- [Migrating from v1](./docs/en-us/migrating-from-v1.md)
- [References](./docs/en-us/references.md): libraries, services and papers behind the decisions
- [Third-party projects](./NOTICE.md): packages and licenses
- [Roadmap](./ROADMAP.md) (architecture, decisions, status; Portuguese)

## Examples

- [`examples/react-agui`](./examples/react-agui/README.md): React dashboard where the assistant works on the GUI through AG-UI, with direct commands, voice, keyboard shortcuts and WebMCP. Runs with a built-in mock agent: `pnpm install && pnpm --filter @handsforbots/example-react-agui dev`.
- [`examples/voice-lab`](./examples/voice-lab/README.md): speech synthesis lab: engines, model sources, loading policies and an effects editor with SSML and FFmpeg export: `pnpm --filter @handsforbots/example-voice-lab dev`.
- [`examples/vite`](./examples/README.md): Rasa + `<h4b-chat>` widget + guided tours + observability (Docker).

## Acknowledgment

Grateful for the authors of [these third-party projects](./NOTICE.md).
