# Speech synthesis and voice effects

How the assistant speaks: the browser's voice, a voice from your backend, or a neural model that runs in the page, plus a chain of effects on top. Three packages share the work:

| Package | What it brings |
|---|---|
| [`@handsforbots/voice`](./plugins.md#voice) | The `voice` plugin: speaks replies sentence by sentence, picks the provider, decides when models download and who speaks meanwhile, plays audio (and gapless PCM16 streams) through Web Audio, unloads/swaps providers dynamically. Providers `webSpeechTTS`, `httpTTS` (including PCM16 streaming), `webSpeechSTT`, `httpSTT` (with optional VAD/WAV), `websocketSTT` |
| [`@handsforbots/voice-models`](./plugins.md#voice-models) | Models in the page: `piperTTS`, `kokoroTTS`, `transformersTTS`, `workerTTS` (Worker), `whisperSTT` (offline STT), `sileroVad` (Silero VAD v5), `whisperAligner`. Files from Hugging Face, mirror lists (`endpoints`/`mirrors` + `orderModelSources`), any URL, a folder you serve or bytes the app already has, verified by `bytes` + SHA-256 and cached |
| [`@handsforbots/voice-effects`](./plugins.md#voice-effects) | Effects as JSON: filters, dynamics, modulation, echo, reverb, distortion; presets; offline rendering; export to SSML and FFmpeg |

Try everything in the lab: `pnpm --filter @handsforbots/example-voice-lab dev` ([examples/voice-lab](../../examples/voice-lab/README.md)).

## Quick start

```ts
import * as ort from 'onnxruntime-web/wasm'
import { createH4B } from '@handsforbots/core'
import { voice, webSpeechSTT, webSpeechTTS } from '@handsforbots/voice'
import { espeakPhonemizer, piperTTS, piperVoice } from '@handsforbots/voice-models'
import { voiceEffects } from '@handsforbots/voice-effects'

const piper = piperTTS({
  ...piperVoice('en_US-lessac-medium'), // rhasspy/piper-voices on Hugging Face
  phonemizer: espeakPhonemizer({ module: () => import('./vendor/piper_phonemize.js'), wasm: '/vendor/piper_phonemize.wasm', data: '/vendor/piper_phonemize.data' }),
  runtime: ort,
})

const h4b = createH4B({
  plugins: [
    voice({
      stt: webSpeechSTT(),
      tts: [piper, webSpeechTTS()], // the model, and the browser voice while it downloads
      load: { start: 'idle', whileLoading: 'fallback' },
      effects: voiceEffects('radio'),
    }),
  ],
})
await h4b.start()
```

Nothing else changes: the widget, barge-in, the echo filter and `tracks` work the same with any provider.

## Choosing where the voice comes from

| Provider | Where it runs | Download | Quality | Effects | Notes |
|---|---|---|---|---|---|
| `webSpeechTTS()` | The browser / OS | none | varies by OS; robotic on many Androids | prosody only | Free, instant, offline on most systems. Its audio never passes through the page |
| `httpTTS({ url })` | Your backend (OpenAI, Azure, Google, Polly, ElevenLabs, your own Piper…) | none | the best available | all | Keys stay on the server. Network latency per sentence. Text leaves the page (`remote: true`) |
| `piperTTS(...)` | The page (ONNX, WebAssembly) | 15–115 MB per voice + phonemizer | good, clear | all | Fast on CPU, one language per voice, dozens of languages. Voice licenses vary |
| `kokoroTTS(...)` | The page (ONNX) | 92–326 MB + phonemizer | very natural | all | Several languages, 24 kHz, heavy: slower than real time on one CPU thread (see [Performance](#performance)) |
| `transformersTTS(...)` | The page ([transformers.js](https://huggingface.co/docs/transformers.js)) | depends on the model | depends | all | Any `text-to-speech` pipeline (MMS, SpeechT5, VITS…); transformers.js downloads and caches by itself |

A rule of thumb: start with `webSpeechTTS` (zero cost), add `httpTTS` when quality matters and a server is fine, add a model in the page when audio must not leave the device, or to have a consistent voice everywhere without paying per character.

Providers are a list: the first one usable speaks; the next ones are fallbacks (unsupported, still downloading, or failed). `setTTS(list)` swaps the list at runtime (the user picked another voice).

## Model files: where they come from

Every model file is a `ModelSource`:

```ts
import { huggingFace } from '@handsforbots/voice-models'

huggingFace('rhasspy/piper-voices', 'en/en_US/lessac/medium/en_US-lessac-medium.onnx', { revision: 'a1b2c3…' }) // the Hub
'/models/en_US-lessac-medium.onnx'          // a folder your server or CDN serves
{ url: '/models/en_US-lessac-medium.onnx', sha256: '<hex>' } // any URL pinned by SHA-256
'https://cdn.example.com/voices/x.onnx'     // any URL (CORS must allow your origin)
fileInput.files[0]                          // a Blob the user picked, or one you kept in OPFS
new Uint8Array(bytes)                       // bytes you already have
async () => fetch('/api/voice', { headers }) // anything: a signed URL, an authenticated route…
```

- Helpers build the Hub paths: `piperVoice('pt_BR-faber-medium')` → `{ model, config }`, `kokoroModel({ dtype: 'q8', voices: ['af_heart'] })` → `{ model, tokenizer, voices }`.
- **Pin a revision, byte size, and digest** in production: `huggingFace(repo, file, { revision: '<commit>', bytes: 1_807_522, sha256: '<hex>' })` or `{ url: '/models/voice.onnx', bytes: 1_807_522, sha256: '<hex>' }`. `main` can change under you; `fetchModel` verifies `bytes` before SHA-256 (failing fast on truncated responses) and refuses any changed or poisoned file (from the network or Cache Storage). Voice ids are checked (`pt_BR-faber-medium`, `pf_dora`).
- **A folder you serve and mirror probing**: mirror the files and point the sources at them. Same-origin files avoid CORS and third-party availability. Pass `endpoints: [...]` to `huggingFace` (or `mirrors: [...]` on a `ModelUrl`) and `fetchModel` probes candidates concurrently with `HEAD` via `orderModelSources(urls, { timeoutMs })`, placing the first OK mirror in front and keeping the rest as fallbacks:

```ts
import { fetchModel, huggingFace, orderModelSources, sourceUrls } from '@handsforbots/voice-models'

const model = huggingFace('csukuangfj/vad', 'silero_vad.onnx', {
  revision: 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc',
  endpoints: ['https://models.example.com/hf', 'https://huggingface.co'],
  bytes: 1_807_522,
  sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
})
const ordered = await orderModelSources(sourceUrls(model), { timeoutMs: 2500 })
const bytes = await fetchModel(model)
```
- **Cache**: downloads are kept in Cache Storage (`h4b-voice-models`) and served from there next time. HTML responses (such as an SPA 200 fallback), empty bodies, invalid JSON and invalid `.wasm` are refused before writing to the cache; if a poisoned entry is already cached, or if ONNX/WebAssembly fails to load it, it is evicted. `cache: false` turns caching off, `cache: myCache` replaces it (`{ match, put, delete? }`), `clearModelCache()` erases it (a "free space" button).
- **Progress**: `fetchModel` reads the stream and reports `{ loaded, total, file }`. A compressed transfer (`Content-Encoding`) makes the total unknown; set the provider's `size` to show a percentage anyway.

## When the download starts and who speaks meanwhile

```ts
voice({
  tts: [kokoro, webSpeechTTS()],
  load: { start: 'first-use', whileLoading: 'fallback' }, // the default
})
```

`load.start`:

| Value | The model starts downloading… | Good for |
|---|---|---|
| `'first-use'` (default) | when the user turns the bot's voice on (`setOutput('voice')` or `setOutput('auto')`, as the widget's speaker button does) or the bot first speaks, whichever comes first; on mount if you set `output: 'voice'`. The microphone alone downloads nothing | sites where few visitors talk to the bot |
| `'eager'` | when the plugin mounts | apps where speech is the main thing |
| `'idle'` | when the page is idle (`requestIdleCallback`, at most 5 s later) | downloading early without competing with the page load |
| `'manual'` | only when you call `voice.loadSpeech()` | asking first ("Download a better voice, 82 MB?"), Wi-Fi only, after consent |

`load.whileLoading`:

| Value | While the model is not ready… |
|---|---|
| `'fallback'` (default) | the next ready provider in the list speaks (usually `webSpeechTTS`), then the model takes over sentence by sentence once it is ready |
| `'wait'` | speech waits for a download in progress (the reply is still shown). With nothing downloading (`manual` before `loadSpeech()`), nothing is said |
| `'silent'` | the bot does not speak until the model is ready |
| `'hold'` | while replies would be spoken and the model downloads, the kernel queue is paused (`ctx.pause('voice')`). Text and speech come out together once it is ready, and a failed model passes to the next one without releasing the queue. An app pause (`h4b.pause()`) released earlier still waits for the model ([Concepts](./concepts.md#pausing-the-queue)) |

State and control:

```ts
const speech = h4b.get('voice')
speech.getState().ttsStatus
// { kokoro: { state: 'loading', loaded: 31_000_000, total: 111_000_000 }, webspeech: { state: 'ready' } }
await speech.loadSpeech()          // true when ready, false if it failed (the error is in ttsStatus and on the `error` event)
speech.getState().synthesizing     // a sentence is being synthesized (show "…" before the voice starts)
```

- `state` is `unloaded`, `loading`, `ready` or `failed`. Calling `loadSpeech()` again after a failure retries.
- A provider that fails to load reports the error (`source: 'voice:tts:<name>'`) and, when the download was wanted, the next model in the list starts.
- Providers declare `size` (bytes), so you can ask before a `manual` download.
- A sentence whose synthesis fails is spoken by the next ready provider.

## Playback

Providers either play by themselves (`speak`: the browser voice, `httpTTS({ playback: 'element' })`) or return audio (`synthesize` → `{ samples, sampleRate }`) for the voice plugin to play through Web Audio. The second kind gets effects, exact timing for barge-in, and synthesis of the next sentence while the current one plays.

- **Autoplay.** Safari and Firefox only start audio after a user gesture. The plugin unlocks audio on the first pointer, key or touch in the page, and when listening starts. If speech may start long after any gesture (an answer that takes minutes), call `speech.unlockAudio()` inside a click. Providers that need a gesture of their own get it too (`webSpeechTTS()` speaks a silent utterance, which Safari on iOS requires). If the browser still blocks it, the sentence is not spoken and `getState().error` is `{ code: 'output-blocked', stage: 'speak' }`: show a "tap to hear" button that calls `unlockAudio()`. When Safari on iOS neither speaks nor reports an error, `webSpeechTTS({ startTimeout })` (default 5000 ms) turns the silence into `synthesis-failed`.
- `webAudioPlayer({ context?, output? })` is the default player: pass your own `AudioContext` (to share it with the app) or `output: (ctx) => node` (to route speech into your mixer). It also supports `playStream(stream, { sampleRate, effects?, gainDb?, playbackRate?, signal?, onStart? })` for gapless back-to-back PCM16 (`Int16Array`/`Uint8Array`) or `Float32Array` streaming playback. Implement `AudioPlayer` for anything else.
- **Streaming PCM16 from your backend**: enable `stream` on `httpTTS` so it exposes `synthesizeStream` directly from `response.body`, reducing time-to-first-audio without waiting for the full file:

```ts
import { httpTTS, voice } from '@handsforbots/voice'

const streamingTTS = httpTTS({
  url: '/api/tts-stream',
  stream: { encoding: 'pcm-s16le', sampleRate: 24000 },
})
voice({ tts: [streamingTTS] })
```

- `encodeWav(audio)` turns synthesized audio into a WAV `Blob` (download, upload, cache fixed phrases).

## Prosody: rate, pitch, volume

Prosody is part of an effects chain (`prosody: { rate?: 1, pitch?: 0, volume?: 0 }`; pitch in semitones, volume in dB) and every provider gets what it can apply:

| Provider | Rate | Pitch | Volume |
|---|---|---|---|
| `webSpeechTTS` | `utterance.rate` | `utterance.pitch` (±12 st maps to 0.5–2) | `utterance.volume` (cut at 0 dB) |
| `piperTTS` | `length_scale` (the model speaks slower or faster, same voice) | player (playback rate, with the model compensating the tempo) | player gain |
| `kokoroTTS` | `speed` input | player | player gain |
| `httpTTS({ prosody: true })` | your backend (sent in the body; see [SSML](#ssml)) | your backend | your backend |
| any other `synthesize` provider | player | player | player gain |

When the player shifts the pitch, it changes the playback rate (pitch and tempo move together, like a tape) and asks the model for the opposite tempo, so only the pitch changes. Rate is never faked through the playback rate: without a model that supports it, it is left alone rather than shifting the pitch.

## Effects

An effects chain is plain JSON. Effect types and parameter names follow the Web Audio API (`BiquadFilterNode`'s `frequency`, `Q`, `gain`; `DynamicsCompressorNode`'s `threshold`, `knee`, `ratio`, `attack`, `release`; `DelayNode`'s `delayTime`), so the vocabulary is the one audio developers already know:

```json
{
  "version": 1,
  "name": "walkie-talkie",
  "prosody": { "rate": 1.05 },
  "effects": [
    { "type": "highpass", "frequency": 500, "Q": 0 },
    { "type": "lowpass", "frequency": 2800, "Q": 0 },
    { "type": "distortion", "amount": 0.3 },
    { "type": "compressor", "threshold": -30, "ratio": 8, "id": "comp" },
    { "type": "limiter" }
  ]
}
```

- Effects run in order. Omitted parameters take their defaults; values out of range are rejected by `validateChain` (`set` throws with every problem listed).
- Limits: prosody `rate` 0.25–4, `pitch` −24 to 24 semitones, `volume` −24 to 24 dB; at most 32 effects per chain (`MAX_CHAIN_EFFECTS`) and 1024 `dispersion` stages in total (`MAX_DISPERSION_STAGES_TOTAL`). The voice player applies the same prosody limits to whatever reaches it (values are clamped, non-numbers dropped), so a chain or reply that skipped validation cannot blast the volume.
- `bypass: true` keeps an effect in the chain but silent; `id` lets you address it.
- Change the chain while the bot talks: `fx.set(chain | 'preset')`, `fx.update('comp', { ratio: 4 })`, `fx.update(0, { bypass: true })`, `fx.setProsody({ pitch: -3 })`. The next sentence uses it.
- `fx.definitions()` describes every effect type and parameter (label, range, default, units, slider skew), so an editor can be generated instead of written. The lab does exactly that.
- `chainSchema()` returns a JSON Schema (2020-12) for chains, to validate them in a CMS, an API or an LLM's structured output.

### Effects

| Type | Parameters (default) | Notes |
|---|---|---|
| `highpass`, `lowpass` | `frequency` (100 / 4000 Hz), `Q` (1 dB) | `Q` is resonance in dB, as in Web Audio: 0 is flat, negative is softer |
| `bandpass`, `notch`, `allpass` | `frequency` (1000 Hz), `Q` (1) | |
| `peaking` | `frequency` (1500 Hz), `Q` (1), `gain` (0 dB) | |
| `lowshelf`, `highshelf` | `frequency` (200 / 4000 Hz), `gain` (0 dB) | |
| `gain` | `gain` (0 dB) | |
| `compressor` | `threshold` (-24 dB), `knee` (30 dB), `ratio` (12), `attack` (0.003 s), `release` (0.25 s) | `DynamicsCompressorNode` |
| `limiter` | `threshold` (-2 dB), `release` (0.15 s), `output` (-2 dB) | A compressor at ratio 20; end chains that add gain with it |
| `gate` | `threshold` (-40 dB), `reduction` (30 dB) | Sample-level: quiets the pauses (the hiss of quantized models) |
| `varispeed` | `rate` (1) | Tape speed: pitch and tempo together |
| `vibrato` | `rate` (5 Hz), `depth` (0.0025 s) | Pitch wobble (modulated delay) |
| `tremolo` | `rate` (5 Hz), `depth` (0.6) | Volume wobble |
| `chorus` | `depth` (0.004 s), `mix` (0.5) | Two voices modulated at fixed rates |
| `delay` | `delayTime` (0.25 s), `feedback` (0.35), `mix` (0.4) | Echo |
| `reverb` | `time` (1.2 s), `mix` (0.3), `seed` (1) | Convolution with a generated room (deterministic per `seed`) |
| `distortion` | `amount` (0.2) | Soft clipping (`tanh`) |
| `ringmod` | `frequency` (40 Hz), `mix` (0.8) | The classic robot |
| `dispersion` | `stages` (88), `frequency` (1750 Hz), `Q` (0.6), `feedback` (0.7), `mix` (0.85) | A cascade of all-pass filters: the "pew" of a stone thrown on ice, or a spring reverb |

### Presets

`clean`, `denoise` (for quantized models that hiss), `radio`, `telephone`, `megaphone`, `robot`, `underwater`, `cave`, `ice`, `chipmunk` and `giant` (prosody only for `chipmunk`, which therefore also works with the browser voice). They are plain chains in `presets`: copy one and change it.

### Your own effects

```ts
import { defineEffect, voiceEffects } from '@handsforbots/voice-effects'

const bitcrusher = defineEffect({
  type: 'bitcrusher',
  label: 'Bitcrusher',
  params: { bits: { label: 'Bits', type: 'int', defaultValue: 6, minValue: 1, maxValue: 16 } },
  process(audio, p) {
    const steps = 2 ** (p.bits! - 1)
    return { ...audio, samples: audio.samples.map((s) => Math.round(s * steps) / steps) }
  },
  ffmpeg: (p) => `acrusher=bits=${p.bits}`,
})

const fx = voiceEffects({ version: 1, effects: [{ type: 'bitcrusher', bits: 4 }] }, { effects: [bitcrusher] })
```

An effect has `process` (samples in, samples out, before playback), `build` (Web Audio nodes: return `{ input, output, dispose? }`; may change `source.playbackRate`), or both. `tail(params)` says how long it rings after the voice ends (echo, reverb), `speed(params)` how it changes the duration, `ffmpeg(params)` its FFmpeg equivalent.

### Offline rendering

`fx.render(audio)` runs the chain in an `OfflineAudioContext`, tails included: pre-render fixed lines ("Hello! How can I help?"), let users download what the bot said (`encodeWav`), or test a chain without playing it.

### The browser voice and effects

`speechSynthesis` plays inside the browser or the OS: its audio never reaches the page, so no filter, reverb or distortion can touch it. It only gets the chain's prosody. If effects matter, use a model or a backend. The lab shows both side by side.

## Standards: why this format, and the bridges

There is no single market standard for "an effect chain for a voice". The format reuses the pieces that are standard:

- **Web Audio API** (W3C) for the effect vocabulary: node types and parameter names, units and meanings (Q in dB for low/high-pass, for instance). A chain reads as the graph a Web Audio developer would build.
- **Web Audio Modules 2.0** for parameter descriptors: every parameter has `label`, `type`, `defaultValue`, `minValue`, `maxValue`, `discreteStep`, `exponent`, `choices`, `units`, the fields WAM plugins publish so hosts can build controls. Hosting third-party WAM plugins (WebAssembly effects from the WAM ecosystem) is not supported yet.
- **SSML 1.1** (W3C) for prosody: `rate` as a factor (100% = 1), `pitch` in semitones, `volume` in dB, the units of `<prosody>`.

Two exports reach the tools that already exist:

### SSML

```ts
import { toSSML } from '@handsforbots/voice-effects'

toSSML('Hello there.', fx.get().prosody, { language: 'en-US' })
// <speak version="1.1" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US"><prosody rate="110%" pitch="+2st">Hello there.</prosody></speak>
```

For cloud engines behind `httpTTS({ prosody: true, body })`: Azure, Google and Polly accept `<prosody>`. Polly does not take semitones: `{ pitch: '%' }` writes percentages. `fragment: true` returns only the `<prosody>` element to put in your own `<speak>`. Text is escaped. The other effects have no SSML equivalent; apply them in the page (the default) or on the server with FFmpeg.

### FFmpeg

```ts
import { execFile } from 'node:child_process'
import { toFFmpeg } from '@handsforbots/voice-effects'

const { filter, args, warnings } = toFFmpeg(fx.get(), { sampleRate: 22050 })
execFile('ffmpeg', args('in.wav', 'out.wav')) // ['-nostdin', '-n', '-i', 'in.wav', '-af', 'highpass=f=500:t=q:w=1,…', 'out.wav']
```

`toFFmpeg` validates the chain first and throws with every problem listed, so a chain that came from a request cannot smuggle filters into the graph. Run FFmpeg with `args(input, output)` (the arguments: `['-nostdin', '-n', '-i', input, '-af', filter, output]`) and `execFile`/`spawn`, **never through a shell**. Paths that start with `-` or use a protocol prefix (`http:`, `concat:`, `pipe:`, …) are refused (write `./-file` for a dash). `args` includes `-nostdin` and `-n` so FFmpeg never reads stdin and never overwrites the output file. `command(input, output)` is deprecated: it quotes for a POSIX shell, but a shell adds nothing here. The `ffmpeg(params)` of your own effects must return a single filter: commas, semicolons, brackets, quotes and line breaks are refused.

The same chain on a server: pre-render audio, process files produced by a backend engine, or check a chain with the tools sound engineers use. Every built-in effect maps to FFmpeg filters (`highpass`, `equalizer`, `acompressor`, `alimiter`, `vibrato`, `tremolo`, `chorus`, `aecho`, `asoftclip`…); pitch uses `asetrate` + `aresample`, rate uses `atempo`. Where FFmpeg only approximates the Web Audio result (its compressor detects levels differently, the reverb becomes a set of echoes), `warnings` says so; `ringmod` has no FFmpeg filter and is skipped with a warning. The test suite runs every preset through a real FFmpeg.

## Phonemizers and licenses

Piper and Kokoro read phonemes, not letters. `espeakPhonemizer` runs espeak-ng (compiled to WebAssembly through piper-phonemize), the phonemizer Piper voices were trained with.

- **espeak-ng is GPL-3.0.** H4B does not ship it: you pass the build (`module`, `wasm`, `data`). Shipping it in a web page is distributing it; check what that means for your product. [`@diffusionstudio/piper-wasm`](https://github.com/diffusion-studio/piper-wasm) is one build (its wrapper is MIT, espeak-ng inside is GPL).
- The data file (about 17 MB, every espeak language) is the largest piece. A build with only your languages is much smaller.
- `Phonemizer` is a small contract (`phonemize(text, language) → string[]`): plug in another phonemizer (a lexicon, a server endpoint, a language-specific library) to avoid espeak, at the cost of pronunciation matching the voice's training.
- Model licenses are separate: Kokoro is Apache-2.0; Piper voices each have a `MODEL_CARD` with the license of their dataset (some are non-commercial).

## Performance

- **Threads.** `onnxruntime-web` runs on one thread unless the page is cross-origin isolated (`Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`), which also requires every cross-origin file (Hugging Face included) to allow it. One thread is the safe default.
- **Worker.** Synthesis blocks the thread it runs on. Run the provider in a Worker with `workerTTS` ([below](#running-the-model-in-a-worker)) so the page never freezes. `ort.env.wasm.proxy = true` moves only the inference: the phonemizer and model creation stay on the page.
- **Sentence pipeline.** The plugin synthesizes the next sentence while the current one plays, so after the first sentence the wait is hidden when the model is faster than real time.
- **Measured in the lab** (one Apple Silicon Mac, Chrome, one thread, files from Hugging Face; your numbers will differ): Piper `pt_BR-faber-medium` downloaded 82 MB (voice + espeak data) in 11 s and spoke 4.4 s of audio with no noticeable wait; Kokoro q8 downloaded 112 MB in 11 s and took 8.2 s to produce 5.2 s of audio. Kokoro on one thread is slower than real time: use it with `whileLoading: 'fallback'`, short sentences, or a backend.
- **Quantized models hiss** in the pauses more than fp32 ones. The `denoise` preset (a gate and a high-pass) hides most of it.

## Running the model in a Worker

Synthesis blocks the thread it runs on: the phonemizer, the model and the loop over sentence chunks. On the page, the lab's longest frame while Piper spoke was 950 ms (the page froze for about a second); with the model in a Worker it was 33 ms, and the speech took the same time. Animations, 3D scenes and typing in the page all suffer the same way. `serveTTS` and `workerTTS` move the whole provider to a Worker.

The worker file is yours, because it picks the phonemizer, the runtime and the model files:

```ts
// voice.worker.ts
import { espeakPhonemizer, piperTTS, piperVoice, serveTTS } from '@handsforbots/voice-models'

const phonemizer = espeakPhonemizer({ module: () => import('./vendor/piper_phonemize.js'), wasm: '/vendor/piper_phonemize.wasm', data: '/vendor/piper_phonemize.data' })

serveTTS((config: { voice: string }) =>
  piperTTS({ ...piperVoice(config.voice), phonemizer, runtime: () => import('onnxruntime-web/wasm') }),
)
```

The page gets an ordinary provider:

```ts
import { workerTTS } from '@handsforbots/voice-models'

const piper = workerTTS({
  worker: () => new Worker(new URL('./voice.worker.ts', import.meta.url), { type: 'module' }),
  config: { voice: 'pt_BR-faber-medium' },
  name: 'piper',
  size: 82_000_000,
  prosody: { rate: true },
})

voice({ tts: [piper, webSpeechTTS()], load: { start: 'idle', whileLoading: 'fallback' } })
```

- **Functions do not cross to a Worker.** The phonemizer and the runtime are built in the worker file. `config` carries data (structured clone: strings, numbers, objects, bytes, Blobs) to `serveTTS`'s factory; `serveTTS(provider)` also takes a provider directly.
- **When it starts.** The worker is created on the first `load` or `synthesize`, so `load.start` still decides when the model downloads.
- **What the page knows before it starts.** `name` is fixed on the page (default `'worker'`; `ttsStatus` and `loadSpeech(name)` use it). `size` and `prosody` are shown before the worker answers; once it does, the prosody of the provider in the worker wins.
- **Cancelling.** The signals of `load` and of each sentence are forwarded to the worker, and the page rejects at once.
- **Audio** comes back without a copy (its buffer is transferred). Samples that are a view on a larger buffer (WebAssembly memory) are copied instead, so the engine's memory is never detached.
- **Failure.** A worker that cannot start (no module workers, a missing file, a syntax error) or a factory that throws makes `load` reject: the provider becomes `failed`, the `error` event fires and the next provider speaks. The next call starts a new worker.
- **`terminate()`** stops the worker and rejects what is pending (the user turned voice off); the next call starts a new one.
- **Handshake.** `serveTTS` says `ready` once it listens. The page holds `load` and `synthesize` until then and sends the config again, so a browser that drops messages posted while a module worker loads (WebKit has done so) still configures it. A second config changes nothing.
- **Debugging.** `piper.trace(listener)` reports each step, numbered per worker: `worker.created`, `worker.init` (`attempt` 1 on creation, 2 on `ready`), `worker.ready`, `worker.info` (`inits`: configs that reached the worker; 1 after two attempts means one was lost), `request` (`type`, `chars`), `reply` (`ms`), `request.error` (`message`), `request.aborted`, `reply.stale` (a reply from a replaced worker), `worker.error`, `worker.terminated`. The voice plugin emits them as `voice.tts`, and `observability` records them. A request that reaches the worker before its config fails with `serveTTS got a <load|synthesize> request before its config (...)`.
- **Cache Storage works in the worker**: files the page cached are reused, and `clearModelCache()` on the page erases them.
- **Do not set `ort.env.wasm.proxy`** inside the worker: it is already off the page.

**Bundlers.** Write the `new Worker(new URL('./file', import.meta.url), { type: 'module' })` line in your app, as above, so the bundler finds and builds the file (Vite, webpack 5 and Parcel all recognize it). In Vite, set `worker: { format: 'es' }`: the worker imports the runtime on demand, which the default `iife` format cannot do.

**Browsers.** Module workers are in Chrome, Edge and Opera (Chromium 80+), Firefox 114+ and Safari 15+. Tested in the lab with Piper in Chrome 129 and Opera 115 (Chromium 130). Older browsers fail at `load` and fall back to the next provider.

## Word-by-word captions

The voice reports when each word is said, so a caption can follow it like synced lyrics: words already said, the current word with its progress, the words to come (ADR [0020](../adr/0020-legendas-palavra-por-palavra.md)). Install `@handsforbots/captions` and the widget draws it:

```ts
import { voice, webSpeechTTS } from '@handsforbots/voice'
import { captions } from '@handsforbots/captions'
import { widget } from '@handsforbots/widget'

createH4B({ plugins: [voice({ tts: webSpeechTTS(), output: 'voice' }), captions(), widget()] })
```

**Where the timings come from.** Every source ends in the same contract, mapped onto the same words (runs of non-space characters, punctuation included: `voice.wordsOf(text)`):

| Your voice | Timings | `quality` / `source` |
|---|---|---|
| Audio without timings (a third-party TTS) | spread over the audio's voiced part by word length, with pauses at punctuation | `estimated` / `estimate` |
| Any synthesized audio, with an aligner (`voice({ align: whisperAligner(...) })`) | Whisper hears the audio in the page and gives the time of each word it recognized | `aligned` / `asr`; misheard words `estimated` between the ones it got |
| Your backend sends them (`httpTTS` JSON reply) | as sent; text normalized by the TTS is mapped back to the written words | `measured` / `backend` by default; a forced aligner should send `aligned` / `asr` |
| The browser's voice (`webSpeechTTS`) | `boundary` events: each word starts when the event arrives and ends where the next starts | `measured` / `boundary`; voices that never fire it stay `estimated` |
| Piper or Kokoro in the page with `durations: true` | the model's phoneme durations, grouped into words | `measured` / `model`; `estimated` where spoken and written words do not line up |

Each word is `{ text, start, end, from, to, quality, source }`: seconds since the chunk (sentence) started as heard (already divided by the player's playback rate), and UTF-16 positions in the message, the same as `voice.speech`. Estimated timings err; one vendor (floravox) says length-based estimates are off by 100–300 ms, a number we have not measured.

**From your backend.** Answer the `httpTTS` request with `application/json` instead of raw audio:

```json
{
  "audio": "<the WAV/MP3/Ogg file in base64>",
  "words": [
    { "text": "Custa", "start": 0, "end": 0.32, "from": 0, "to": 5 },
    { "text": "mil", "start": 0.32, "end": 0.5 }
  ]
}
```

or with `"vtt"`: WebVTT with an inline timestamp before each word (karaoke style), good for storing and reusing outside H4B:

```
WEBVTT

00:00:00.000 --> 00:00:01.900
Custa <00:00:00.320>mil <00:00:00.500>duzentos <00:00:00.800>e <00:00:00.850>cinquenta <00:00:01.200>reais
```

Positions (`from`/`to`) are in the text your backend received; without them the words are matched by text, ignoring case and accents, and "R$ 1.250" shares the time of "mil duzentos e cinquenta reais". In WebVTT several words between two timestamps are one unit: they share its time by length and become `estimated`. Character references (`&amp;`, `&lt;`) are decoded and tags (`<c>`, `<v>`) dropped. Times start at 0 for each request; `toWordVtt(words, { offset })` and `parseWordVtt(vtt)` convert. Use JSON when you need positions or quality. Everything the backend sends is cleaned (finite times, at most 2000 units).

**Piper and Kokoro.** Pass `durations: true` to `piperTTS` or `kokoroTTS`. It needs a model exported with a durations output (`durations`, `duration`, `pred_dur` or `w_ceil`; `durations: { output: 'name' }` for another name). For Kokoro, `kokoroModel({ repo: 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped', voices })`; the official Piper voices have none. Without the output there are no timings and the voice estimates.

**Measuring audio that has no timings.** An aligner listens to the synthesized audio and gives the time of each word. `whisperAligner` (in `@handsforbots/voice-models`) runs Whisper with word timestamps through transformers.js, in the page:

```ts
import { env, pipeline } from '@huggingface/transformers'
import { whisperAligner, transformersProgress } from '@handsforbots/voice-models'

env.backends.onnx.wasm.proxy = true // inference off the main thread, so captions do not stutter
const align = whisperAligner({
  pipeline: (progress) =>
    pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny_timestamped', {
      dtype: 'q8',
      progress_callback: transformersProgress(progress),
    }),
})
voice({ tts: myTTS, align })
```

It needs a model exported with cross-attentions (the `_timestamped` repositories; `whisper-tiny_timestamped` in `q8` is about 40 MB, downloaded on the first sentence). The voice calls it only for audio with no timings or only estimated ones, one sentence at a time, while the previous one plays, and maps what it heard onto the text like a backend's words: a misheard word becomes `estimated` between the words it got. Speech never waits by default: a sentence that starts before its alignment plays with the estimate, and when the alignment arrives `voice.word` emits `chunk` again with `revised: true` and the words up to now start again on the measured times. `align: { aligner, waitMs: 400 }` lets a sentence wait up to that long. A failing aligner is reported as `error` with `source: 'voice:align:<name>'` and the sentence keeps the estimate. Whisper's word times come from its attention (DTW), not phoneme-level forced alignment: better than the estimate, coarser than MFA on your server. Pass `language: false` for English-only `.en` models. Any other `WordAligner` (`align(audio, text, { language, signal })` returning `{ text, start, end? }[]`) works the same way.

**Your own UI.** The `captions` service is headless: `getState()` gives `{ status: 'speaking' | 'gap' | 'idle', messageId?, from?, to?, words, active, ended? }`, each word with `state` `spoken`, `active` or `upcoming`; `subscribe()` fires when a word changes; `progress()` is how much of the active word was said (0–1), from the player's clock: read it on each animation frame. `captions({ scope: 'message' })` keeps the whole reply with the spoken sentence highlighted instead of one sentence at a time. Lower down, the voice emits `voice.word` (`chunk`, again with `revised: true` after a late alignment, `word`, `gap`, `end` with `done`, `interrupted` or `error`) and `voice.getSpeechPosition()` gives the live position.

**In the widget.** `.captions` (part `captions`) has one `.word` per word with `data-state` and `data-quality`, `--progress` on the active one, and `data-status` on the box (`idle` in pauses and at the end). It is `aria-hidden`: screen readers read the message in the log. `widget({ captions: false })` turns it off.

**Clock and pauses.** The clock is the player's: `webAudioPlayer` uses `AudioContext.currentTime` from the moment the sentence starts, so a suspended context stops the caption too, and reports the effective `playbackRate` after effects (such as `varispeed`) run on the source so heard timings stay in sync. A custom `AudioPlayer` calls `onStart(clock, playbackRate?)` from `play`; without it the page's clock counts from `play`. Barge-in, `interrupt()` and `cancelSpeech()` end the sentence as `interrupted`.

**Browsers.** `boundary` support depends on the browser and the voice: network voices in some browsers never fire it, and then the caption stays estimated. Our browser test covers Chromium; Edge, Safari and Firefox are not tested automatically.

## Model weights, device impact, capability selection, and dynamic unloading

Local neural models run inside the browser tab's memory budget. On mobile devices — especially **iOS Safari**, which hides `navigator.deviceMemory` and enforces strict per-tab WebKit memory limits — keeping one or more ONNX/WASM sessions allocated can cause the OS to silently reload or kill the tab under memory pressure (OOM).

| Role | Provider | Approx. download | Estimated runtime RAM | Recommended `DeviceTier` | Where it runs |
|---|---|---|---|---|---|
| STT | `webSpeechSTT()` | 0 MB | Minimal | `low` | Browser / OS |
| STT | `httpSTT` / `websocketSTT` | 0 MB | Minimal | `low` | Cloud (your backend) |
| STT | `whisperSTT` (`whisper-tiny` q8) | ~40–50 MB | ~150–300 MB | `medium` / `high` | WASM (`transformers.js`, proxy/Worker) |
| STT | `whisperSTT` (`whisper-base`/`small` q8) | ~100–250 MB | ~300–700 MB | `high` | WASM / WebGPU (`transformers.js`) |
| VAD | `sileroVad` (Silero VAD v5) | ~1.8 MB | ~15–30 MB | `low` / `medium` | WASM (`onnxruntime-web`) |
| TTS | `webSpeechTTS()` | 0 MB | Minimal | `low` | Browser / OS |
| TTS | `httpTTS` (WAV/MP3 or PCM16 stream) | 0 MB | Minimal | `low` | Cloud (your backend) |
| TTS | `piperTTS` (via `workerTTS`) | ~15–115 MB + ~17 MB espeak | ~120–250 MB | `medium` / `high` | Worker + WASM (`onnxruntime-web`) |
| TTS | `kokoroTTS` (q8, via `workerTTS`) | ~92–326 MB + phonemizer | ~300–600 MB | `high` | Worker + WASM/WebGPU (`onnxruntime-web`) |
| TTS | `transformersTTS` | Model-dependent | ~200–600+ MB | `medium` / `high` | WASM / WebGPU (`transformers.js`) |
| Aligner | `whisperAligner` (`whisper-tiny_timestamped` q8) | ~40 MB | ~150–300 MB | `medium` / `high` | WASM (`transformers.js`, proxy/Worker) |

### Capability-based selection (`@handsforbots/core`)

`readDeviceCapabilities`, `classifyDeviceTier`, `matchesDevice`, and `selectByDevice` live in `@handsforbots/core` (and are re-exported from `@handsforbots/voice`) so any plugin or app can gate heavy features by device tier, RAM, CPU cores, mobile flag, WebGPU, or `Save-Data`. Reading is SSR-safe and classifies mobile devices conservatively (iOS Safari without `deviceMemory` or `saveData: true` → `'low'`).

Use `selectByDevice` to combine mandatory fallbacks (`required: true` or plain items) with capability-gated local models:

```ts
import { readDeviceCapabilities, selectByDevice } from '@handsforbots/core'
import { httpTTS, voice, webSpeechSTT, webSpeechTTS } from '@handsforbots/voice'
import { sileroVad, whisperSTT } from '@handsforbots/voice-models'
import { pipeline } from '@huggingface/transformers'

const device = readDeviceCapabilities()

const vad = sileroVad({
  onnx: () => import('onnxruntime-web/wasm'),
  onsetPaddingMs: 300, // preserves the first syllable
  idleUnloadMs: 60_000,
})

const localWhisper = whisperSTT({
  pipeline: (onProgress) =>
    pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', {
      dtype: 'q8',
    }),
  vad,
  size: 45_000_000,
  idleUnloadMs: 60_000,
})

const stt = selectByDevice(
  [
    { provider: localWhisper, require: { minTier: 'medium', allowMobile: false, allowSaveData: false } },
    { provider: webSpeechSTT(), required: true },
  ],
  device,
)

const tts = selectByDevice(
  [
    { provider: kokoro, require: { minTier: 'high', minMemoryGb: 8, allowMobile: false } },
    { provider: piper, require: { minTier: 'medium', maxSizeBytes: 100_000_000, allowSaveData: false } },
    { provider: httpTTS({ url: '/api/tts', stream: { encoding: 'pcm-s16le', sampleRate: 24000 } }), required: true },
    webSpeechTTS(),
  ],
  device,
)

voice({ stt, tts })
```

For non-browser environments (React Native, Electron, Capacitor, native bridges, or tests), pass hardware facts through `overrides`:

```ts
const nativeDevice = readDeviceCapabilities({
  memoryGb: 6,
  cores: 6,
  mobile: true,
  platform: 'ios',
  webGpu: false,
})
```

### Dynamic unloading and runtime provider swaps

All model-backed providers in `@handsforbots/voice-models` (`piperTTS`, `kokoroTTS`, `transformersTTS`, `whisperAligner`, `workerTTS`, `sileroVad`, `whisperSTT`) implement `unload()` and accept `idleUnloadMs` to release ONNX sessions, `transformers.js` pipelines, or Workers automatically after inactivity (the files stay in Cache Storage for fast reload).

You can also unload explicitly (for example, when the user backgrounds the tab) or swap/disable providers at runtime with `voice.setProviders()`:

```ts
const v = h4b.get('voice')

// Free RAM when the tab is hidden; models reload from Cache Storage on next use
document.addEventListener('visibilitychange', () => {
  if (document.hidden) void v.unload('all')
})

// Or unload a single role ('stt' | 'tts' | 'align') or provider by name
await v.unload('tts')

// Dynamically swap to cloud/browser providers or disable a role (unloads replaced ones)
await v.setProviders({
  stt: webSpeechSTT(),
  tts: httpTTS({ url: '/api/tts' }),
  align: false,
})
```

## Waiting filler sounds

When a spoken reply takes a second or two to start (waiting for the model's first tokens or for local synthesis of the first sentence), `voice({ fillers })` can play short waiting interjections — `"uhh..."`, `"let me see..."`, `"well..."` — so the pause feels natural instead of frozen ([ADR 0032](../adr/0032-sons-de-espera.md)).

Fillers are **off by default** and ship **no built-in sound list**: what sounds natural depends on the language, persona, and voice, so always audition your own recordings or phrases.

```ts
voice({
  language: 'en-US',
  tts: [piper, webSpeechTTS()],
  fillers: {
    sounds: {
      'en-US': [
        // Recorded: best for non-word sounds ("uhh", "hmm", breaths)
        { id: 'uhh', moment: 'thinking', url: '/audio/uhh.ogg', echoText: 'uh', weight: 2 },
        // Generated: synthesized ahead of time by the active TTS (requires `synthesize`)
        { id: 'let-me-see', moment: 'thinking', text: 'let me see...', rate: 0.85 },
        { id: 'well', moment: 'opening', url: '/audio/well.ogg', echoText: 'well' },
      ],
    },
    probability: 0.5,
    thinking: { delayMs: 700 },
    opening: { delayMs: 400 },
    effectsOnRecorded: true,
  },
})
```

- **Two origins in the same list:** recorded (`url` or pre-loaded `audio: SpeechAudio | Blob | ArrayBuffer`) and generated (`text`, with optional `rate` multiplier). Non-word interjections usually sound much better **recorded** than synthesized by neural TTS (which tends to spell out strings like `"mhm"` or sound mechanical). For generated sounds, lowering `rate` (e.g. `0.7`) stretches phonemes more naturally than repeating letters.
- **Language lookup:** exact BCP 47 tag (case-insensitive, e.g. `'pt-BR'`) first, then primary subtag (`'pt'`).
- **Two moments:**
  - `thinking` (default `delayMs: 700`): after the user's turn is received and before the model sends any text.
  - `opening` (default `delayMs: 400`): while the first sentence of the reply is being synthesized.
- **Avoiding verbal tics:** default `probability` is `0.5` (a per-moment `probability` overrides the global one; `0` never plays, `1` always plays when eligible), default `maxPerTurn` is `1` (set `2` to allow both `thinking` and `opening` in a very slow turn, still at most one per moment), and the last played sound is never repeated when at least two candidates are ready.
- **Never delays the reply:** fillers run outside `speechQueue` and `tracks`. If the reply arrives or finishes synthesizing before `delayMs`, the filler is cancelled. If a filler is already playing when the reply is ready, it finishes naturally only if at most `graceMs` (default `200`) remain; otherwise `AudioPlayer` fades it out linearly over `fadeOutMs` (default `80`) and starts the reply right away.
- **Isolation, echo, and barge-in:** fillers only play when `willSpeakReplies()` is true (never in text mode). They never enter history, captions (`voice.word`), `voice.speech`, `voice.track`, model requests, or `interrupt.before`. They feed `recentSpeech()` for the echo filter (`text` on generated sounds; optional `echoText` on recorded sounds) and update `levelGate` so the bot does not learn its own voice. If the user starts speaking again, the filler stops immediately without counting as an interrupted reply (`interrupted` stays `false`).
- **Preloading, effects, consent, and runtime updates:** recorded sounds are fetched/decoded and generated sounds are pre-synthesized when the preferred TTS is ready; `setTTS()` and `setLanguage()` regenerate only generated sounds; `setFillers(options | false | null)` toggles or replaces them at runtime; `unload('fillers' | 'tts' | 'all')` clears the cache. Active `effects` apply to fillers too (set `effectsOnRecorded: false` to skip effects on recorded audio). Load errors and browser `output-blocked` skip the sound silently without setting `state.error`.
- **UI state and debugging:** while a filler plays, `getState().filling` is `true`, `getState().phase` is `'botFilling'`, and `getState().speaking` stays `false` — so an animated character knows audio is playing (and receives it on the same `AudioPlayer` output node) without treating it as the reply. Every start, end, cut, skip (`probability`, `reply-arrived`, `reply-ready`, `no-audio`, `turn-limit`, `not-speaking-replies`, `output-blocked`, `cancelled`), and `load-error` emits `'voice.filler'`.

## Writing a provider

```ts
import type { TextToSpeech } from '@handsforbots/voice'

const myTTS: TextToSpeech = {
  name: 'my-engine',
  remote: false,              // does text leave the page?
  size: 40_000_000,           // bytes to download, if any
  prosody: { rate: true },    // what it applies itself; the player does the rest
  isSupported: () => typeof WebAssembly === 'object',
  async load(onProgress, signal) { /* download, report { loaded, total }, honor signal */ },
  async synthesize(text, { language, voice, prosody, signal }) {
    return { samples: new Float32Array(/* mono */), sampleRate: 24000 }
  },
}
```

Implement `speak(text, options)` instead of `synthesize` for engines that play by themselves (they get no effects). `cancel()` stops them. For captions, `synthesize` may return `words` (see [Word-by-word captions](#word-by-word-captions)), and `speak` may call `options.onProgress({ type: 'start' })` and `options.onProgress({ type: 'boundary', from, to? })` with positions in the text it got. ONNX engines can reuse `fetchModel`, `loadRuntime` and `chunkText` from `@handsforbots/voice-models`, and any provider with `synthesize` runs in a Worker through `serveTTS`.

Sources: [References → Speech synthesis](./references.md#speech-synthesis-and-effects), [Word-by-word captions](./references.md#word-by-word-captions). Decisions: [ADR 0013](../adr/0013-sintese-de-voz-e-efeitos.md), [ADR 0020](../adr/0020-legendas-palavra-por-palavra.md), [ADR 0023](../adr/0023-modelos-locais-capacidades-e-voz.md).
