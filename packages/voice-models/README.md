# @handsforbots/voice-models

Add-on. Neural speech models in the browser for @handsforbots/voice: Piper, Kokoro, transformers.js, Whisper STT, Silero VAD and word alignment, downloaded with progress and cached.

Includes `piperTTS`, `kokoroTTS`, `transformersTTS`, `workerTTS` + `serveTTS`, `whisperSTT`, `sileroVad` + `sileroVadModel()`, `whisperAligner`, `espeakPhonemizer`, mirror probing (`endpoints`/`mirrors`, `sourceUrls`, `orderModelSources`), exact `bytes` + SHA-256 verification in `fetchModel`, and `unload()` / `idleUnloadMs` on all model-backed providers.

Part of [Hands for Bots](https://github.com/handsforbots/handsforbots), a headless multimodal and action layer between users, GUIs and agents.

## Install

```bash
npm install @handsforbots/voice-models@alpha @handsforbots/core@alpha @handsforbots/voice@alpha
```

## Documentation

- [This package](https://github.com/handsforbots/handsforbots/blob/main/docs/en-us/plugins.md#voice-models)
- [Getting started](https://github.com/handsforbots/handsforbots/blob/main/docs/en-us/getting-started.md)
- [Documentação em português](https://github.com/handsforbots/handsforbots/blob/main/docs/pt-br/README.md)

## License

MIT
