// Public barrel for cross-context shared helpers.

export * from "./types.ts";
export {
  videoIdFromUrl,
  isYoutubePageUrl,
  videoIdMatchesPageUrls,
  isAllowedTimedtextUrl
} from "./youtube-url.ts";
export { sanitizeDiagnosticValue } from "./diagnostics.ts";
export {
  TARGET_LANGS,
  AI_PROVIDER_TYPES,
  AI_DEFAULT_BASE_URL,
  AI_DEFAULT_MODEL,
  AI_PROMPT_CACHE_VERSION,
  AI_LEDGER_KEY_PREFIX,
  AI_LEDGER_INDEX_KEY,
  AI_CACHE_CLEAR_REVISION_KEY,
  DEFAULTS,
  FONT_STACKS,
  utf8ByteLength,
  normalizeAiProviderType,
  inferAiProviderType,
  normalizeTargetLang,
  scriptFamilyOf,
  isBicameralScript,
  isSameLanguage,
  normalizeAiBaseUrl,
  aiHostPermissionPattern,
  aiEndpointKind,
  aiChatCompletionsUrl,
  aiCredentialScope,
  aiRequestProfileScope,
  parseAiExtraBody,
  aiCompletionText,
  aiErrorDescriptor,
  aiErrorMessage,
  normalizeAiTokenUsage,
  compactAiPromptCueRows,
  compactAiPromptContextRows,
  aiExtraBodyUsesThinking,
  aiChatCompletionBody,
  normalizeAiPrefetchBatches,
  normalizeAiRequestItems,
  aiRequestItemsLimit,
  normalizeAiRateLimitRpm,
  normalizeAiMaxConcurrency,
  normalizeAiContextCount,
  preparePromptContexts
} from "./core.ts";
export {
  cuePauseMs,
  semanticPauseThresholds,
  semanticPauseKind,
  mergeTimedCueTexts,
  cueReferenceAtoms,
  referenceBatchWindows
} from "./cues.ts";
export {
  semanticEffectiveGuardItems,
  semanticCommitGuardStart,
  monotonicSemanticCommitPlan,
  shouldReseedSemanticCommitState,
  semanticCommitRequestPlan,
  semanticCommitWindowPlan,
  pendingTranslationScopeKey,
  aiConcurrencyStatus,
  commitStateCreate,
  commitStateAdvance,
  commitStateShrinkForDeferral,
  commitStateReseed,
  commitStateComplete,
  commitStateSkipCommitted,
  commitStateRaiseDemand,
  commitStateExtendLookahead,
  commitStateResetLookahead,
  commitStateDropDemand,
  commitStateNoProgress,
  commitStateViolations
} from "./commit-state.ts";
export {
  scheduleLatencyCreate,
  scheduleLatencyNote,
  scheduleLatencyEstimate,
  scheduleProgressFresh,
  scheduleFirstOverdue,
  scheduleWriterStuck
} from "./schedule.ts";
export {
  aiJsonlObjects,
  aiJsonlOpenUnitChunks,
  aiJsonlRecordFromLine
} from "./jsonl.ts";
export {
  normalizeTranslatedText,
  speakerSwitchSeparators,
  segmentedTranslationsFromJsonText,
  joinTranslatedParts
} from "./translation.ts";
export {
  createAiJsonlTranslationState,
  pushAiJsonlTranslationRecord,
  aiJsonlClosedSentencePrefixLength,
  aiJsonlLeadingRecordPrefix,
  rewindAiJsonlOverlappingUnit,
  aiJsonlTranslationResult
} from "./translation-jsonl.ts";
export {
  semanticUnitsFromAlignedChunks,
  alignedTranslationsFromJsonText
} from "./alignment.ts";
export {
  resolveFullscreenState,
  alignedChunkDisplayPlan,
  splitTextForDisplay,
  splitAlignedSentencesForDisplay,
  displayPageAssignments,
  semanticDisplayPlan,
  shouldBridgeSemanticCueGap,
  semanticDisplayClusters
} from "./display.ts";
export {
  causalCueGroups,
  aiSseEvents
} from "./stream.ts";
export {
  AI_CHANNEL_GLOSSARY_STORE_KEY,
  AI_TOPIC_GLOSSARY_STORE_KEY,
  AI_GLOSSARY_DISTILLED_VIDEOS_KEY,
  AI_VIDEO_TOPICS_CACHE_KEY,
  AI_CHANNEL_GLOSSARY_REVISION_KEY,
  normalizeChannelId,
  formatTimestampClock,
  parseChaptersFromDescription,
  normalizeVideoMetadata,
  compressVideoDescription,
  compressVideoMetadataForPrompt,
  normalizeChannelGlossaryEntries,
  parseChannelGlossaryText,
  formatChannelGlossaryText,
  normalizeChannelGlossaryStore,
  normalizeTopicSlug,
  normalizeTopicGlossaryStore,
  mergeGlossaryEntries,
  selectTopicGlossaryEntries,
  buildEffectiveGlossary,
  parseLockedTermClassificationResponse,
  parseGlossaryDistillationResponse,
  formatChannelGlossaryForPrompt,
  channelGlossaryFingerprint,
  buildSystemPromptWithContext
} from "./context-metadata.ts";
export {
  formatTranscriptTime,
  tokenizeTranscriptQuery,
  filterTranscriptEntries,
  activeTranscriptIndex,
  buildTranscriptMarkdown
} from "./transcript.ts";
