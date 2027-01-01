export { createH4B, H4B, type H4BOptions, type H4BSnapshot, type InputOptions } from './kernel.js'
export {
  definePlugin,
  PluginContext,
  API_VERSION,
  type Plugin,
  type PluginDefinition,
  type PluginFactory,
  withConsent,
} from './plugin.js'
export {
  consentText,
  parseConsentRules,
  selectConsentRules,
  type ConsentControl,
  type ConsentDecision,
  type ConsentOptions,
  type ConsentPurposeRule,
  type ConsentRules,
  type ConsentSnapshot,
  type ConsentState,
  type ConsentText,
} from './consent.js'
export { ActionRegistry, ActionError } from './actions.js'
export {
  citationSegments,
  citedSources,
  inlineCitations,
  isCitation,
  safeSourceUrl,
  sourcesOf,
  sourceGroups,
  sourceView,
  stripInlineCitations,
  toSourcePart,
  utf8OffsetToIndex,
  validCitations,
  type CitationSegment,
  type InlineCitationDropped,
  type InlineCitationsChunk,
  type InlineCitationsOptions,
  type SafeSourceUrlOptions,
  type SourceGroup,
  type SourceGroupLine,
  type SourceView,
} from './citations.js'
export {
  inlineMedia,
  isMediaPart,
  mediaOf,
  safeMediaUrl,
  stripInlineMedia,
  toMediaPart,
  type InlineMediaChunk,
  type InlineMediaOptions,
  type SafeMediaUrlOptions,
} from './media.js'
export {
  composeInline,
  DEFAULT_MAX_INLINE_ACTIONS,
  DEFAULT_MAX_INLINE_ARGS_DEPTH,
  DEFAULT_MAX_INLINE_MARKER_LENGTH,
  inlineActions,
  isInlineAction,
  stripInlineActions,
  toInlineAction,
  type ComposeInlineChunk,
  type ComposeInlineOptions,
  type InlineAction,
  type InlineActionRejected,
  type InlineActionRejectedReason,
  type InlineActionsChunk,
  type InlineActionsOptions,
} from './inline-actions.js'
export {
  cleanAttributes,
  isAttributeKey,
  isAttributeValue,
  MAX_ATTRIBUTE_LENGTH,
  MAX_ATTRIBUTES,
  mergeAttributes,
  pickVariant,
  type AttributeValue,
  type ConversationAttributes,
  type Exposure,
} from './attributes.js'
export {
  classifyDeviceTier,
  matchesDevice,
  readDeviceCapabilities,
  selectByDevice,
  type CapabilityChoice,
  type DeviceCapabilities,
  type DeviceRequirement,
  type DeviceTier,
} from './capabilities.js'
export { Conversation } from './conversation.js'
export {
  cleanPluginStates,
  EMPTY_PLUGIN_STATES,
  isJsonValue,
  isPlainObject,
  isPluginSlotKey,
  MAX_PLUGIN_SLOTS,
  MAX_PLUGIN_STATE_DEPTH,
  type PluginSlot,
  type PluginSlotOptions,
  type PluginSlotReason,
  type PluginStates,
} from './plugin-state.js'
export { EventBus, type Listener } from './events.js'
export { createId, setIdSource } from './id.js'
export { cloneJson } from './clone.js'
export { JsonSchemaValidationError, validateJsonSchema } from './json-schema.js'
export { parseSessionSnapshot, type ParseSessionSnapshotOptions } from './session-snapshot.js'
export { applyPatch } from './patch.js'
export { toJsonSchema, validate, ValidationError, type StandardSchemaV1 } from './standard-schema.js'
export type {
  ActionInvocation,
  Events,
  HookInterceptor,
  HookResult,
  Hooks,
  Interceptor,
  InterruptPoint,
  Services,
  TurnPhase,
  TurnResult,
  TurnStatus,
} from './registry.js'
export * from './types.js'
export { sameRetention, splitWords, storableSnapshot, textOf, type WordSpan } from './util.js'
