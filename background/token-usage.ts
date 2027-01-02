// Session AI token usage accounting.

import {
  normalizeAiTokenUsage,
  parseFiniteNumber
} from "../shared/core.ts";
import type { AiTokenUsage } from "../shared/types.ts";

const AI_TOKEN_USAGE_KEY = "ytdsAiTokenUsageV1";

export interface StoredAiTokenUsage extends AiTokenUsage {
  reportedRequests: number;
  unreportedRequests: number;
  updatedAt: number;
}

const sessionStore = (chrome.storage && chrome.storage.session) || null;

const emptyAiTokenUsage = (): StoredAiTokenUsage => ({
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  cacheHitTokens: 0,
  cacheMissTokens: 0,
  reasoningTokens: 0,
  reportedRequests: 0,
  unreportedRequests: 0,
  updatedAt: 0
});

let aiTokenUsage: StoredAiTokenUsage = emptyAiTokenUsage();
let aiTokenUsagePersist: Promise<unknown> = Promise.resolve();

const aiTokenUsageReady = sessionStore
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
    }).catch(() => {})
  : Promise.resolve();

function persistAiTokenUsage(snapshot: StoredAiTokenUsage): Promise<unknown> {
  if (!sessionStore) return Promise.resolve();
  aiTokenUsagePersist = aiTokenUsagePersist.catch(() => {}).then(() =>
    sessionStore.set({ [AI_TOKEN_USAGE_KEY]: snapshot })
  );
  return aiTokenUsagePersist.catch(() => {});
}

export async function recordAiTokenUsage(rawUsage: unknown): Promise<AiTokenUsage | null> {
  await aiTokenUsageReady;
  const usage = normalizeAiTokenUsage(rawUsage);
  if (usage) {
    for (const key of [
      "promptTokens", "completionTokens", "totalTokens",
      "cacheHitTokens", "cacheMissTokens", "reasoningTokens"
    ] as const) {
      aiTokenUsage[key] += usage[key];
    }
    aiTokenUsage.reportedRequests++;
  } else {
    aiTokenUsage.unreportedRequests++;
  }
  aiTokenUsage.updatedAt = Date.now();
  await persistAiTokenUsage({ ...aiTokenUsage });
  return usage;
}

export async function currentAiTokenUsage(): Promise<StoredAiTokenUsage> {
  await aiTokenUsageReady;
  return { ...aiTokenUsage };
}

export async function resetAiTokenUsage(): Promise<StoredAiTokenUsage> {
  await aiTokenUsageReady;
  aiTokenUsage = emptyAiTokenUsage();
  await persistAiTokenUsage({ ...aiTokenUsage });
  return { ...aiTokenUsage };
}
