// Session AI token usage accounting with per-provider/model breakdown and optional cost pricing.

import {
  normalizeAiBaseUrl,
  normalizeAiProviderType,
  normalizeAiTokenUsage,
  parseFiniteNumber
} from "../shared/core.ts";
import type {
  AiProviderType,
  AiTokenPricing,
  AiTokenScopeUsage,
  AiTokenUsage
} from "../shared/types.ts";
import type { AiTokenUsageMeta } from "./types.ts";

const AI_TOKEN_USAGE_KEY = "ytdsAiTokenUsageV1";
const AI_TOKEN_PRICING_KEY = "ytdsAiTokenPricingV1";
const MAX_USAGE_SCOPES = 40;
const MAX_PRICE_PER_MILLION = 10000;

export interface StoredAiTokenUsage extends AiTokenUsage {
  reportedRequests: number;
  unreportedRequests: number;
  updatedAt: number;
  byScope: Record<string, AiTokenScopeUsage>;
  pricing?: Record<string, AiTokenPricing>;
}

const sessionStore = (chrome.storage && chrome.storage.session) || null;
const localStore = (chrome.storage && chrome.storage.local) || null;

const emptyAiTokenUsage = (): StoredAiTokenUsage => ({
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  cacheHitTokens: 0,
  cacheMissTokens: 0,
  reasoningTokens: 0,
  reportedRequests: 0,
  unreportedRequests: 0,
  updatedAt: 0,
  byScope: {}
});

let aiTokenUsage: StoredAiTokenUsage = emptyAiTokenUsage();
let aiTokenPricing: Record<string, AiTokenPricing> = {};
let aiTokenUsagePersist: Promise<unknown> = Promise.resolve();
let aiTokenPricingPersist: Promise<unknown> = Promise.resolve();

function sanitizeCounter(value: unknown): number {
  const num = parseFiniteNumber(value);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0;
}

function sanitizePricingValue(value: unknown): number {
  const num = parseFiniteNumber(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.min(MAX_PRICE_PER_MILLION, Math.round(num * 10000) / 10000);
}

export function aiTokenScopeKey(meta: AiTokenUsageMeta | null | undefined): {
  key: string;
  provider: AiProviderType;
  baseUrlHost: string;
  model: string;
} | null {
  if (!meta || typeof meta !== "object") return null;
  const model = String(meta.model || "").trim().slice(0, 160);
  const baseUrl = normalizeAiBaseUrl(meta.baseUrl);
  let baseUrlHost = "";
  if (baseUrl) {
    try { baseUrlHost = new URL(baseUrl).host.toLowerCase(); } catch (_e) { baseUrlHost = ""; }
  }
  if (!model && !baseUrlHost) return null;
  const provider = normalizeAiProviderType(meta.providerType, "openai");
  const key = `${provider}|${baseUrlHost || "custom"}|${model || "unknown"}`;
  return { key, provider, baseUrlHost: baseUrlHost || "custom", model: model || "unknown" };
}

function normalizeScopeEntry(key: string, raw: unknown): AiTokenScopeUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const parts = key.split("|");
  const provider = normalizeAiProviderType(rec.provider || parts[0], "openai");
  const baseUrlHost = String(rec.baseUrlHost || parts[1] || "custom").slice(0, 128);
  const model = String(rec.model || parts.slice(2).join("|") || "unknown").slice(0, 160);
  const reportedResponses = sanitizeCounter(rec.reportedResponses);
  const unreportedResponses = sanitizeCounter(rec.unreportedResponses);
  const requests = sanitizeCounter(rec.requests) || (reportedResponses + unreportedResponses);
  return {
    scope: key.slice(0, 320),
    provider,
    baseUrlHost,
    model,
    promptTokens: sanitizeCounter(rec.promptTokens),
    completionTokens: sanitizeCounter(rec.completionTokens),
    totalTokens: sanitizeCounter(rec.totalTokens),
    cacheHitTokens: sanitizeCounter(rec.cacheHitTokens),
    cacheMissTokens: sanitizeCounter(rec.cacheMissTokens),
    reasoningTokens: sanitizeCounter(rec.reasoningTokens),
    requests,
    reportedResponses,
    unreportedResponses,
    updatedAt: sanitizeCounter(rec.updatedAt)
  };
}

function pruneScopes(byScope: Record<string, AiTokenScopeUsage>): Record<string, AiTokenScopeUsage> {
  const entries = Object.entries(byScope);
  if (entries.length <= MAX_USAGE_SCOPES) return byScope;
  entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  return Object.fromEntries(entries.slice(0, MAX_USAGE_SCOPES));
}

function normalizePricingMap(raw: unknown): Record<string, AiTokenPricing> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, AiTokenPricing> = {};
  for (const [scope, entry] of Object.entries(raw as Record<string, unknown>).slice(0, 80)) {
    if (!scope || typeof scope !== "string" || !entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const inputPerMillion = sanitizePricingValue(rec.inputPerMillion);
    const outputPerMillion = sanitizePricingValue(rec.outputPerMillion);
    if (inputPerMillion <= 0 && outputPerMillion <= 0) continue;
    const cachedRaw = parseFiniteNumber(rec.cacheHitPerMillion);
    out[scope.slice(0, 320)] = {
      inputPerMillion,
      outputPerMillion,
      ...(Number.isFinite(cachedRaw) && cachedRaw >= 0
        ? { cacheHitPerMillion: sanitizePricingValue(cachedRaw) } : {})
    };
  }
  return out;
}

const aiTokenUsageReady = Promise.all([
  sessionStore
    ? sessionStore.get({ [AI_TOKEN_USAGE_KEY]: null }).then((got) => {
        const stored = got && (got[AI_TOKEN_USAGE_KEY] as Record<string, unknown> | null);
        if (!stored || typeof stored !== "object") return;
        for (const key of [
          "promptTokens", "completionTokens", "totalTokens",
          "cacheHitTokens", "cacheMissTokens", "reasoningTokens",
          "reportedRequests", "unreportedRequests", "updatedAt"
        ] as const) {
          const value = parseFiniteNumber(stored[key]);
          if (Number.isFinite(value)) aiTokenUsage[key] = Math.max(0, Math.round(value));
        }
        if (stored.byScope && typeof stored.byScope === "object" && !Array.isArray(stored.byScope)) {
          const hydrated: Record<string, AiTokenScopeUsage> = {};
          for (const [scopeKey, rawScope] of Object.entries(stored.byScope as Record<string, unknown>)) {
            const clean = normalizeScopeEntry(scopeKey, rawScope);
            if (clean) hydrated[clean.scope] = clean;
          }
          aiTokenUsage.byScope = pruneScopes(hydrated);
        }
      }).catch(() => {})
    : Promise.resolve(),
  localStore
    ? localStore.get({ [AI_TOKEN_PRICING_KEY]: {} }).then((got) => {
        aiTokenPricing = normalizePricingMap(got && got[AI_TOKEN_PRICING_KEY]);
      }).catch(() => {})
    : Promise.resolve()
]);

function cloneUsageSnapshot(): StoredAiTokenUsage {
  const byScope: Record<string, AiTokenScopeUsage> = {};
  for (const [k, v] of Object.entries(aiTokenUsage.byScope)) {
    byScope[k] = { ...v };
  }
  const pricing: Record<string, AiTokenPricing> = {};
  for (const [k, v] of Object.entries(aiTokenPricing)) {
    pricing[k] = { ...v };
  }
  return {
    promptTokens: aiTokenUsage.promptTokens,
    completionTokens: aiTokenUsage.completionTokens,
    totalTokens: aiTokenUsage.totalTokens,
    cacheHitTokens: aiTokenUsage.cacheHitTokens,
    cacheMissTokens: aiTokenUsage.cacheMissTokens,
    reasoningTokens: aiTokenUsage.reasoningTokens,
    reportedRequests: aiTokenUsage.reportedRequests,
    unreportedRequests: aiTokenUsage.unreportedRequests,
    updatedAt: aiTokenUsage.updatedAt,
    byScope,
    pricing
  };
}

function persistAiTokenUsage(snapshot: StoredAiTokenUsage): Promise<unknown> {
  if (!sessionStore) return Promise.resolve();
  const toStore = {
    promptTokens: snapshot.promptTokens,
    completionTokens: snapshot.completionTokens,
    totalTokens: snapshot.totalTokens,
    cacheHitTokens: snapshot.cacheHitTokens,
    cacheMissTokens: snapshot.cacheMissTokens,
    reasoningTokens: snapshot.reasoningTokens,
    reportedRequests: snapshot.reportedRequests,
    unreportedRequests: snapshot.unreportedRequests,
    updatedAt: snapshot.updatedAt,
    byScope: snapshot.byScope
  };
  aiTokenUsagePersist = aiTokenUsagePersist.catch(() => {}).then(() =>
    sessionStore.set({ [AI_TOKEN_USAGE_KEY]: toStore })
  );
  return aiTokenUsagePersist.catch(() => {});
}

export async function recordAiTokenUsage(
  rawUsage: unknown,
  meta?: AiTokenUsageMeta | null
): Promise<AiTokenUsage | null> {
  await aiTokenUsageReady;
  const usage = normalizeAiTokenUsage(rawUsage);
  const now = Date.now();
  const scopeInfo = aiTokenScopeKey(meta);
  let scopeEntry: AiTokenScopeUsage | null = null;
  if (scopeInfo) {
    scopeEntry = aiTokenUsage.byScope[scopeInfo.key] || {
      scope: scopeInfo.key,
      provider: scopeInfo.provider,
      baseUrlHost: scopeInfo.baseUrlHost,
      model: scopeInfo.model,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      reasoningTokens: 0,
      requests: 0,
      reportedResponses: 0,
      unreportedResponses: 0,
      updatedAt: now
    };
  }
  if (usage) {
    for (const key of [
      "promptTokens", "completionTokens", "totalTokens",
      "cacheHitTokens", "cacheMissTokens", "reasoningTokens"
    ] as const) {
      aiTokenUsage[key] += usage[key];
      if (scopeEntry) scopeEntry[key] += usage[key];
    }
    aiTokenUsage.reportedRequests++;
    if (scopeEntry) {
      scopeEntry.requests++;
      scopeEntry.reportedResponses++;
    }
  } else {
    aiTokenUsage.unreportedRequests++;
    if (scopeEntry) {
      scopeEntry.requests++;
      scopeEntry.unreportedResponses++;
    }
  }
  aiTokenUsage.updatedAt = now;
  if (scopeEntry && scopeInfo) {
    scopeEntry.updatedAt = now;
    aiTokenUsage.byScope[scopeInfo.key] = scopeEntry;
    aiTokenUsage.byScope = pruneScopes(aiTokenUsage.byScope);
  }
  await persistAiTokenUsage(cloneUsageSnapshot());
  return usage;
}

export async function currentAiTokenUsage(): Promise<StoredAiTokenUsage> {
  await aiTokenUsageReady;
  return cloneUsageSnapshot();
}

export async function resetAiTokenUsage(): Promise<StoredAiTokenUsage> {
  await aiTokenUsageReady;
  aiTokenUsage = emptyAiTokenUsage();
  await persistAiTokenUsage(cloneUsageSnapshot());
  return cloneUsageSnapshot();
}

export async function setAiTokenPricing(
  scopeValue: unknown,
  pricingValue: unknown
): Promise<StoredAiTokenUsage> {
  await aiTokenUsageReady;
  const scope = String(scopeValue || "").trim().slice(0, 320);
  if (scope) {
    const rec = pricingValue && typeof pricingValue === "object"
      ? (pricingValue as Record<string, unknown>) : null;
    const inputPerMillion = rec ? sanitizePricingValue(rec.inputPerMillion) : 0;
    const outputPerMillion = rec ? sanitizePricingValue(rec.outputPerMillion) : 0;
    const cachedRaw = rec ? parseFiniteNumber(rec.cacheHitPerMillion) : NaN;
    if (inputPerMillion <= 0 && outputPerMillion <= 0) {
      delete aiTokenPricing[scope];
    } else {
      aiTokenPricing[scope] = {
        inputPerMillion,
        outputPerMillion,
        ...(Number.isFinite(cachedRaw) && cachedRaw >= 0
          ? { cacheHitPerMillion: sanitizePricingValue(cachedRaw) } : {})
      };
    }
    if (localStore) {
      const snapshot = { ...aiTokenPricing };
      aiTokenPricingPersist = aiTokenPricingPersist.catch(() => {}).then(() =>
        localStore.set({ [AI_TOKEN_PRICING_KEY]: snapshot })
      );
      await aiTokenPricingPersist.catch(() => {});
    }
  }
  return cloneUsageSnapshot();
}
