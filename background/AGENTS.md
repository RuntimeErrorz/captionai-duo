# Background runtime invariants

- Keep request construction provider-neutral when the OpenAI-compatible contract
  suffices. Provider-specific fields need a current documented contract and a
  focused test.
- SSE events and JSONL records can split at any byte boundary. Commit only fully
  parsed, structurally validated records; retain usage-only events through stream
  completion.
- Cancellation, connect timeout, body timeout, HTTP failure, and Chromium
  transport failure are distinct states. Preserve their original diagnostics.
  Every extension-initiated abort (including connect and body timeouts) must
  call `markAiNetworkTraceStopped` before aborting so `webRequest` never
  shadows a timeout with `net::ERR_ABORTED`.
- Urgent playback may outrank speculative prefetch, but promotion must reuse safe
  in-flight work rather than duplicate it. Every retry sleep, RPM queue waiter,
  and in-flight coalesced batch (`AI_BATCH_INFLIGHT`) must honor per-caller
  `AbortSignal` cancellation without aborting sibling subscribers, fan out
  progress to all subscribers, and propagate live promotion into the RPM queue.
  Cancel tab-owned controllers on `chrome.tabs.onRemoved`.
- Never log Authorization headers, API keys, complete local profile objects, or
  unredacted provider error payloads that may echo credentials. Retain previously
  seen secrets across key rotations in memory, await debug-log hydration before
  re-sanitizing on `storage.onChanged`, and bound persisted session debug logs
  well below `chrome.storage.session` quota.
- Treat stored and incoming diagnostic entries as untrusted legacy data. Apply
  shared recursive redaction before persistence and again when exporting. Reject
  content-tab senders (`sender.tab`) on popup-only handlers (`getDebugLogs`,
  `clearDebugLogs`, `clearTranslationCache`, `getAiTokenUsage`,
  `resetAiTokenUsage`).
- `manifest.json` grants `https://*/*` at install time so HTTPS API endpoints
  work without extra prompts, while `http://localhost/*` and `http://127.0.0.1/*`
  stay in `optional_host_permissions` and are requested per origin from the
  popup. Do not broaden permissions beyond this contract without explicit review.
