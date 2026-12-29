---
name: handsforbots-speech
description: Make a Hands for Bots v2 (H4B) assistant speak with the right voice - the browser's speechSynthesis, a backend TTS through httpTTS, or a neural model in the page with @handsforbots/voice-models (Piper, Kokoro, transformers.js; files from Hugging Face, a URL, a folder or a Blob, downloaded with progress and cached) - decide when models download and who speaks meanwhile (load.start, load.whileLoading, loadSpeech, ttsStatus), and shape the voice with @handsforbots/voice-effects (JSON effect chains in Web Audio terms, presets such as radio, robot or telephone, prosody, custom effects, offline render, SSML and FFmpeg export). Use when code calls voice({ tts }), piperTTS, kokoroTTS, transformersTTS, workerTTS, serveTTS, espeakPhonemizer, voiceEffects, toSSML or toFFmpeg, when the user wants a better, offline, cheaper or stylized bot voice, a download progress bar for a voice model, a page that freezes while the bot speaks, or voice effects, or captions that follow the bot's speech word by word (@handsforbots/captions, voice.word, getSpeechPosition, word timings from a backend as JSON or WebVTT, speechSynthesis boundary events, Piper/Kokoro phoneme durations, whisperAligner measuring any audio in the page).
---

# Hands for Bots v2 — speech synthesis and voice effects

Full guide: `docs/en-us/speech.md` (`docs/pt-br/speech.md`) in https://github.com/handsforbots/handsforbots. Decisions: `docs/adr/0013-sintese-de-voz-e-efeitos.md`, `docs/adr/0020-legendas-palavra-por-palavra.md` (captions), `docs/adr/0023-modelos-locais-capacidades-e-voz.md` (capabilities, unloading, Silero VAD, Whisper STT, PCM16 streaming, mirrors). Sources and measured numbers: `docs/en-us/references.md#speech-synthesis-and-effects`. When the project's code disagrees with this file, trust the code (`packages/voice/src/voice.ts`, `packages/voice-models/src`, `packages/voice-effects/src`). Interruption, barge-in and the echo filter are in the `handsforbots-conversation` skill.

## Pick the engine

| The user wants | Use |
|---|---|
| Free, zero download, any voice is fine | `webSpeechTTS()` |
| The best quality, a server is fine | `httpTTS({ url: '/api/tts', prosody: true })`; the server calls OpenAI / Azure / Google / Polly / ElevenLabs and returns audio. Keys stay on the server |
| Audio must not leave the device, or the same voice on every OS | `piperTTS` (light, fast) or `kokoroTTS` (more natural, heavy) from `@handsforbots/voice-models` |
| A model already wrapped by transformers.js | `transformersTTS({ name, pipeline })` |

Always keep `webSpeechTTS()` last in the list as the fallback while a model downloads: `tts: [model, webSpeechTTS()]`.

```ts
import { espeakPhonemizer, piperTTS, piperVoice } from '@handsforbots/voice-models'

const phonemizer = espeakPhonemizer({ module: () => import('./vendor/piper_phonemize.js'), wasm: '/vendor/piper_phonemize.wasm', data: '/vendor/piper_phonemize.data' })
const piper = piperTTS({ ...piperVoice('en_US-lessac-medium'), phonemizer, runtime: () => import('onnxruntime-web/wasm') })
voice({ tts: [piper, webSpeechTTS()], load: { start: 'idle', whileLoading: 'fallback' } })
```

Facts to rely on:

- The app passes the ONNX runtime (`runtime`: the module or a loader) and the phonemizer build. The packages do not depend on `onnxruntime-web` and **do not ship espeak-ng (GPL-3.0)**. Tell the user about the GPL before they ship `espeakPhonemizer`; `@diffusionstudio/piper-wasm` is one build (17 MB data file with every language). Any `Phonemizer` (`phonemize(text, language) → string[]`) can replace it.
- `piperVoice(id)` and `kokoroModel({ dtype, voices })` build Hugging Face sources. Suggest pinning `revision` to a commit in production. Kokoro voice ids start with the language letter (`a` en-US, `b` en-GB, `e` es, `f` fr, `h` hi, `i` it, `p` pt-BR).
- `ModelSource` is a URL (same-origin folder avoids CORS), `{ url, mirrors?, bytes?, sha256? }` (pin any self-hosted URL by exact `bytes` + SHA-256), `huggingFace(repo, file, { revision, endpoint, endpoints, bytes, sha256 })` (pin `revision` to a commit, `bytes`, and `sha256` in production; `bytes` is verified before SHA-256 and a mismatch is refused; `endpoints`/`mirrors` are probed concurrently with `HEAD` via `orderModelSources`), a `Blob`, bytes, or an async function. Files go to Cache Storage `h4b-voice-models` (`cache: false` off; `clearModelCache()` erases); HTML responses (SPA 200 fallbacks), empty bodies, invalid JSON and invalid `.wasm` are refused before caching and evicted if already cached (as are models that fail to load in ONNX/WebAssembly).
- Sizes and mobile OOM risk: Piper ~15–115 MB + 17 MB espeak (~120–250 MB RAM); Kokoro ~92–326 MB (~300–600 MB RAM); `whisperSTT` tiny q8 ~40–50 MB (~150–300 MB RAM); `sileroVad` ~1.8 MB (~15–30 MB RAM). On mobile (especially iOS Safari, where `deviceMemory` is hidden), heavy WASM/ONNX sessions can trigger silent tab reloads (OOM). Gate local models with `readDeviceCapabilities` + `selectByDevice` (from `@handsforbots/core` or `@handsforbots/voice`; supports `required: true`, tiered `require` rules, and `overrides` for non-browser apps), set `idleUnloadMs` on model providers, and call `voice.unload('all' | 'stt' | 'tts' | 'align' | name)` (e.g. on `visibilitychange`) or `voice.setProviders({ stt?, tts?, align? })` to release RAM dynamically.
- Offline STT & VAD: `whisperSTT({ pipeline, vad: sileroVad({ onnx, onsetPaddingMs: 300, idleUnloadMs }), idleUnloadMs })` runs Whisper locally via transformers.js (`pt-BR` → `pt`, `language: false` for `.en` models) with `sileroVad` (or built-in RMS fallback). `httpSTT` also accepts `vad`, `format: 'wav'`, `sampleRate`, `maxDurationSeconds`, and `deviceId`.

## Run the model in a Worker

Synthesis blocks the thread it runs on (phonemizer + model). In the lab, Piper on the page froze it for ~950 ms per sentence; in a Worker the longest frame was ~33 ms. Recommend a Worker whenever the page animates (3D, canvas, CSS driven by JS) or the user types while the bot speaks.

```ts
// voice.worker.ts — the app writes it: functions (phonemizer, runtime) cannot cross to a worker
import { espeakPhonemizer, piperTTS, piperVoice, serveTTS } from '@handsforbots/voice-models'
const phonemizer = espeakPhonemizer({ module: () => import('./vendor/piper_phonemize.js'), wasm: '/vendor/piper_phonemize.wasm', data: '/vendor/piper_phonemize.data' })
serveTTS((config: { voice: string }) => piperTTS({ ...piperVoice(config.voice), phonemizer, runtime: () => import('onnxruntime-web/wasm') }))

// page
const piper = workerTTS({
  worker: () => new Worker(new URL('./voice.worker.ts', import.meta.url), { type: 'module' }),
  config: { voice: 'pt_BR-faber-medium' }, // structured-clone data only
  name: 'piper', size: 82_000_000, prosody: { rate: true },
})
voice({ tts: [piper, webSpeechTTS()] })
```

- The `new Worker(new URL(...), { type: 'module' })` line must be in the app so the bundler builds the file. Vite needs `worker: { format: 'es' }`.
- The worker starts on the first `load`/`synthesize`; `load.start` still decides when. `name` is fixed on the page (default `'worker'`). Signals are forwarded; audio is transferred without a copy.
- A worker that cannot start (no module workers: Firefox < 114, Safari < 15; missing file) makes `load` reject, so the next provider speaks. Keep `webSpeechTTS()` last.
- `piper.terminate()` stops the worker (voice turned off). Don't set `ort.env.wasm.proxy` inside the worker.
- Requests wait for the worker's `ready` and the config is sent again then (WebKit can drop messages to a loading module worker). Worker file and page must use the same `@handsforbots/voice-models` version: an older `serveTTS` never says `ready`, so requests would wait forever.
- Debugging: `voice.tts` events (`h4b.on('voice.tts', …)`, recorded by `observability` as `voice.tts.<event>`) show the model loading (`load.start`/`.progress`/`.done`/`.error`), what happened to speech asked for while it loads (`speech.while-loading`: `fallback`/`wait`/`silent`) and, for `workerTTS`, each worker numbered (`worker.created`, `worker.init` with `attempt`, `worker.ready`, `worker.info` with `inits`, `request`, `reply`, `request.error`). The `devPanel` export carries the browser.

## When models download and who speaks meanwhile

| `load.start` | Downloads | `load.whileLoading` | Meanwhile |
|---|---|---|---|
| `first-use` (default) | when the user turns the bot's voice on (`setOutput('voice' | 'auto')`, the widget's speaker button) or on the first sentence; on mount with `output: 'voice'`; never just for `listen()` | `fallback` (default) | next ready provider speaks; the model takes over when ready |
| `eager` | on mount | `wait` | speech waits for a download in progress; none in progress → silent |
| `idle` | when the page is idle (≤ 5 s) | `silent` | nothing is spoken until ready |
| `manual` | on `voice.loadSpeech(name?)` | `hold` | the kernel queue pauses (`ctx.pause('voice')`) while replies would be spoken and the model downloads: text and speech come out together; a failed model moves on without releasing; no download in progress → no pause |

- `getState().ttsStatus[name]` = `{ state: 'unloaded' | 'loading' | 'ready' | 'failed', loaded?, total?, error? }`; progress updates at most every 100 ms. `provider.size` is known before the download (ask "download 82 MB?" with `manual`).
- `loadSpeech()` resolves `true`/`false` and never throws; calling it again retries. Load errors go to the `error` event with `source: 'voice:tts:<name>'`, and the next model in the list starts.
- `getState().synthesizing` is true while a sentence is being synthesized: show a "…" indicator.
- Swap providers at runtime with `voice.setTTS(list)`.

## Playback

- `synthesize` providers (models, `httpTTS` by default) play through Web Audio: effects apply, and the next sentence is synthesized while the current one plays. `speak` providers (`webSpeechTTS`, `httpTTS({ playback: 'element' })`) play by themselves, without effects.
- To sync the page with speech (an avatar, cues), listen to `voice.track` (`{ messageId, speak }`) and `voice.speech`: chunks of a reply carry `messageId`, `from` and `to` (positions in its text), and unspoken ones end as `skip`. Never guess a delay: synthesis, model loading and what is still playing change it.
- Audio unlocks on the first pointer/key/touch in the page and on `listen()`. If speech can start long after any gesture, call `voice.unlockAudio()` in a click. Still blocked → `error.code === 'not-allowed'` and that sentence is not spoken.
- `webAudioPlayer({ context, output })` shares the app's `AudioContext` or routes speech into a node (an `AnalyserNode` for lip sync), and supports `playStream(stream, { sampleRate, effects?, gainDb?, playbackRate?, signal?, onStart? })` for gapless back-to-back PCM16/Float32 streaming (`httpTTS({ url, stream: { encoding: 'pcm-s16le', sampleRate } })` exposes `synthesizeStream`). `encodeWav(audio)` makes a WAV Blob.

## Word-by-word captions

```ts
import { captions } from '@handsforbots/captions'
createH4B({ plugins: [voice({ tts, output: 'voice' }), captions(), widget()] })  // the widget draws `.captions`
```

- Every source ends in one contract per word: `{ text, start, end (s since the sentence started, as heard), from, to (UTF-16 in the message, like voice.speech), quality: 'measured' | 'aligned' | 'estimated', source: 'model' | 'backend' | 'boundary' | 'asr' | 'estimate' }`. Words are runs of non-space characters (`voice.wordsOf(text)`); never tokenize yourself.
- Where timings come from: audio without timings → estimate over the voiced audio; `httpTTS` JSON reply `{ audio: base64, words? | vtt? }` → backend (`measured`/`backend` default; a forced aligner such as WhisperX or MFA should send `aligned`/`asr`); `webSpeechTTS` → `boundary` events (a word ends where the next starts; voices that never fire stay estimated); `piperTTS`/`kokoroTTS` with `durations: true` → phoneme durations, only for models exported with a durations output (Kokoro: `kokoroModel({ repo: 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped', voices })`; official Piper voices have none); any synthesized audio → an aligner, `voice({ align: whisperAligner({ pipeline }) })` (Whisper with word timestamps via transformers.js, `_timestamped` models, ~40 MB for tiny q8; `aligned`/`asr`, misheard words `estimated`). The aligner runs only for audio with no or only estimated timings, one sentence at a time while the previous plays; speech never waits (`waitMs: 0`), and a late result re-emits `voice.word` `chunk` with `revised: true`. Set `env.backends.onnx.wasm.proxy = true` (or WebGPU) or Whisper on the main thread freezes the captions.
- Backend text normalized by the TTS ("R$ 1.250" read as words) is matched back to the written words; unmatched spans share their time and become `estimated`. In WebVTT, several words between two timestamps are one unit. Use JSON when you need `from`/`to`/`quality`; `parseWordVtt`/`toWordVtt` convert (also in `@handsforbots/voice/words`, safe for Node and workers).
- Headless: `h4b.get('captions')` → `getState()` (`status` `speaking`/`gap`/`idle`, `words` with `state` `spoken`/`active`/`upcoming`/`skipped`, `active`, `ended`, `replyEnded`, `driver`), `subscribe()`, `progress()` (0–1 of the active word: read it in `requestAnimationFrame`), `forMessage(id)`, `skip()`. `scope: 'message'` shows the whole reply; `follow: 'auto' | 'voice' | 'text'` lets `captions` also drive text replies without `voice` (`createCadence` in `@handsforbots/captions/cadence`, `renderCaption` / `<h4b-caption>` in `@handsforbots/captions/element`, `useCaption` in React/Vue). Lower level: `voice.word` (`chunk`, `word`, `gap`, `end`) and `voice.getSpeechPosition()`.
- Custom `AudioPlayer`s should call `options.onStart(clock, playbackRate?)` when sound starts (passing the effective `source.playbackRate.value` if effects change it); custom `speak` providers may call `options.onProgress({ type: 'start' | 'boundary', from })`. Barge-in, `interrupt()` and `cancelSpeech()` end the sentence as `interrupted`.
- Estimates err (a vendor, floravox, claims 100–300 ms; not measured by H4B). If the page animates mouths or highlights, consider showing progress only for `quality === 'measured'`.

## Effects

```ts
import { voiceEffects } from '@handsforbots/voice-effects'
const fx = voiceEffects('radio')     // or a chain object
voice({ tts, effects: fx })
fx.update(0, { frequency: 400 })      // by index or id; next sentence uses it
fx.setProsody({ pitch: -3, rate: 0.95 })
fx.set({ version: 1, effects: [{ type: 'lowpass', frequency: 900 }, { type: 'reverb', time: 2, mix: 0.4 }, { type: 'limiter' }] })
```

- Chain: `{ version: 1, name?, description?, prosody?: { rate?, pitch? (semitones), volume? (dB) }, effects: [{ type, id?, bypass?, ...params }] }`. Parameter names are Web Audio's (`frequency`, `Q`, `gain`, `threshold`, `ratio`, `delayTime`…). Low/high-pass `Q` is in **dB** (0 = flat).
- Types: `highpass lowpass bandpass peaking lowshelf highshelf notch allpass gain compressor limiter gate varispeed vibrato tremolo chorus delay reverb distortion ringmod dispersion`. Presets: `clean denoise radio telephone megaphone robot underwater cave ice chipmunk giant`.
- `set`/`update` throw on invalid chains with every problem listed (`validateChain` returns them). `chainSchema()` gives the JSON Schema: use it for LLM structured output or a CMS.
- `fx.definitions()` has labels, ranges, defaults, units and slider `exponent` (WAM-style descriptors): generate the editor UI from it.
- Custom: `defineEffect({ type, label, params, process?(audio, p), build?(ctx, p, source) → { input, output, dispose? }, tail?, speed?, ffmpeg? })`, passed as `voiceEffects(chain, { effects: [mine] })`.
- End chains that add gain (distortion, EQ boosts) with `limiter`. Suggest `denoise` for quantized models that hiss.
- **The browser voice only gets prosody** (rate, pitch, volume): its audio never reaches the page. If the user wants radio/robot/reverb with `webSpeechTTS`, explain this and offer a model or a backend.
- Prosody split: providers apply what they declare (`prosody: { rate: true }` for Piper via `length_scale`, Kokoro via `speed`); the player does pitch (playback rate with the opposite tempo asked from the model) and volume. Rate is never faked with the playback rate.

## Bridges

- `toSSML(text, prosody, { language?, voice?, pitch: 'st' | '%', fragment? })` for cloud engines; use `pitch: '%'` for Polly. With `httpTTS({ prosody: true, body: (text, o) => ({ ssml: toSSML(text, o.prosody) }) })` the server receives SSML. Only prosody exists in SSML.

## Waiting filler sounds

- `voice({ fillers })` (off by default, no built-in list; ADR 0032) plays short interjections while waiting for the model (`thinking`, default `delayMs: 700`) or first-sentence synthesis (`opening`, default `delayMs: 400`).
- Per-language lists (`sounds: Record<string, FillerSound[]>`, exact BCP 47 match then primary subtag) mix **recorded** (`{ url, echoText?, moment, weight? }` or `{ audio: SpeechAudio | Blob | ArrayBuffer, ... }`) and **generated** (`{ text, rate?, echoText?, moment, weight? }`, requires a TTS with `synthesize`). Non-word sounds ("uhh", "hmm") usually sound much better recorded than synthesized; for generated ones, a lower `rate` (e.g. `0.7`) stretches phonemes better than repeating letters.
- Defaults: `probability: 0.5` (per-moment overrides global), `maxPerTurn: 1` (up to `2`), no repeating the last sound when ≥ 2 candidates exist, `effectsOnRecorded: true`, `graceMs: 200`, `fadeOutMs: 80`.
- Runs outside `speechQueue` and `tracks`: never enters history, captions (`voice.word`), `voice.speech`, `voice.track`, model requests, or `interrupt.before`. Feeds `recentSpeech()` for the echo filter (`echoText` on recorded, `text` on generated) and updates `spokeUntil` for `levelGate`.
- Only plays when `willSpeakReplies()` is true. Never delays the reply (cancels before `delayMs`; finishes if ≤ `graceMs` remain, otherwise fades out over `fadeOutMs`). Stops immediately when the user speaks again without setting `interrupted` or calling `interrupt()`.
- Preloads when voice loads; `voice.setFillers(opts | false | null)` swaps/toggles at runtime; `voice.setTTS()` and `voice.setLanguage()` regenerate generated fillers; `voice.unload('fillers' | 'tts' | 'all')` clears cache. Load errors and `output-blocked` skip silently and emit `voice.filler` (`start`, `end`, `skip`, `load-error`).
- UI state: `getState().filling` is `true` and `getState().phase` is `'botFilling'` while a filler plays, while `speaking` stays `false` (so animated avatars know audio is playing without treating it as the reply).
- `toFFmpeg(chain | preset, { sampleRate })` → `{ filter, warnings, args(input, output), command(input, output) }` to apply the same chain on a server or in a build script. It validates the chain and throws on any problem (prosody rate 0.25–4, pitch ±24 st, volume ±24 dB, at most 32 effects). Run `execFile('ffmpeg', args(input, output))`, never through a shell (`command` is deprecated); paths starting with `-` are refused; a custom `ffmpeg(params)` must return one filter without `,;[]'"` or line breaks. Read `warnings`: some effects are approximations, `ringmod` is skipped.
- `fx.render(audio)` renders offline (tails included) for pre-generated lines or downloads.

## Verify

- `pnpm --filter @handsforbots/example-voice-lab dev` (port 5192) exercises every option against real models; `h4b`, `fx` and `clips()` are on `window`.
- In tests, fake providers with `synthesize` and a fake `AudioPlayer` (`player` option); never wait fixed delays. For captions, a fake player that calls `onStart(() => time)` lets the test move the clock by hand.

## Pitfalls

- Don't call the ONNX runtime or fetch models at import time: pass loaders, let `load.start` decide.
- Don't put cloud TTS keys in the page; use `httpTTS` to your server.
- Don't expect `state.tts` to mean "ready": check `ttsStatus`.
- Cross-origin isolation (COOP/COEP) enables threads but blocks Hugging Face files unless they send CORP; one thread is the safe default.
