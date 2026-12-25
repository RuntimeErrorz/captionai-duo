// Shared constants, settings, API configuration and prompt context.
(() => {
  "use strict";
  if (globalThis.YTDS_SHARED) return;
  const internal = globalThis["__captionAiDuoSharedModulesV1__"];
  if (!internal) throw new Error("CaptionAI shared modules loaded out of order");

  const TARGET_LANGS = Object.freeze([
    "zh-CN", "en", "ja", "ko", "es", "fr", "de",
    "ru", "pt", "it", "ar", "hi", "id", "th", "vi"
  ]);
  const TARGET_LANG_SET = new Set(TARGET_LANGS);
  const AI_DEFAULT_BASE_URL = "https://api.deepseek.com";
  const AI_DEFAULT_MODEL = "deepseek-v4-flash";
  // The one request-size cap (items per request) for every lane, the popup
  // setting and the background validator.
  const AI_REQUEST_ITEMS_MAX = 320;
  // Identity of the translation prompt and output protocol. Response caches
  // and the per-video ledger are invalidated whenever it changes.
  const AI_PROMPT_CACHE_VERSION = "prompt-v35-line-discipline-jsonl";
  const AI_LEDGER_KEY_PREFIX = "aiLedgerV1:";
  const AI_LEDGER_INDEX_KEY = "aiLedgerIndexV1";
  const AI_CACHE_CLEAR_REVISION_KEY = "aiTranslationCacheRevision";
  const AI_EXTRA_BODY_MAX_CHARS = 4096;
  const AI_EXTRA_BODY_MAX_DEPTH = 8;
  const AI_EXTRA_BODY_MAX_KEYS = 128;
  const AI_EXTRA_BODY_FORBIDDEN_KEYS = new Set([
    "__proto__", "prototype", "constructor"
  ]);
  // These fields define the transport and the JSONL subtitle contract. Letting
  // arbitrary endpoint options replace them would make validation impossible.
  const AI_EXTRA_BODY_RESERVED_KEYS = new Set([
    "messages", "model", "stream", "max_tokens", "max_completion_tokens",
    "response_format", "tools", "tool_choice", "parallel_tool_calls", "n",
    "modalities", "audio"
  ]);

  const AI_MAX_RATE_LIMIT_RPM = 600;

  const DEFAULTS = Object.freeze({
    enabled: true,
    targetLang: "zh-CN",
    aiBaseUrl: AI_DEFAULT_BASE_URL,
    aiModel: AI_DEFAULT_MODEL,
    aiExtraBodyRevision: 0,
    aiContextPast: 1,
    aiContextFuture: 1,
    aiPrefetchBatches: 5,
    aiRequestItems: AI_REQUEST_ITEMS_MAX,
    aiRateLimitRpm: 0,
    aiMaxConcurrency: 4,
    debugEnabled: false,
    order: "trans-top",
    rowGap: 4,
    position: "bottom",
    posMode: "preset",
    posXpct: 50,
    posYpct: 90,
    showOriginal: true,
    origFont: "system",
    origSize: 24,
    origFullscreenSize: 34,
    origColor: "#ffffff",
    origBg: "#080808",
    origBgOpacity: 0,
    origStroke: "#000000",
    origStrokeOpacity: 1,
    origStrokeWidth: 4,
    showTranslation: true,
    transFont: "system",
    transSize: 24,
    transFullscreenSize: 34,
    transColor: "#ffffff",
    transBg: "#080808",
    transBgOpacity: 0,
    transStroke: "#000000",
    transStrokeOpacity: 1,
    transStrokeWidth: 4
  });

  const FONT_STACKS = Object.freeze({
    system:  'system-ui, -apple-system, "Segoe UI", sans-serif',
    roboto:  'Roboto, "YouTube Noto", sans-serif',
    noto:    '"Noto Sans", "YouTube Noto", sans-serif',
    arial:   'Arial, Helvetica, sans-serif',
    georgia: 'Georgia, "Times New Roman", serif',
    times:   '"Times New Roman", Times, serif',
    mono:    '"Courier New", ui-monospace, monospace',
    cjk:     '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
  });

  function normalizeTargetLang(value) {
    return TARGET_LANG_SET.has(value) ? value : DEFAULTS.targetLang;
  }

  function normalizeLanguageTag(value) {
    const tag = String(value || "").trim().replace(/_/g, "-").toLowerCase();
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/.test(tag)) return null;
    const parts = tag.split("-");
    return {
      tag,
      primary: parts[0],
      script: parts.slice(1).find((part) => /^[a-z]{4}$/.test(part)) || "",
      region: parts.slice(1).find((part) => /^(?:[a-z]{2}|\d{3})$/.test(part)) || ""
    };
  }

  function chineseScriptVariant(language) {
    if (!language || language.primary !== "zh") return "";
    if (language.script === "hans" ||
        ["cn", "sg", "my"].includes(language.region)) return "simplified";
    if (language.script === "hant" ||
        ["tw", "hk", "mo"].includes(language.region)) return "traditional";
    return "";
  }

  // Regional variants of a language use the same translation path. Chinese
  // script variants remain distinct because zh-CN targets simplified Chinese.
  // An empty/invalid source is not proof that the subtitle already uses the
  // target language.
  function isSameLanguage(sourceValue, targetValue) {
    const source = normalizeLanguageTag(sourceValue);
    const target = normalizeLanguageTag(targetValue);
    if (!source || !target || source.primary !== target.primary) return false;
    if (source.tag === target.tag || source.primary !== "zh") return true;
    const sourceVariant = chineseScriptVariant(source);
    const targetVariant = chineseScriptVariant(target);
    return !sourceVariant || !targetVariant || sourceVariant === targetVariant;
  }

  function isLocalAiHostname(hostname) {
    const host = String(hostname || "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1";
  }

  // API bases may include a compatibility prefix such as /v1. Remote endpoints
  // must use HTTPS; plain HTTP is accepted only for local model servers.
  // Returns "" for empty or invalid values; callers apply AI_DEFAULT_BASE_URL
  // explicitly when resolving defaults.
  function normalizeAiBaseUrl(value) {
    const raw = String(value == null ? "" : value).trim();
    if (!raw) return "";
    try {
      const url = new URL(raw);
      if (url.username || url.password || url.search || url.hash) return "";
      if (url.protocol !== "https:" &&
          !(url.protocol === "http:" && isLocalAiHostname(url.hostname))) return "";
      const pathname = url.pathname.replace(/\/{2,}/g, "/").replace(/\/$/, "");
      return `${url.origin}${pathname}`;
    } catch (_e) {
      return "";
    }
  }

  // Host permission covering one API base. Match patterns ignore ports, so
  // a local server on any port is covered by its scheme and hostname.
  function aiHostPermissionPattern(value) {
    const base = normalizeAiBaseUrl(value);
    if (!base) return "";
    try {
      const url = new URL(base);
      return `${url.protocol}//${url.hostname}/*`;
    } catch (_e) {
      return "";
    }
  }

  function aiEndpointKind(value) {
    const base = normalizeAiBaseUrl(value);
    if (!base) return "custom";
    try {
      return new URL(base).hostname.toLowerCase() === "api.deepseek.com"
        ? "deepseek" : "compatible";
    } catch (_e) {
      return "compatible";
    }
  }

  function aiChatCompletionsUrl(value) {
    const base = normalizeAiBaseUrl(value);
    if (!base) return "";
    return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
  }

  function aiCredentialScope(baseUrlValue) {
    const baseUrl = normalizeAiBaseUrl(baseUrlValue);
    if (!baseUrl) return "";
    if (aiEndpointKind(baseUrl) === "deepseek") return "deepseek";
    return `custom:${baseUrl}`;
  }

  function aiRequestProfileScope(baseUrlValue, modelValue) {
    const baseUrl = normalizeAiBaseUrl(baseUrlValue);
    const model = String(modelValue || "").trim().slice(0, 160);
    return baseUrl && model ? JSON.stringify([baseUrl, model]) : "";
  }

  function aiExtraBodyError(code, key) {
    return { ok: false, value: Object.create(null), canonical: "{}", error: code, key: key || "" };
  }

  // Parse untrusted user JSON into a null-prototype, deterministically ordered
  // tree. This both prevents prototype pollution and gives response-cache keys
  // a stable representation when the user only changes whitespace/key order.
  function parseAiExtraBody(value) {
    let parsed = value;
    if (typeof value === "string") {
      const source = value.trim();
      if (!source) return { ok: true, value: Object.create(null), canonical: "{}", error: "", key: "" };
      if (source.length > AI_EXTRA_BODY_MAX_CHARS) return aiExtraBodyError("tooLarge");
      try { parsed = JSON.parse(source); }
      catch (_e) { return aiExtraBodyError("invalidJson"); }
    }
    const isPlainObject = (node) => {
      if (!node || typeof node !== "object" || Array.isArray(node)) return false;
      const proto = Object.getPrototypeOf(node);
      return proto === null || Object.prototype.toString.call(node) === "[object Object]";
    };
    if (!isPlainObject(parsed)) {
      return aiExtraBodyError("rootObject");
    }

    let keyCount = 0;
    function copy(node, depth, topLevel) {
      if (node === null || typeof node === "string" || typeof node === "boolean") return node;
      if (typeof node === "number") {
        if (!Number.isFinite(node)) throw { code: "invalidValue" };
        return node;
      }
      if (!node || typeof node !== "object") throw { code: "invalidValue" };
      if (depth > AI_EXTRA_BODY_MAX_DEPTH) throw { code: "tooDeep" };
      if (Array.isArray(node)) return node.map((entry) => copy(entry, depth + 1, false));
      if (!isPlainObject(node)) throw { code: "invalidValue" };
      const out = Object.create(null);
      for (const key of Object.keys(node).sort()) {
        keyCount++;
        if (keyCount > AI_EXTRA_BODY_MAX_KEYS) throw { code: "tooManyKeys" };
        if (AI_EXTRA_BODY_FORBIDDEN_KEYS.has(key)) throw { code: "forbiddenKey", key };
        if (topLevel && AI_EXTRA_BODY_RESERVED_KEYS.has(key)) {
          throw { code: "reservedKey", key };
        }
        out[key] = copy(node[key], depth + 1, false);
      }
      return out;
    }

    try {
      const clean = copy(parsed, 0, true);
      const canonical = JSON.stringify(clean);
      if (canonical.length > AI_EXTRA_BODY_MAX_CHARS) return aiExtraBodyError("tooLarge");
      return { ok: true, value: clean, canonical, error: "", key: "" };
    } catch (err) {
      return aiExtraBodyError(err && err.code || "invalidValue", err && err.key);
    }
  }

  function aiCompletionText(payload) {
    const choice = payload && Array.isArray(payload.choices) && payload.choices[0];
    const content = choice && ((choice.message && choice.message.content) ||
      (choice.delta && choice.delta.content));
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((part) => typeof part === "string" ? part :
      part && typeof part.text === "string" ? part.text : "").join("");
  }

  // Error details cross the background/content boundary and may originate in
  // an untrusted provider response. Keep only short, code-shaped identifiers;
  // subtitles never receive a raw provider error body.
  function normalizedAiErrorCode(value) {
    const code = String(value == null ? "" : value).trim();
    return code.length <= 64 && /^[A-Za-z][A-Za-z0-9_.:-]*$/.test(code) ? code : "";
  }

  function aiErrorDescriptor(value) {
    const root = value && typeof value === "object" ? value : { message: value };
    const explicit = normalizedAiErrorCode(root.errorCode || root.error_code || root.code);
    const providerCode = normalizedAiErrorCode(root.providerCode || root.provider_code);
    let code = explicit;
    const status = Number(root.httpStatus != null ? root.httpStatus : root.status);
    if (!code && Number.isInteger(status) && status >= 100 && status <= 599) {
      code = `HTTP_${status}`;
    }
    if (!code) {
      const netText = String(root.netError || root.networkError || "");
      const match = netText.match(/\b(?:net::)?ERR_[A-Z0-9_]+\b/i);
      if (match) {
        const bare = match[0].replace(/^net::/i, "").toUpperCase();
        code = `net::${bare}`;
      }
    }
    if (!code && root.connectTimeout) code = "AI_CONNECT_TIMEOUT";
    if (!code && root.timeout) code = "AI_TIMEOUT";
    if (!code && root.cancelled) code = "AI_CANCELLED";
    if (!code && root.needsKey) code = "AI_KEY_MISSING";
    if (!code && root.needsPermission) code = "AI_HOST_PERMISSION_MISSING";
    if (!code && root.rateLimited) code = "AI_RATE_LIMITED";
    if (!code && root.netfail) code = "AI_NETWORK_ERROR";
    if (!code && root.segmentInvalid) code = "AI_SEMANTIC_INVALID";
    if (!code && root.streamError) code = "AI_JSONL_INVALID";
    const message = String(root.message || root.error || "").toLowerCase();
    if (!code) {
      const httpMatch = message.match(/\b(?:ai\s+)?http(?:\s+status)?\s*[:#]?\s*(\d{3})\b/);
      if (httpMatch) code = `HTTP_${httpMatch[1]}`;
    }
    if (!code && /no immutable semantic prefix/.test(message)) code = "AI_NO_PROGRESS";
    if (!code && /api key.*(?:not configured|missing)/.test(message)) code = "AI_KEY_MISSING";
    if (!code && /api key.*rejected|invalid api key/.test(message)) code = "AI_AUTH_REJECTED";
    if (!code && /timed out|timeout/.test(message)) code = "AI_TIMEOUT";
    if (!code && /invalid (?:completion |sse |jsonl? |semantic )?(?:json|response|stream)/.test(message)) {
      code = "AI_RESPONSE_INVALID";
    }
    if (!code && providerCode) code = providerCode;
    return Object.freeze({
      code: code || "AI_REQUEST_FAILED",
      providerCode: providerCode && providerCode !== code ? providerCode : ""
    });
  }

  // Keep the original short error message available to the subtitle renderer
  // when a provider did not supply a usable code. It still crosses the same
  // recursive redaction boundary as diagnostics and is bounded so an
  // untrusted provider response cannot become an unbounded caption.
  function aiErrorMessage(value, fallback) {
    const root = value && typeof value === "object" ? value : null;
    let raw = root
      ? (root.errorMessage || root.message || root.error || root.reason)
      : value;
    if (raw && typeof raw === "object") {
      raw = raw.message || raw.error || raw.reason || "";
    }
    const source = raw == null || raw === "" || typeof raw === "object" ? fallback : raw;
    if (source == null || source === "" || typeof source === "object") return "";
    const sanitize = internal.sanitizeDiagnosticValue;
    const safe = typeof sanitize === "function"
      ? sanitize(String(source), { maxStringChars: 600 })
      : String(source).slice(0, 600);
    return String(safe).replace(/[\r\n]+/g, " ").trim();
  }

  const AI_MAX_OUTPUT_TOKENS = 16384;
  const AI_DEFAULT_OUTPUT_TOKENS = 2048;
  const AI_CONTEXT_ITEM_OVERHEAD_CHARS = 32;
  const AI_DEFAULT_MAX_SOURCE_CHARS = 28000;

  function parseFiniteNumber(value) {
    if (value == null || typeof value === "boolean") return NaN;
    if (typeof value === "string" && value.trim() === "") return NaN;
    const num = Number(value);
    return Number.isFinite(num) ? num : NaN;
  }

  function firstTokenCount(...candidates) {
    for (const candidate of candidates) {
      const count = parseFiniteNumber(candidate);
      if (Number.isFinite(count)) return Math.max(0, Math.round(count));
    }
    return 0;
  }

  // Normalize OpenAI/DeepSeek/Gemini usage shapes without estimating missing
  // values. A null result means that the endpoint did not report token usage.
  function normalizeAiTokenUsage(value) {
    const root = value && typeof value === "object" ? value : null;
    const usage = root && (root.usage || root.usageMetadata || root.usage_metadata || root);
    if (!usage) return null;
    const hasReportedCount = [
      "prompt_tokens", "completion_tokens", "total_tokens",
      "input_tokens", "output_tokens", "total_input_tokens", "total_output_tokens",
      "promptTokenCount", "candidatesTokenCount", "totalTokenCount"
    ].some((key) => Number.isFinite(parseFiniteNumber(usage[key])));
    if (!hasReportedCount) return null;
    const promptTokens = firstTokenCount(
      usage.prompt_tokens, usage.input_tokens, usage.total_input_tokens, usage.promptTokenCount
    );
    const completionTokens = firstTokenCount(
      usage.completion_tokens, usage.output_tokens, usage.total_output_tokens, usage.candidatesTokenCount
    );
    const totalTokens = firstTokenCount(
      usage.total_tokens, usage.totalTokenCount, promptTokens + completionTokens
    );
    const promptDetails = usage.prompt_tokens_details &&
      typeof usage.prompt_tokens_details === "object" ? usage.prompt_tokens_details : {};
    const completionDetails = usage.completion_tokens_details &&
      typeof usage.completion_tokens_details === "object" ? usage.completion_tokens_details : {};
    const cacheHitTokens = firstTokenCount(
      usage.prompt_cache_hit_tokens, promptDetails.cached_tokens,
      usage.cachedContentTokenCount, usage.total_cached_tokens
    );
    const explicitMiss = parseFiniteNumber(usage.prompt_cache_miss_tokens);
    const cacheMissTokens = Number.isFinite(explicitMiss)
      ? Math.max(0, Math.round(explicitMiss))
      : Math.max(0, promptTokens - cacheHitTokens);
    const reasoningTokens = firstTokenCount(
      completionDetails.reasoning_tokens, usage.reasoning_tokens,
      usage.thoughtsTokenCount, usage.total_thought_tokens
    );
    return {
      promptTokens,
      completionTokens,
      totalTokens: totalTokens || promptTokens + completionTokens,
      cacheHitTokens,
      cacheMissTokens,
      reasoningTokens
    };
  }

  // Prompt-only compact rows. Full timing metadata remains local for
  // validation, rendering and SRT export; the model only needs a zero-based
  // position within this request, text, the following pause and whether that
  // edge is soft or hard. Absolute lexical IDs stay outside the model
  // protocol; omit trailing default fields because a zero pause and empty
  // boundary carry no additional information for the model.
  function compactAiPromptCueRows(itemsValue) {
    return (Array.isArray(itemsValue) ? itemsValue : []).filter(Boolean).map((item, index) => {
      const pause = parseFiniteNumber(item.pauseAfterMs);
      const pauseAfterMs = Number.isFinite(pause) ? Math.max(0, Math.round(pause)) : 0;
      const boundary = item.hardAfter ? "h" : item.softAfter ? "s" : "";
      const row = [index, String(item.text || "")];
      if (pauseAfterMs || boundary) row.push(pauseAfterMs);
      if (boundary) row.push(boundary);
      return row;
    });
  }

  function compactAiPromptContextRows(entriesValue) {
    return (Array.isArray(entriesValue) ? entriesValue : []).filter(Boolean).map((entry) => [
      String(entry.id || ""),
      String(entry.text || "")
    ]);
  }

  function aiChatCompletionBody(configValue, messages, maxTokens, temperature, optionsValue) {
    const config = configValue && typeof configValue === "object" ? configValue : {};
    const options = optionsValue && typeof optionsValue === "object" ? optionsValue : {};
    const endpointKind = aiEndpointKind(config.baseUrl);
    const parsedExtra = parseAiExtraBody(config.extraBody || {});
    const usesThinking = parsedExtra.ok && extraObjectUsesThinking(parsedExtra.value);
    const parsedMaxTokens = parseFiniteNumber(maxTokens);
    const resolvedMaxTokens = Math.max(
      1, Math.min(AI_MAX_OUTPUT_TOKENS, Math.round(
        Number.isFinite(parsedMaxTokens) ? parsedMaxTokens : AI_DEFAULT_OUTPUT_TOKENS
      ))
    );
    const resolvedTemperature = parseFiniteNumber(temperature);
    const body = {
      ...(endpointKind === "deepseek" ? {
        ...(!options.jsonLines ? { response_format: { type: "json_object" } } : {})
      } : {}),
      stream_options: { include_usage: true },
      ...(!usesThinking ? {
        temperature: Number.isFinite(resolvedTemperature) ? resolvedTemperature : 0.2
      } : {})
    };
    if (parsedExtra.ok) {
      for (const [key, value] of Object.entries(parsedExtra.value)) body[key] = value;
    }
    // Set protected transport/contract fields last so direct programmatic
    // callers remain safe even if validation rules evolve independently.
    body.messages = Array.isArray(messages) ? messages : [];
    body.max_tokens = resolvedMaxTokens;
    body.model = String(config.model || "").trim();
    body.stream = true;
    return body;
  }

  function extraObjectUsesThinking(extra) {
    if (!extra || typeof extra !== "object") return false;
    if (extra.enable_thinking === true || extra.thinking === true) return true;
    if (extra.thinking && typeof extra.thinking === "object") {
      const type = String(extra.thinking.type || "").trim().toLowerCase();
      if (type && !["disabled", "off", "none", "false"].includes(type)) return true;
    }
    if (Object.prototype.hasOwnProperty.call(extra, "reasoning_effort")) {
      const effort = String(extra.reasoning_effort || "").trim().toLowerCase();
      return !!effort && !["disabled", "off", "none", "false"].includes(effort);
    }
    return false;
  }

  function aiExtraBodyUsesThinking(value) {
    const parsed = parseAiExtraBody(value);
    return parsed.ok && extraObjectUsesThinking(parsed.value);
  }

  function normalizeAiPrefetchBatches(value, fallbackValue) {
    const count = parseFiniteNumber(value);
    const parsedFallback = parseFiniteNumber(fallbackValue);
    const fallback = Number.isFinite(parsedFallback) ? parsedFallback : DEFAULTS.aiPrefetchBatches;
    return Number.isFinite(count)
      ? Math.max(0, Math.min(10, Math.round(count)))
      : Math.max(0, Math.min(10, Math.round(fallback)));
  }

  function normalizeAiRequestItems(value, fallbackValue) {
    const items = parseFiniteNumber(value);
    const parsedFallback = parseFiniteNumber(fallbackValue);
    const fallback = Number.isFinite(parsedFallback) ? parsedFallback : DEFAULTS.aiRequestItems;
    return Number.isFinite(items)
      ? Math.max(32, Math.min(AI_REQUEST_ITEMS_MAX, Math.round(items)))
      : Math.max(32, Math.min(AI_REQUEST_ITEMS_MAX, Math.round(fallback)));
  }

  function aiRequestItemsLimit() {
    return AI_REQUEST_ITEMS_MAX;
  }

  // Requests per minute the provider allows; 0 means no client-side limit.
  function normalizeAiRateLimitRpm(value, fallbackValue) {
    const rpm = parseFiniteNumber(value);
    const fallback = parseFiniteNumber(fallbackValue);
    const chosen = Number.isFinite(rpm) ? rpm : Number.isFinite(fallback) ? fallback : 0;
    return Math.max(0, Math.min(AI_MAX_RATE_LIMIT_RPM, Math.round(chosen)));
  }

  // Requests one tab may have in flight at once. One slot always serves the
  // subtitle being watched; the rest run lookahead.
  const AI_MAX_CONCURRENCY = 16;
  function normalizeAiMaxConcurrency(value, fallbackValue) {
    const count = parseFiniteNumber(value);
    const fallback = parseFiniteNumber(fallbackValue);
    const chosen = Number.isFinite(count) ? count : Number.isFinite(fallback) ? fallback : 4;
    return Math.max(1, Math.min(AI_MAX_CONCURRENCY, Math.round(chosen)));
  }

  function normalizeAiContextCount(value, fallbackValue) {
    const count = parseFiniteNumber(value);
    const parsedFallback = parseFiniteNumber(fallbackValue);
    const fallback = Number.isFinite(parsedFallback) ? parsedFallback : 0;
    return Number.isFinite(count)
      ? Math.max(0, Math.min(20, Math.round(count)))
      : Math.max(0, Math.min(20, Math.round(fallback)));
  }

  function normalizedContextText(value) {
    let text = String(value || "").replace(/\s+/g, " ").trim();
    try { text = text.normalize("NFKC"); } catch (_e) { /* old JS engine */ }
    return text.toLocaleLowerCase();
  }

  function dedupeRollingContext(entriesValue, currentTextValue) {
    const entries = Array.isArray(entriesValue) ? entriesValue.filter(Boolean) : [];
    const current = normalizedContextText(currentTextValue);
    const out = [];
    for (const raw of entries) {
      const entry = { ...raw, text: String(raw.text || "").replace(/\s+/g, " ").trim() };
      const key = normalizedContextText(entry.text);
      if (!key || (key.length >= 4 && current.includes(key))) continue;
      const previous = out[out.length - 1];
      const previousKey = previous && normalizedContextText(previous.text);
      if (previousKey === key || (key.length >= 4 && previousKey && previousKey.includes(key))) continue;
      // Rolling ASR cues commonly grow by repeating the preceding text and
      // appending new words. Keep the newer, more informative form once.
      if (previousKey && previousKey.length >= 4 && key.includes(previousKey)) {
        out[out.length - 1] = entry;
      } else {
        out.push(entry);
      }
    }
    return out;
  }

  function preparePromptContexts(
    beforeValue, afterValue, pastCountValue, futureCountValue,
    currentItemsValue, maxSourceCharsValue
  ) {
    const pastCount = normalizeAiContextCount(pastCountValue, 0);
    const futureCount = normalizeAiContextCount(futureCountValue, 0);
    const currentItems = Array.isArray(currentItemsValue) ? currentItemsValue.filter(Boolean) : [];
    const currentText = currentItems.map((item) => String(item.text || "")).join(" ");
    const currentChars = currentItems.reduce(
      (sum, item) => sum + String(item.text || "").length + AI_CONTEXT_ITEM_OVERHEAD_CHARS, 0
    );
    const maxSourceChars = Math.max(
      1024, Math.floor(parseFiniteNumber(maxSourceCharsValue) || AI_DEFAULT_MAX_SOURCE_CHARS)
    );
    let remaining = Math.max(0, maxSourceChars - currentChars);
    const pastSlice = pastCount > 0 && Array.isArray(beforeValue) ? beforeValue.slice(-pastCount) : [];
    const pastCandidates = dedupeRollingContext(pastSlice, currentText);
    const futureCandidates = dedupeRollingContext(
      (Array.isArray(afterValue) ? afterValue : []).slice(0, futureCount), currentText
    );
    const past = [];
    const future = [];
    const seen = new Set();
    let pastIndex = pastCandidates.length - 1;
    let futureIndex = 0;
    let takePast = true;
    while (pastIndex >= 0 || futureIndex < futureCandidates.length) {
      let side;
      if ((takePast && pastIndex >= 0) || futureIndex >= futureCandidates.length) side = "past";
      else side = "future";
      const entry = side === "past" ? pastCandidates[pastIndex--] : futureCandidates[futureIndex++];
      takePast = !takePast;
      if (!entry) continue;
      const key = normalizedContextText(entry.text);
      if (!key || seen.has(key)) continue;
      const cost = String(entry.text || "").length + 64;
      if (cost > remaining) continue;
      seen.add(key);
      remaining -= cost;
      if (side === "past") past.unshift(entry);
      else future.push(entry);
    }
    return {
      past,
      future,
      currentChars,
      usedChars: Math.max(currentChars, maxSourceChars - remaining),
      maxSourceChars,
      droppedPast: Math.max(0, pastCandidates.length - past.length),
      droppedFuture: Math.max(0, futureCandidates.length - future.length)
    };
  }

  Object.assign(internal, {
    __parseFiniteNumber: parseFiniteNumber,
    normalizeAiRateLimitRpm,
    normalizeAiMaxConcurrency,
    aiHostPermissionPattern,
    TARGET_LANGS, AI_DEFAULT_BASE_URL, AI_DEFAULT_MODEL, AI_PROMPT_CACHE_VERSION,
    AI_LEDGER_KEY_PREFIX, AI_LEDGER_INDEX_KEY, AI_CACHE_CLEAR_REVISION_KEY, DEFAULTS, FONT_STACKS,
    normalizeTargetLang,
    isSameLanguage, normalizeAiBaseUrl, aiEndpointKind,
    aiChatCompletionsUrl, aiCredentialScope, aiRequestProfileScope,
    parseAiExtraBody, aiCompletionText, aiErrorDescriptor, aiErrorMessage,
    normalizeAiTokenUsage, compactAiPromptCueRows, compactAiPromptContextRows,
    aiExtraBodyUsesThinking,
    aiChatCompletionBody, normalizeAiPrefetchBatches, normalizeAiRequestItems, aiRequestItemsLimit, normalizeAiContextCount,
    preparePromptContexts
  });
})();
