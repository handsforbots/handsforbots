# @handsforbots/voice

Plugin. Voice for Hands for Bots: pluggable speech-to-text and text-to-speech (browser or cloud), push-to-talk, hands-free and barge-in.

Includes `webSpeechSTT`, `webSpeechTTS`, `httpSTT` (with optional `vad`, `format: 'wav'`, `deviceId`), `httpTTS` (with optional PCM16 `stream`), `websocketSTT`, pluggable VAD contracts (`VoiceActivityDetector`, `VadSession`, `VadSpeechSegment`), `openMicrophone`, `resampleToWav`, `webAudioPlayer().playStream()`, dynamic `unload()` / `setProviders()`, and device capability re-exports (`readDeviceCapabilities`, `selectByDevice`).

Part of [Hands for Bots](https://github.com/handsforbots/handsforbots), a headless multimodal and action layer between users, GUIs and agents.

## Install

```bash
npm install @handsforbots/voice@alpha @handsforbots/core@alpha
```

## Documentation

- [This package](https://github.com/handsforbots/handsforbots/blob/main/docs/en-us/plugins.md#voice)
- [Getting started](https://github.com/handsforbots/handsforbots/blob/main/docs/en-us/getting-started.md)
- [Documentação em português](https://github.com/handsforbots/handsforbots/blob/main/docs/pt-br/README.md)

## License

MIT
