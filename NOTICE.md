## Third-party projects

Every third-party package that Hands for Bots v2 ships, depends on, integrates with or uses to build, test and demo itself. Specifications, papers, laws and design inspirations are in [References](./docs/en-us/references.md).

`test/third-party.test.ts` fails when a `package.json` in `packages/` or `examples/` lists a package that is not in this file (and in [`docs/pt-br/NOTICE.md`](./docs/pt-br/NOTICE.md)).

### Code included in this repository

| Project | Where | License |
|---------|-------|---------|
| [Standard Schema](https://standardschema.dev) v1 type definitions | `packages/core/src/standard-schema.ts`, copied as the spec recommends | MIT |
| [Rasa financial-demo](https://github.com/RasaHQ/financial-demo) | `examples/rasa`, adapted (its own `LICENSE` is kept there) | Apache-2.0 |

No other third-party code is bundled in the published packages.

### Runtime dependencies

| Project | Use | License |
|---------|-----|---------|
| [AG-UI](https://github.com/ag-ui-protocol/ag-ui) (`@ag-ui/core`) | Protocol types and event schemas for `transport-agui` | MIT |
| [A2UI](https://github.com/google/A2UI) (`@a2ui/web_core`) | A2UI 1.0 protocol parser and reactive surface/data model engine in `@handsforbots/a2ui` | Apache-2.0 |

### Optional peers and integrations

Installed by the host app only when it uses the matching package or provider.

| Project | Use | License |
|---------|-----|---------|
| [React](https://react.dev) (`react`) | Peer of `@handsforbots/react`, `copilotkit`, `assistant-ui` | MIT |
| [Vue](https://vuejs.org) (`vue`) | Peer of `@handsforbots/vue` | MIT |
| [CopilotKit](https://github.com/CopilotKit/CopilotKit) (`@copilotkit/react-core`) | Peer of `@handsforbots/copilotkit` | MIT |
| [assistant-ui](https://github.com/assistant-ui/assistant-ui) (`@assistant-ui/react`) | Peer of `@handsforbots/assistant-ui` | MIT |
| [ONNX Runtime Web](https://onnxruntime.ai) (`onnxruntime-web`) | Runs ONNX models in `voice-models` (`piperTTS`, `kokoroTTS`, `sileroVad`), passed by the host; `examples/voice-lab` | MIT |
| [transformers.js](https://huggingface.co/docs/transformers.js) (`@huggingface/transformers`) | Speech pipelines adapted by `transformersTTS`, `whisperSTT`, and `whisperAligner`, passed by the host | Apache-2.0 |
| [Silero VAD](https://github.com/snakers4/silero-vad) | Optional VAD v5 ONNX model loaded at runtime by the host in `voice-models` (`sileroVad`), not bundled | MIT |
| [piper-wasm](https://github.com/diffusion-studio/piper-wasm) (`@diffusionstudio/piper-wasm`) | WebAssembly build of [piper-phonemize](https://github.com/rhasspy/piper-phonemize) and [espeak-ng](https://github.com/espeak-ng/espeak-ng) used by `espeakPhonemizer`, passed by the host; `examples/voice-lab` | The package declares MIT, but it compiles espeak-ng, which is GPL-3.0. H4B does not ship it: the app that loads it takes on the GPL terms |
| [Piper voices](https://huggingface.co/rhasspy/piper-voices), [Kokoro 82M](https://huggingface.co/hexgrad/Kokoro-82M) | Speech models downloaded at runtime by `voice-models`, not bundled | Per voice (see each model card) / Apache-2.0 |
| [OpenTelemetry](https://opentelemetry.io) (`@opentelemetry/api`) | Optional exporter of `semantic-event-observability` | Apache-2.0 |
| [Grafana Faro](https://grafana.com/oss/faro/) (`@grafana/faro-web-sdk`) | Optional exporter of `semantic-event-observability` | Apache-2.0 |
| [Langfuse](https://langfuse.com) (`@langfuse/tracing`) | Optional exporter of `semantic-event-observability` | MIT |
| [LangSmith](https://smith.langchain.com) (`langsmith`) | Optional exporter of `semantic-event-observability` | MIT |
| [web-vitals](https://github.com/GoogleChrome/web-vitals) (`web-vitals`) | Optional metrics of `semantic-event-observability` | Apache-2.0 |
| [Vitest](https://vitest.dev) (`vitest`) | Peer of `@handsforbots/testkit` | MIT |

### Development, tests and demos

| Project | Use | License |
|---------|-----|---------|
| [TypeScript](https://www.typescriptlang.org) (`typescript`) | Build and typecheck | Apache-2.0 |
| [DefinitelyTyped](https://github.com/DefinitelyTyped/DefinitelyTyped) (`@types/*`) | Type definitions | MIT |
| [Vitest](https://vitest.dev) (`vitest`) | Tests | MIT |
| [jsdom](https://github.com/jsdom/jsdom) (`jsdom`) | DOM in tests | MIT |
| [Playwright](https://playwright.dev) (`playwright`) · [Vitest browser mode](https://vitest.dev/guide/browser/) (`@vitest/browser-playwright`) | Real-Chromium tests (`*.browser.test.ts`, `pnpm test:browser`): XSS canaries and the MCP App sandbox | Apache-2.0 · MIT |
| [fast-check](https://fast-check.dev) (`fast-check`) | Property-based XSS tests of the widget's Markdown | MIT |
| [Testing Library](https://testing-library.com) (`@testing-library/react`) | React tests | MIT |
| [Zod](https://zod.dev) (`zod`) | Schemas in tests and examples | MIT |
| [Ajv](https://ajv.js.org) (`ajv`) | Checks in tests that `conversationStateSchema` is valid JSON Schema and accepts and rejects the right ops | MIT |
| [React DOM](https://react.dev) (`react-dom`) | React tests and `examples/react-agui` | MIT |
| [AG-UI](https://github.com/ag-ui-protocol/ag-ui) (`@ag-ui/client`, `@ag-ui/encoder`) | `transport-agui` tests and the mock agent of `examples/react-agui` | MIT |
| [Vercel AI SDK](https://ai-sdk.dev) (`ai`) | `transport-ai-sdk` tests against the real `streamText` | Apache-2.0 |
| [RxJS](https://rxjs.dev) (`rxjs`) | `copilotkit` tests | Apache-2.0 |
| [Vite](https://vitejs.dev) (`vite`, `@vitejs/plugin-react`) | Example dev servers | MIT |
| [OpenTelemetry JS](https://github.com/open-telemetry/opentelemetry-js) (`@opentelemetry/context-zone`, `@opentelemetry/exporter-metrics-otlp-http`, `@opentelemetry/exporter-trace-otlp-http`, `@opentelemetry/instrumentation`, `@opentelemetry/instrumentation-fetch`, `@opentelemetry/resources`, `@opentelemetry/sdk-metrics`, `@opentelemetry/sdk-trace-base`, `@opentelemetry/sdk-trace-web`, `@opentelemetry/semantic-conventions`) | Observability in `examples/vite` | Apache-2.0 |
| [Rasa](https://rasa.com) 3.6 | Demo assistant (`examples/rasa`, Python dependencies in its `requirements*.txt`) | Apache-2.0 |
| [Duckling](https://github.com/facebook/duckling) (`rasa/duckling` image), [nginx](https://nginx.org) | Containers of `examples/docker-compose.yml` | BSD-3-Clause / BSD-2-Clause |

v1 bundled web-storage, EasySpeech, vosk-browser, Marked and others; they were removed with v1 (see the `v1-final` git tag).
