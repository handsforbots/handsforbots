export {
  voice,
  createVoice,
  type BargeInOptions,
  type InputModality,
  type ListenOptions,
  type OutputPreference,
  type SpeechLoadStart,
  type SpeechLoading,
  type SpeechWhileLoading,
  type TtsStatus,
  type TurnTiming,
  type VoiceDecision,
  type VoiceMode,
  type VoicePhase,
  type VoiceOptions,
  type VoiceService,
  type VoiceSpeechEvent,
  type VoiceTtsEvent,
  type VoiceNoiseEvent,
  type VoiceNoiseOptions,
  type VoiceLevelEvent,
  type VoiceLevelReading,
  type VoiceState,
  type WordAlignment,
} from './voice.js'
export {
  webSpeechSTT,
  webSpeechTTS,
  splitSentences,
  utteranceProsody,
  type WebSpeechSTTOptions,
  type WebSpeechTTSOptions,
} from './providers/webspeech.js'
export { httpSTT, httpTTS, decodeAudio, type HttpSTTOptions, type HttpTTSJsonReply, type HttpTTSOptions } from './providers/http.js'
export { webAudioPlayer, planProsody, encodeWav, type ProsodyPlan, type WebAudioPlayerOptions } from './player.js'
export { websocketSTT, type StreamingResult, type WebSocketSTTOptions } from './providers/websocket.js'
export { httpEndOfTurn, type HttpEndOfTurnOptions } from './providers/end-of-turn.js'
export { textEchoFilter, echoCoverage, type TextEchoFilterOptions } from './providers/echo.js'
export {
  captureFloat,
  capturePcm16,
  detectEndOfSpeech,
  noiseFloorTracker,
  openMicrophone,
  resampleToWav,
  speechThreshold,
  type OpenMicrophoneOptions,
} from './providers/media.js'
export {
  classifyDeviceTier,
  matchesDevice,
  readDeviceCapabilities,
  selectByDevice,
  type CapabilityChoice,
  type DeviceCapabilities,
  type DeviceRequirement,
  type DeviceTier,
} from '@handsforbots/core'
export {
  assessNoise,
  checkNoise,
  createNoiseMeter,
  measureNoise,
  type CheckNoiseOptions,
  type MeasureNoiseOptions,
  type NoiseMeter,
  type NoiseReason,
  type NoiseReport,
  type NoiseThresholds,
  type NoiseVerdict,
} from './providers/noise.js'
export { createLevelGate, monitorLevel, type LevelGate, type LevelGateOptions, type LevelVerdict } from './providers/level.js'
export {
  alignWords,
  cleanTimedWords,
  decodeVttText,
  estimateWords,
  formatVttTime,
  normalizeWord,
  parseVttTime,
  parseWordVtt,
  splitWords,
  toWordVtt,
  voicedSpan,
  CHARS_PER_SECOND,
  MAX_TIMED_WORDS,
  type AlignOptions,
  type TimedWord,
  type WordQuality,
  type WordSource,
  type WordSpan,
  type WordTiming,
} from './words.js'
export type { ChunkRange, SpeechPosition, VoiceWordEvent } from './word-run.js'
export {
  DEFAULT_FILLER_FADE_OUT_MS,
  DEFAULT_FILLER_GRACE_MS,
  DEFAULT_FILLER_MAX_PER_TURN,
  DEFAULT_FILLER_PROBABILITY,
  DEFAULT_OPENING_DELAY_MS,
  DEFAULT_THINKING_DELAY_MS,
  type FillerMoment,
  type FillerMomentOptions,
  type FillerSkipReason,
  type FillerSound,
  type GeneratedFiller,
  type RecordedFiller,
  type VoiceFillerEvent,
  type VoiceFillersOptions,
} from './fillers.js'
export * from './types.js'
