// DeepSeek semantic timeline, commit and request pipeline.
"use strict";
function groupKey(gIdx) { return captionSession.cueVideoId + " g" + gIdx; }
function aiPauseAfter(list, index) {
  if (index >= list.length - 1) return Number.POSITIVE_INFINITY;
  return Math.max(0, Number(YTDS_SHARED.cuePauseMs(list[index], list[index + 1])) || 0);
}
function resetSemanticCommitTimeline() {
  const regions = captionSession.semanticCommitRegions;
  if (regions) regions.length = 0;
  else captionSession.semanticCommitRegions = [];
  const groupToRegion = captionSession.semanticGroupToCommitRegion;
  if (groupToRegion) groupToRegion.length = 0;
  else captionSession.semanticGroupToCommitRegion = [];
  const stateByRegion = captionSession.semanticCommitStateByRegion;
  if (stateByRegion) stateByRegion.clear();
  else captionSession.semanticCommitStateByRegion = new Map();
}

function buildSemanticCommitRegions() {
  resetSemanticCommitTimeline();
  if (!captionSession.sentGroups || !captionSession.sentGroups.length) return;
  const regions = captionSession.semanticCommitRegions || [];
  captionSession.semanticCommitRegions = regions;
  const groupToRegion = captionSession.semanticGroupToCommitRegion || [];
  captionSession.semanticGroupToCommitRegion = groupToRegion;
  let start = 0;
  for (let end = 0; end < captionSession.sentGroups.length; end++) {
    if (!captionSession.sentGroups[end].hardAfter && end < captionSession.sentGroups.length - 1) continue;
    const regionIndex = regions.length;
    regions.push({ start, end });
    for (let id = start; id <= end; id++) groupToRegion[id] = regionIndex;
    start = end + 1;
  }
}
// Preserve the player's cue timeline while exposing addressable lexical
// references. DeepSeek alone chooses semantic groups; local scopes only
// control preloading distance and pending-indicator stability.
function buildHybridCueGroups(list) {
  // A new cue timeline invalidates its lexical coordinates and immutable
  // commit cursors, even when YouTube reuses the same video id.
  resetCaptionSessionState("track-rebuild");
  const atoms = YTDS_SHARED.cueReferenceAtoms(list);
  captionSession.sentGroups = YTDS_SHARED.causalCueGroups(atoms);
  captionSession.cueToGroups = Array.from({ length: list.length }, () => []);
  for (let group = 0; group < captionSession.sentGroups.length; group++) {
    const sourceCueIndex = Number(atoms[group] && atoms[group].sourceCueIndex);
    if (!Number.isInteger(sourceCueIndex) || !captionSession.cueToGroups[sourceCueIndex]) continue;
    captionSession.sentGroups[group].startIdx = sourceCueIndex;
    captionSession.sentGroups[group].endIdx = sourceCueIndex;
    captionSession.cueToGroups[sourceCueIndex].push(group);
  }
  captionSession.cueToGroup = captionSession.cueToGroups.map((groups) => groups.length ? groups[0] : -1);
  captionSession.semanticBatchWindows = YTDS_SHARED.referenceBatchWindows(
    list, atoms, 0, 0, true,
    { coreItems: SEMANTIC_CORE_ITEMS, requestItems: SEMANTIC_CORE_ITEMS }
  );
  captionSession.semanticGroupToBatch = new Array(captionSession.sentGroups.length);
  const pauses = new Array(captionSession.sentGroups.length);
  for (let batchIndex = 0; batchIndex < captionSession.semanticBatchWindows.length; batchIndex++) {
    const batch = captionSession.semanticBatchWindows[batchIndex];
    for (let i = batch.start; i <= batch.end; i++) {
      captionSession.semanticGroupToBatch[i] = batchIndex;
      const atom = atoms[i] || {};
      const sourceCueIndex = captionSession.sentGroups[i].startIdx;
      const nextSourceCueIndex = i + 1 < captionSession.sentGroups.length ? captionSession.sentGroups[i + 1].startIdx : -1;
      const crossesCue = sourceCueIndex !== nextSourceCueIndex;
      const timingPauseMs = Math.max(0, Number(atom.pauseAfterMs) || 0);
      const rawCuePauseMs = crossesCue ? aiPauseAfter(list, sourceCueIndex) : 0;
      // A timed JSON3 atom has a more precise adjacent-onset signal than the
      // rolling caption window's display duration. A long raw-cue hole is the
      // exception: the final timed atom has no following word onset, but a
      // hard-sized hole is still an unambiguous semantic/display boundary.
      const hardRawCuePauseMs = Number.isFinite(rawCuePauseMs) &&
        rawCuePauseMs >= SEMANTIC_HARD_PAUSE_MS ? rawCuePauseMs : 0;
      pauses[i] = atom.timed === true
        ? Math.max(timingPauseMs, hardRawCuePauseMs)
        : crossesCue ? rawCuePauseMs : 0;
    }
  }
  // Soft and hard pauses are judged against this video's own rhythm.
  const { softMs, hardMs } = YTDS_SHARED.semanticPauseThresholds(
    pauses.filter(Number.isFinite), SEMANTIC_SOFT_PAUSE_MS, SEMANTIC_HARD_PAUSE_MS
  );
  for (let i = 0; i < captionSession.sentGroups.length; i++) {
    const pauseAfterMs = pauses[i];
    const pauseKind = YTDS_SHARED.semanticPauseKind(pauseAfterMs, softMs, hardMs);
    captionSession.sentGroups[i].pauseAfterMs = Number.isFinite(pauseAfterMs)
      ? Math.round(pauseAfterMs) : hardMs;
    captionSession.sentGroups[i].softAfter = pauseKind !== "none";
    captionSession.sentGroups[i].hardAfter = i >= captionSession.sentGroups.length - 1 ||
      pauseKind === "hard";
  }
  buildSemanticCommitRegions();
}
function aiBatchEntry(gIdx) {
  const group = captionSession.sentGroups[gIdx];
  return {
    id: String(gIdx),
    cueId: String(group.startIdx),
    text: group.text,
    startMs: Math.max(0, Math.round(group.start || 0)),
    endMs: Math.max(0, Math.round(group.end || group.start || 0)),
    pauseAfterMs: Math.max(0, Math.round(Number(group.pauseAfterMs) || 0)),
    softAfter: !!group.softAfter,
    hardAfter: !!group.hardAfter
  };
}
function aiCueContextEntry(cueIdx, temporal) {
  const cue = captionSession.cueList && captionSession.cueList[cueIdx];
  if (!cue) return null;
  return {
    id: `c${cueIdx}`,
    text: cue.text,
    temporal: temporal === "future" ? "future" : "past"
  };
}
function hashFnv1aParts(parts) {
  let hash = 2166136261;
  for (const part of parts) {
    const text = String(part == null ? "" : part);
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= 31;
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
function cueTrackFingerprint(videoId, trackKind, sourceLang, trackId, cues) {
  const parts = [videoId, trackKind, sourceLang, trackId, cues.length];
  for (const cue of cues) {
    parts.push(cue.start, cue.dur, cue.text);
    for (const part of Array.isArray(cue.parts) ? cue.parts : []) {
      parts.push(part && part.offsetMs, part && part.durationMs, part && part.text);
    }
  }
  return `${cues.length}:${hashFnv1aParts(parts)}`;
}
function aiContextsForRange(requestStart, requestEnd) {
  const startCue = Math.max(0,
    Number(captionSession.sentGroups[requestStart] && captionSession.sentGroups[requestStart].startIdx) || 0);
  const endCue = Math.max(startCue,
    Number(captionSession.sentGroups[requestEnd] && captionSession.sentGroups[requestEnd].endIdx) || startCue);
  const contextBefore = [];
  for (let i = Math.max(0, startCue - AI_CONTEXT_GROUPS); i < startCue; i++) {
    const entry = aiCueContextEntry(i, "past");
    if (entry) contextBefore.push(entry);
  }
  const contextAfter = [];
  for (let i = endCue + 1;
       i <= Math.min(captionSession.cueList.length - 1, endCue + AI_CONTEXT_GROUPS); i++) {
    const entry = aiCueContextEntry(i, "future");
    if (entry) contextAfter.push(entry);
  }
  return { contextBefore, contextAfter };
}
function semanticCommitState(regionIndex) {
  const regions = captionSession.semanticCommitRegions;
  const region = regions ? regions[regionIndex] : null;
  if (!region) return null;
  const stateByRegion = captionSession.semanticCommitStateByRegion;
  let state = stateByRegion ? stateByRegion.get(regionIndex) : null;
  if (!state && stateByRegion) {
    state = {
      ...YTDS_SHARED.commitStateCreate(region, aiConfiguredRequestItems()),
      prefetchResponses: new Map()
    };
    stateByRegion.set(regionIndex, state);
    if (typeof aiSkipCommittedBlock === "function") aiSkipCommittedBlock(regionIndex, state);
  }
  return state;
}

// Preserve a committable streamed prefix when a response fails or disconnects
// mid-stream. Never merge buffered progress onto an authoritative ok response
// (which may have rewound a suspect provisional unit), and never promote an
// uncommittable trailing guard over a real transport/provider error.
function aiResponseWithBufferedProgress(request, response, state) {
  if (response && response.ok && Array.isArray(response.translations)) return response;
  const buffered = Array.isArray(request && request.progressTranslations)
    ? request.progressTranslations : [];
  if (!buffered.length) return response;
  const cursor = state && Number.isInteger(Number(state.cursor))
    ? Number(state.cursor)
    : Number(request && request.requestStart);
  const fullRequestEnd = Number(request && request.requestEnd);
  const primaryEnd = Math.min(
    fullRequestEnd,
    Number.isInteger(request && request.limitEnd) ? request.limitEnd : fullRequestEnd
  );
  const limitEnd = Number.isInteger(request && request.limitEnd) ? request.limitEnd : primaryEnd;
  const byId = new Map();
  for (const item of buffered) {
    const id = Number(item && item.id);
    if (Number.isInteger(id) && (!Number.isInteger(fullRequestEnd) || id <= fullRequestEnd) && !byId.has(id)) {
      byId.set(id, item);
    }
  }
  if (!byId.size) return response;
  const allTranslations = Array.from(byId.values()).sort((a, b) => Number(a.id) - Number(b.id));
  const primaryCandidate = allTranslations.filter((item) =>
    !Number.isInteger(primaryEnd) || Number(item.id) <= primaryEnd
  );
  // Keep whole units reaching cursor (including members < cursor) so
  // monotonicSemanticCommitPlan can reject units that straddle cursor.
  const primaryInput = Number.isInteger(cursor)
    ? aiAlignedRecoveryInput(primaryCandidate, cursor) : primaryCandidate;
  let primaryCommittable = false;
  if (primaryInput.length && Number.isInteger(cursor) && Number.isInteger(primaryEnd) &&
      cursor <= primaryEnd && typeof YTDS_SHARED.monotonicSemanticCommitPlan === "function") {
    const commitFloor = state && Number.isInteger(state.commitFloor) ? state.commitFloor : cursor;
    const guard = Number(request && request.effectiveGuardItems) || 0;
    const plan = YTDS_SHARED.monotonicSemanticCommitPlan(
      primaryInput, cursor, primaryEnd, limitEnd,
      guard, commitFloor, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS
    );
    primaryCommittable = plan.units.length > 0;
  } else if (primaryInput.length && (!Number.isInteger(cursor) || cursor <= primaryEnd)) {
    primaryCommittable = true;
  }
  const hasCommittableSpan = Array.isArray(request && request.spanRegions) &&
    request.spanRegions.some((span) => {
      const spanState = semanticCommitState(span.regionIndex);
      if (!spanState || spanState.cursor !== span.start) return false;
      const slice = allTranslations.filter((item) => {
        const id = Number(item.id);
        return id >= span.start && id <= span.end;
      });
      if (!slice.length) return false;
      if (typeof YTDS_SHARED.monotonicSemanticCommitPlan !== "function") return true;
      const spanGuard = YTDS_SHARED.semanticEffectiveGuardItems(
        span.end - span.start + 1, SEMANTIC_COMMIT_GUARD_ITEMS
      );
      const spanPlan = YTDS_SHARED.monotonicSemanticCommitPlan(
        slice, span.start, span.end, span.regionEnd,
        spanGuard, spanState.commitFloor, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS
      );
      return spanPlan.units.length > 0;
    });
  if (!primaryCommittable && !hasCommittableSpan) return response;
  return {
    ...(response && typeof response === "object" ? response : {}),
    ...(response && response.error !== undefined ? { error: response.error } : {}),
    ...(response && response.errorCode !== undefined ? { errorCode: response.errorCode } : {}),
    ...(response && response.providerCode !== undefined ? { providerCode: response.providerCode } : {}),
    ...(response && response.streamError !== undefined ? { streamError: response.streamError } : {}),
    ok: true,
    translations: allTranslations,
    partial: true
  };
}

function reseedSemanticCommitState(regionIndex, targetGroup, forceReplace) {
  const regions = captionSession.semanticCommitRegions;
  const region = regions ? regions[regionIndex] : null;
  const state = semanticCommitState(regionIndex);
  if (!region || !state) return state;
  const exhausted = captionSession.semanticExhaustedRegions;
  if (exhausted) exhausted.delete(regionIndex);
  const visibleErrors = captionSession.semanticVisibleErrors;
  if (visibleErrors) visibleErrors.delete(regionIndex);
  let effectiveTarget = targetGroup;
  while (effectiveTarget <= region.end && captionSession.transCache.has(groupKey(effectiveTarget))) {
    effectiveTarget++;
  }
  if (effectiveTarget > region.end) {
    YTDS_SHARED.commitStateComplete(state, region);
    return state;
  }
  let requestStart = Math.max(region.start, effectiveTarget - aiSeekBacktrackItems());
  // A previously committed unit immediately to the left is already a proven
  // semantic boundary. Start after it instead of inventing another guard.
  for (let id = effectiveTarget - 1; id >= requestStart; id--) {
    if (captionSession.transCache.has(groupKey(id))) {
      requestStart = id + 1;
      break;
    }
  }
  let limitEnd = region.end;
  for (let id = effectiveTarget; id <= region.end; id++) {
    if (captionSession.transCache.has(groupKey(id))) {
      limitEnd = id - 1;
      break;
    }
  }
  // A live writer that already starts at the reseed position and reaches the
  // target is exactly the request a reseed would send: keep it — unless the
  // caller is explicitly replacing a stuck or stale writer.
  const liveWriter = captionSession.semanticRequestMeta.get(`dsb:${regionIndex}`);
  if (!forceReplace && liveWriter && !liveWriter.prefetch && Number(liveWriter.requestStart) === requestStart &&
      Number(liveWriter.requestEnd) >= effectiveTarget && state.cursor === requestStart &&
      liveWriter.reqEpoch === captionSession.cueEpoch && isCaptionSessionCurrent(liveWriter.sessionToken)) {
    if (!liveWriter.reseedKept) {
      liveWriter.reseedKept = true;
      emitDebug("semantic-reseed-kept-live-writer", {
        regionIndex, targetGroup: effectiveTarget, requestId: liveWriter.requestId
      });
    }
    return state;
  }
  // Replace only the stalled writer; preserve future ranges that still reach the new cursor.
  cancelAiRegionRequests(regionIndex, requestStart, forceReplace ? "stuck-writer" : "");
  const provenLeftBoundary = requestStart === region.start ||
    (requestStart > region.start && captionSession.transCache.has(groupKey(requestStart - 1)));
  YTDS_SHARED.commitStateReseed(state, requestStart,
    provenLeftBoundary ? requestStart : Math.min(effectiveTarget, requestStart + AI_SEEK_LEFT_GUARD_ITEMS),
    Math.max(effectiveTarget, limitEnd), aiConfiguredRequestItems());
  emitDebug("semantic-commit-reseeded", {
    regionIndex,
    targetGroup: effectiveTarget,
    requestStart,
    commitFloor: state.commitFloor,
    limitEnd: state.limitEnd,
    provenLeftBoundary
  });
  return state;
}
function canContinueAiInflight(regionIndex, state, targetGroup) {
  const request = captionSession.semanticRequestMeta.get(`dsb:${regionIndex}`);
  // Ownership is the session token (rotated on every focus change), so a
  // request adopted across a seek keeps its transport focusGeneration.
  if (!request || !state || request.reqEpoch !== captionSession.cueEpoch ||
      !isCaptionSessionCurrent(request.sessionToken)) return false;
  // Normal or accelerated playback may overtake the private guard just before
  // a response completes. Preserve that response when the new target is close
  // enough for its committed prefix plus one continuation request to reach.
  // A real random seek changes focus generation after seek settlement and is
  // still free to reseed immediately.
  if (aiRequestIsStaleForTarget(request, targetGroup)) return false;
  if (aiRequestIsPlaybackLagging(request, state, targetGroup)) return false;
  const commitStart = Number.isInteger(Number(state.commitFloor))
    ? Math.max(Number(state.cursor), Number(state.commitFloor))
    : Number(state.cursor);
  return targetGroup >= commitStart &&
    targetGroup <= request.requestEnd + aiUrgentTargetTailItems();
}

function commitSemanticResponsePrefix(
  regionIndex, requestStart, requestEnd, commitFloor, limitEnd, translations, guardItems,
  minimumRunwayItems, requestId
) {
  const runwayRequirement = minimumRunwayItems == null ? 0 : minimumRunwayItems;
  if (requestEnd < limitEnd && requestEnd - requestStart + 1 <= runwayRequirement) {
    emitDebug("semantic-commit-subrunway-request", {
      regionIndex, requestStart, requestEnd, limitEnd, minimumRunwayItems: runwayRequirement
    });
  }
  const plan = YTDS_SHARED.monotonicSemanticCommitPlan(
    translations, requestStart, requestEnd, limitEnd,
    guardItems, commitFloor,
    runwayRequirement
  );
  if (!plan.units.length) return requestStart;

  const byUnit = new Map();
  for (const item of plan.translations) {
    const unitId = String(item.unitId || `semantic-${item.id}-${item.id}`);
    const unit = byUnit.get(unitId) || { unitId, members: [], translation: "", alignedChunks: null };
    unit.members.push(Number(item.id));
    if (!unit.translation) unit.translation = YTDS_SHARED.normalizeTranslatedText(item.translation);
    if (!unit.alignedChunks && Array.isArray(item.alignedChunks)) {
      unit.alignedChunks = item.alignedChunks.map((chunk) => ({
        ids: Array.isArray(chunk && chunk.ids) ? chunk.ids.map(String) : [],
        translation: YTDS_SHARED.normalizeTranslatedText(chunk && chunk.translation), sentenceBoundaryAfter: chunk && chunk.sentenceBoundaryAfter === true
      })).filter((chunk) => chunk.ids.length && chunk.translation);
    }
    byUnit.set(unitId, unit);
  }
  const units = Array.from(byUnit.values()).sort((a, b) => a.members[0] - b.members[0]);
  let expected = plan.commitStart;
  for (const unit of units) {
    unit.members.sort((a, b) => a - b);
    if (!unit.translation || unit.members[0] !== expected) return requestStart;
    const parts = unit.members.map((id) => captionSession.sentGroups[id]).filter(Boolean);
    if (parts.length !== unit.members.length) return requestStart;
    unit.source = mergeCueTexts(parts);
    for (const id of unit.members) {
      const unitCache = captionSession.semanticUnitCache;
      if (captionSession.transCache.has(groupKey(id)) || (unitCache && unitCache.has(groupKey(id)))) {
        emitDebug("semantic-commit-invariant-violation", {
          regionIndex, requestStart, requestEnd, id, unitId: unit.unitId
        });
        return requestStart;
      }
    }
    expected = unit.members[unit.members.length - 1] + 1;
  }
  if (expected - 1 !== plan.commitThrough) return requestStart;

  const unitCache = captionSession.semanticUnitCache;
  const sourceCache = captionSession.semanticSourceCache;
  const chunkCache = captionSession.semanticAlignedChunksCache;
  for (const unit of units) {
    for (const id of unit.members) {
      const key = groupKey(id);
      captionSession.transCache.set(key, unit.translation);
      if (unitCache) unitCache.set(key, unit.unitId);
      if (sourceCache) sourceCache.set(key, unit.source);
    }
    if (unit.alignedChunks && unit.alignedChunks.length && chunkCache) {
      chunkCache.set(unit.unitId, unit.alignedChunks);
    }
  }
  cacheAiDisplayNeighborhood(units.flatMap((unit) => unit.members), true);
  if (typeof recordAiLedgerUnits === "function") recordAiLedgerUnits(units);
  captionSession.semanticLayoutWidth = semanticDisplayWidth();
  emitDebug("semantic-prefix-committed", {
    ...(requestId ? { requestId: String(requestId) } : {}),
    regionIndex,
    requestStart,
    requestEnd,
    guardStart: plan.guardStart,
    commitThrough: plan.commitThrough,
    carryStart: plan.carryStart,
    units: units.map((unit) => ({ unitId: unit.unitId, members: unit.members }))
  });
  return plan.carryStart;
}
function handleAiTranslationProgress(msg) {
  const found = aiRequestById(msg && msg.requestId);
  if (!found) {
    emitCaptionStateTransition("semantic-progress", "discarded", {
      requestId: String(msg && msg.requestId || ""),
      reason: "request-owner-missing"
    });
    return false;
  }
  const request = found.request;
  if (String(msg.videoId || "") !== request.reqVid ||
      Number(msg.focusGeneration) !== request.focusGeneration ||
      request.reqEpoch !== captionSession.cueEpoch || request.reqVid !== captionSession.cueVideoId ||
      !isCaptionSessionCurrent(request.sessionToken)) {
    emitCaptionStateTransition("semantic-progress", "discarded", {
      requestId: String(msg && msg.requestId || ""),
      reason: "session-track-or-focus-invalidated"
    });
    return false;
  }
  const incoming = Array.isArray(msg.translations) ? msg.translations.filter(Boolean) : [];
  if (!incoming.length) return false;
  // Delivery through chrome.tabs.sendMessage is asynchronous. Keep a small
  // id-keyed buffer so a duplicated or slightly reordered progress message
  // can never create a hole or overwrite an already committed unit.
  const byId = new Map();
  for (const item of request.progressTranslations) {
    const id = Number(item && item.id);
    if (Number.isInteger(id)) byId.set(id, item);
  }
  for (const item of incoming) {
    const id = Number(item && item.id);
    if (Number.isInteger(id) && id >= request.requestStart && id <= request.requestEnd) {
      byId.set(id, item);
    }
  }
  request.progressTranslations = Array.from(byId.values())
    .sort((a, b) => Number(a.id) - Number(b.id));
  // Unlike the commit buffer, this request-scoped copy is never trimmed until
  // the request settles. It preserves the complete outer semantic unit when
  // a later progress message starts after the current cursor; aligned-chunk
  // recovery needs that anchor to prove the model-owned boundaries are whole.
  const recoveryById = new Map();
  for (const item of (Array.isArray(request.progressRecoveryTranslations)
    ? request.progressRecoveryTranslations : [])) {
    const id = Number(item && item.id);
    if (Number.isInteger(id)) recoveryById.set(id, item);
  }
  for (const item of incoming) {
    const id = Number(item && item.id);
    if (Number.isInteger(id) && id >= request.requestStart && id <= request.requestEnd) {
      recoveryById.set(id, item);
    }
  }
  request.progressRecoveryTranslations = Array.from(recoveryById.values())
    .sort((a, b) => Number(a.id) - Number(b.id));

  const state = semanticCommitState(request.regionIndex);
  if (!state || state.cursor < request.requestStart || state.cursor > request.requestEnd) return false;
  // Whole units that reach the cursor, with any members before it, so the
  // commit plan sees where each unit really starts.
  const pending = aiAlignedRecoveryInput(request.progressTranslations, state.cursor);
  const previousCursor = state.cursor;
  let nextCursor = commitSemanticResponsePrefix(
    request.regionIndex, previousCursor, Math.min(request.requestEnd, request.limitEnd),
    state.commitFloor, request.limitEnd, pending, request.effectiveGuardItems,
    SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS, request.requestId
  );
  if ((!Number.isInteger(nextCursor) || nextCursor <= previousCursor) && request.urgent) {
    const recoveredTranslations = YTDS_SHARED.semanticUnitsFromAlignedChunks(
      aiAlignedRecoveryInput(request.progressRecoveryTranslations, previousCursor)
    );
    const recoveredCursor = commitSemanticResponsePrefix(
      request.regionIndex, previousCursor, Math.min(request.requestEnd, request.limitEnd),
      state.commitFloor, request.limitEnd, recoveredTranslations, request.effectiveGuardItems,
      SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS, request.requestId
    );
    if (Number.isInteger(recoveredCursor) && recoveredCursor > previousCursor) {
      nextCursor = recoveredCursor;
      emitDebug("semantic-aligned-chunk-progress-recovery", {
        regionIndex: request.regionIndex,
        requestStart: request.requestStart,
        requestEnd: request.requestEnd,
        previousCursor,
        nextCursor
      });
    }
  }
  if (!Number.isInteger(nextCursor) || nextCursor <= previousCursor) return false;
  if (captionSession.semanticVisibleErrors) captionSession.semanticVisibleErrors.delete(request.regionIndex);
  // Refresh lag grace only after the immutable commit cursor advanced. A
  // provisional/left-guard fragment must not make a stalled playback request
  // look healthy indefinitely.
  noteAiRequestProgress(request, nextCursor, true);
  YTDS_SHARED.commitStateAdvance(state, nextCursor, aiConfiguredRequestItems());
  if (typeof aiSkipCommittedBlock === "function") aiSkipCommittedBlock(request.regionIndex, state);
  reconcileAiPrefetchCandidates(state, state.cursor);
  captionSession.semanticExhaustedRegions.delete(request.regionIndex);
  request.progressTranslations = aiAlignedRecoveryInput(request.progressTranslations, state.cursor);
  captionSession.semanticRetryCounts.delete(aiBatchRetryKey(
    request.requestStart, request.requestEnd, request.reqVid, request.reqEpoch
  ));
  emitDebug("semantic-jsonl-progress-committed", {
    regionIndex: request.regionIndex,
    requestStart: request.requestStart,
    requestEnd: request.requestEnd,
    previousCursor,
    nextCursor
  });
  repaintActiveAiTranslation();
  return true;
}

// Semantic runway kept past the visible target, the same at every speed:
// simulated, the widest runway beat speed tiers with fewer requests.
function aiUrgentTargetTailItems() {
  return Math.min(aiMaxRequestItems(), AI_URGENT_TARGET_TAIL_ITEMS);
}

// A settled urgent request keeps the visible lane urgent while its target is
// still ahead of the cursor, at every playback speed.
function aiKeepUrgentLane(requestWasUrgent, state) {
  return !!requestWasUrgent && !!state &&
    state.cursor <= state.targetThrough && state.cursor <= state.limitEnd;
}

// Lookahead windows reach the whole runway past their start.
const AI_PREFETCH_WINDOW_EXTRA_ITEMS = 64;
function aiPrefetchWindowItems(targetTailItems) {
  const tailItems = Math.max(0, Math.floor(Number(targetTailItems) || 0));
  return Math.min(
    aiMaxRequestItems(),
    tailItems + SEMANTIC_COMMIT_GUARD_ITEMS + AI_PREFETCH_WINDOW_EXTRA_ITEMS
  );
}
function pumpAiCommitRegion(regionIndex, urgent, requestOptions) {
  if ((typeof settings === "object" && settings && settings.enabled === false) ||
      captionSession.semanticSeekSettling ||
      YTDS_SHARED.isSameLanguage(captionSession.cueSourceLang, settings.targetLang) ||
      (typeof aiLedgerBlocksRequests === "function" && aiLedgerBlocksRequests())) return;
  const regions = captionSession.semanticCommitRegions;
  const region = regions ? regions[regionIndex] : null;
  const state = semanticCommitState(regionIndex);
  if (!region || !state || !aiCommitPending(state)) return;
  const prefetched = takeAiPrefetchedResponse(state);
  if (prefetched) {
    handleAiBatchResult(prefetched.request, prefetched.response, null);
    return;
  }
  const requestStart = state.cursor;
  const spanningRequest = typeof aiSpanningRequestFor === "function"
    ? aiSpanningRequestFor(regionIndex, requestStart) : null;
  if (spanningRequest) {
    if (urgent && !spanningRequest.urgent && Number.isInteger(spanningRequest.regionIndex)) {
      beginAiRequest(`dsb:${spanningRequest.regionIndex}`, "commit",
        spanningRequest.requestStart, spanningRequest.requestEnd, true);
    }
    return;
  }
  const commitFloor = state.commitFloor;
  const limitEnd = state.limitEnd;
  const targetTailItems = aiUrgentTargetTailItems();
  const maxRequestItems = aiMaxRequestItems();
  const configuredItems = aiConfiguredRequestItems();
  // When a response had model deferrals, honor the shrunk window on the next
  // request instead of immediately overriding it back to configuredItems/304.
  const shrunk = !!state.deferralShrunk && !state.recoveryWindowItems &&
    Number.isFinite(Number(state.windowItems)) && Number(state.windowItems) > 0;
  const urgentItems = shrunk ? Math.min(configuredItems, Number(state.windowItems)) : configuredItems;
  const prefetchItems = shrunk
    ? Math.min(Number(state.windowItems), aiPrefetchWindowItems(targetTailItems))
    : aiPrefetchWindowItems(targetTailItems);
  const guardItems = Math.max(SEMANTIC_COMMIT_GUARD_ITEMS, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS);
  const plan = YTDS_SHARED.semanticCommitWindowPlan({
    state, urgent, requestStart, limitEnd,
    guardItems, minRunwayItems: SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS, maxRequestItems, targetTailItems,
    urgentWindowItems: urgentItems,
    urgentRequestItems: urgentItems,
    acceleratedPrefetchItems: prefetchItems
  });
  const requestUrgent = plan.requestUrgent;
  const inflightKey = `dsb:${regionIndex}`;
  const existingRequest = captionSession.semanticRequestMeta.get(inflightKey);
  if (captionSession.transInflight.has(inflightKey)) {
    if (requestUrgent && existingRequest && !existingRequest.urgent) {
      beginAiRequest(inflightKey, "commit", requestStart, existingRequest.requestEnd, true);
    }
    return;
  }
  const targetAwareItems = plan.targetAwareItems;
  let requestEnd = plan.requestEnd;
  // A window that reaches its true region end carries on into the following
  // regions nobody has started yet, for every provider.
  let spanRegions = requestEnd >= region.end && limitEnd >= region.end && typeof aiPlanRegionSpan === "function"
    ? aiPlanRegionSpan(regionIndex, requestStart, Math.max(targetAwareItems, aiConfiguredRequestItems()))
    : [];
  if (spanRegions.length) requestEnd = spanRegions[spanRegions.length - 1].end;
  const items = [];
  let currentChars = 0;
  for (let id = requestStart; id <= requestEnd; id++) {
    const entry = aiBatchEntry(id);
    const nextChars = String(entry.text || "").length;
    if (items.length && currentChars + nextChars > AI_MAX_CURRENT_CHARS) break;
    items.push(entry);
    currentChars += nextChars;
  }
  requestEnd = requestStart + items.length - 1;
  if (spanRegions.length) {
    const clampedSpans = [];
    for (const span of spanRegions) {
      if (span.start > requestEnd) break;
      const clampedEnd = Math.min(span.end, requestEnd);
      const spanLen = clampedEnd - span.start + 1;
      if (clampedEnd < span.regionEnd && spanLen <= SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS) {
        // Trim back before an uncommittable truncated trailing span.
        requestEnd = span.start - 1;
        items.length = Math.max(1, requestEnd - requestStart + 1);
        break;
      }
      clampedSpans.push({ ...span, end: clampedEnd });
    }
    spanRegions = clampedSpans;
  }
  const effectiveGuardItems = YTDS_SHARED.semanticEffectiveGuardItems(
    items.length, SEMANTIC_COMMIT_GUARD_ITEMS
  );
  const { contextBefore, contextAfter } = aiContextsForRange(requestStart, requestEnd);
  const requestId = beginAiRequest(
    inflightKey, "commit", requestStart, requestEnd, requestUrgent
  );
  if (!requestId) return;
  const reqVid = captionSession.cueVideoId;
  const reqEpoch = captionSession.cueEpoch;
  const requestSessionToken = captureCaptionSession();
  const liveRequest = captionSession.semanticRequestMeta.get(inflightKey);
  if (liveRequest && liveRequest.requestId === requestId) {
    Object.assign(liveRequest, {
      regionIndex,
      requestStart,
      requestEnd,
      commitFloor,
      limitEnd,
      effectiveGuardItems,
      reqVid,
      reqEpoch,
      sessionToken: requestSessionToken,
      focusGeneration: captionSession.semanticFocusGeneration,
      itemCount: items.length,
      targetAwareItems,
      maxRequestItems,
      spanRegions
    });
  }
  sendRuntimeMessage({
    type: "translateBatch",
    maxConcurrency: aiMaxConcurrency(),
    commitGuardLocal: typeof aiCommitGuardLocal === "function"
      ? (spanRegions.length
        ? aiSpanCommitGuardLocal(requestStart, spanRegions, effectiveGuardItems)
        : aiCommitGuardLocal(requestStart, requestEnd, limitEnd, effectiveGuardItems))
      : -1,
    debug: !!settings.debugEnabled,
    requestId,
    videoId: captionSession.cueVideoId,
    videoTimeMs: Math.round(((getVideo() && getVideo().currentTime) || 0) * 1000),
    targetLang: settings.targetLang,
    sourceLang: captionSession.cueSourceLang,
    coreStart: commitFloor,
    coreEnd: Math.min(plan.targetThrough, requestEnd),
    requestStart,
    requestEnd,
    bypassCache: !!(requestOptions && requestOptions.bypassCache),
    urgent: requestUrgent,
    focusGeneration: captionSession.semanticFocusGeneration,
    items,
    contextBefore,
    contextAfter
  }, (resp, runtimeError) => {
    const finishedRequest = finishAiRequest(inflightKey, requestId);
    if (!finishedRequest) return;
    // The owner's token, not the send-time token: a seek may adopt the request.
    if (!isCaptionSessionCurrent(finishedRequest.sessionToken)) {
      emitCaptionStateTransition("semantic-response", "discarded", {
        requestId,
        reason: "session-invalidated"
      });
      return;
    }
    handleAiBatchResult(finishedRequest, resp, runtimeError);
  });
}

function aiRequestBatch(gIdx, _includePredecessor = true, urgent = false, requestOptions) {
  if (YTDS_SHARED.isSameLanguage(captionSession.cueSourceLang, settings.targetLang) || captionSession.semanticSeekSettling) return;
  if (typeof aiLedgerBlocksRequests === "function" && aiLedgerBlocksRequests()) return;
  if (!captionSession.sentGroups || gIdx < 0 || gIdx >= captionSession.sentGroups.length) return;
  const groupToRegion = captionSession.semanticGroupToCommitRegion;
  const regionIndex = groupToRegion ? groupToRegion[gIdx] : undefined;
  const regions = captionSession.semanticCommitRegions;
  const region = regions && regionIndex != null ? regions[regionIndex] : null;
  let state = semanticCommitState(regionIndex);
  if (!region || !state) return;
  // Urgency belongs to the visible target. Once it is committed there is no
  // urgent work here; lookahead owns the runway. Otherwise a region whose
  // cursor lags far behind the target would be pumped urgently from there.
  if (urgent && captionSession.transCache.has(groupKey(gIdx)) &&
      !(requestOptions && requestOptions.bypassCache)) return;
  if (urgent) {
    // Regions playback has left are obsolete; the region it is in is not,
    // even when urgent work (a resumed retry) targets a later region.
    // Simulated seed 95096: a later region's retry cancelled the visible
    // region's writer, which was re-sent 24 ms later. Playback position, not
    // the active cue: between cues there is none.
    const video = typeof getVideo === "function" ? getVideo() : null;
    const playbackGroup = video && typeof aiGroupAtTime === "function"
      ? aiGroupAtTime(Number(video.currentTime) * 1000) : -1;
    const playbackRegion = Number.isInteger(playbackGroup) && playbackGroup >= 0 && groupToRegion
      ? groupToRegion[playbackGroup] : regionIndex;
    cancelAiRequestsBeforeRegion(Number.isInteger(playbackRegion)
      ? Math.min(regionIndex, playbackRegion) : regionIndex);
    cancelAiStaleSpeculativeRequests(regionIndex, gIdx);
  }
  const currentMissing = !captionSession.transCache.has(groupKey(gIdx));
  const targetTailItems = aiUrgentTargetTailItems();
  const commitRunway = Math.max(SEMANTIC_COMMIT_GUARD_ITEMS, SEMANTIC_MIN_COMMIT_RUNWAY_ITEMS);
  const urgentRequestItems = Math.max(
    aiConfiguredRequestItems(),
    targetTailItems + commitRunway
  );
  const maxRequestItems = aiMaxRequestItems();
  const randomAccessDistance = (urgent
    ? Math.min(maxRequestItems, urgentRequestItems) : maxRequestItems) -
    commitRunway;
  const shouldReseed = YTDS_SHARED.shouldReseedSemanticCommitState(
    currentMissing, gIdx, state, randomAccessDistance, urgent, captionSession.activeGroupIdx >= 0
  );
  const liveRequest = captionSession.semanticRequestMeta.get(`dsb:${regionIndex}`) ||
    (typeof aiSpanningRequestFor === "function" ? aiSpanningRequestFor(regionIndex, state.cursor) : null);
  const stalePrefetch = urgent && aiRequestIsStaleForTarget(liveRequest, gIdx);
  const playbackLagging = urgent && aiRequestIsPlaybackLagging(liveRequest, state, gIdx);
  if ((shouldReseed || stalePrefetch || playbackLagging) &&
      !canContinueAiInflight(regionIndex, state, gIdx)) {
    state = reseedSemanticCommitState(regionIndex, gIdx, !!(stalePrefetch || playbackLagging));
    if (stalePrefetch) emitDebug("semantic-stale-prefetch-reseed", {
      regionIndex, targetGroup: gIdx, requestEnd: liveRequest.requestEnd,
      ageMs: Math.max(0, Date.now() - Number(liveRequest.startedAt))
    });
    if (playbackLagging) emitDebug("semantic-playback-lag-reseed", {
      regionIndex, targetGroup: gIdx, requestEnd: liveRequest.requestEnd,
      cursor: state.cursor
    });
  } else if (shouldReseed) {
    emitDebug("semantic-reseed-deferred", {
      regionIndex,
      targetGroup: gIdx,
      cursor: state.cursor,
      requestId: (captionSession.semanticRequestMeta.get(`dsb:${regionIndex}`) || {}).requestId || ""
    });
  }
  if (captionSession.semanticExhaustedRegions.has(regionIndex)) return;
  const batchIndex = captionSession.semanticGroupToBatch[gIdx];
  const batch = captionSession.semanticBatchWindows[batchIndex];
  const targetThrough = Math.min(state.limitEnd, batch ? batch.end : gIdx);
  YTDS_SHARED.commitStateRaiseDemand(state, targetThrough, urgent ? gIdx : null);
  if (urgent && Number.isInteger(batchIndex)) captionSession.semanticFocusedBatchIndex = batchIndex;
  // Ahead of the cursor, the commit lane's lookahead owns the range.
  if (!urgent && gIdx > state.cursor) return;
  if (!urgent && (captionSession.activeGroupIdx >= 0
      ? groupToRegion && groupToRegion[captionSession.activeGroupIdx] !== regionIndex
      : regionIndex !== 0)) {
    return;
  }
  pumpAiCommitRegion(regionIndex, urgent, requestOptions);
}

