// Facade re-exporting split video-metadata and two-layer glossary modules so
// existing callers across content/, background/, popup/, and shared/ keep stable imports.

export {
  MAX_VIDEO_METADATA_TITLE_CHARS,
  MAX_VIDEO_METADATA_CHANNEL_NAME_CHARS,
  MAX_VIDEO_METADATA_DESCRIPTION_CHARS,
  MAX_VIDEO_METADATA_CHAPTERS,
  MAX_VIDEO_METADATA_CHAPTER_TITLE_CHARS,
  MAX_VIDEO_METADATA_KEYWORDS,
  MAX_VIDEO_METADATA_KEYWORD_CHARS,
  MAX_PROMPT_VIDEO_METADATA_CHARS,
  MAX_PROMPT_DESCRIPTION_CHARS,
  MAX_PROMPT_CHAPTERS,
  MAX_PROMPT_CHAPTERS_CHARS,
  normalizeChannelId,
  formatTimestampClock,
  parseChaptersFromDescription,
  normalizeVideoMetadata,
  compressVideoDescription,
  compressVideoMetadataForPrompt
} from "./video-metadata.ts";

export {
  AI_CHANNEL_GLOSSARY_STORE_KEY,
  AI_TOPIC_GLOSSARY_STORE_KEY,
  AI_GLOSSARY_DISTILLED_VIDEOS_KEY,
  AI_VIDEO_TOPICS_CACHE_KEY,
  AI_CHANNEL_GLOSSARY_REVISION_KEY,
  MAX_GLOSSARY_CHANNELS,
  MAX_GLOSSARY_TOPICS,
  MAX_GLOSSARY_ENTRIES_PER_CHANNEL,
  MAX_GLOSSARY_ENTRIES_PER_TOPIC,
  MAX_GLOSSARY_TERM_CHARS,
  MAX_GLOSSARY_NOTE_CHARS,
  MAX_PROMPT_GLOSSARY_CHARS,
  MAX_EFFECTIVE_GLOSSARY_ENTRIES,
  MAX_TOPIC_GLOSSARY_MATCH_ENTRIES,
  normalizeChannelGlossaryEntries,
  parseChannelGlossaryText,
  formatChannelGlossaryText,
  normalizeChannelGlossaryStore,
  formatChannelGlossaryForPrompt,
  channelGlossaryFingerprint,
  buildSystemPromptWithContext,
  normalizeTopicSlug,
  normalizeTopicGlossaryStore,
  mergeGlossaryEntries,
  selectTopicGlossaryEntries,
  buildEffectiveGlossary,
  parseLockedTermClassificationResponse,
  parseGlossaryDistillationResponse,
  type GlossaryDistillationResult
} from "./glossary.ts";
