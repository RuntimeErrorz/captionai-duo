# Runtime architecture

This extension is authored in strict TypeScript ES modules (zero runtime
dependencies) and bundled with esbuild (`scripts/build.mjs`) into four isolated
IIFE bundles under `dist/`:

- `dist/inject.js` (`inject/index.ts`, MAIN world, `document_start`)
- `dist/content.js` (`content/index.ts`, ISOLATED world, `document_idle`)
- `dist/background.js` (`background/index.ts`, MV3 service worker)
- `dist/popup.js` (`popup/index.ts`, extension action popup)

Static assets (`manifest.json`, `popup.html`, `popup.css`, `content.css`,
`icons/`, `_locales/`) are copied into `dist/` on every build. Load `dist/` as
an unpacked extension in Chrome.

## Module boundaries

- `shared/` contains pure, cross-context TypeScript modules (`types.ts`,
  `youtube-url.ts`, `diagnostics.ts`, `core.ts`, `cues.ts`, `commit-state.ts`,
  `schedule.ts`, `jsonl.ts`, `translation.ts`, `translation-jsonl.ts`,
  `alignment.ts`, `display.ts`, `stream.ts`, `video-metadata.ts`,
  `glossary.ts`, `context-metadata.ts`, `transcript.ts`), including the
  mandatory diagnostic redaction boundary and script-family-aware validation.
  `shared/index.ts` re-exports the public API for tests and tooling.
- The MAIN world shares the page's JavaScript realm, so `inject/*` may import
  from `shared/` only via `MAIN_SHARED_FILES` (`shared/youtube-url.ts` plus
  type-only `shared/types.ts`). `scripts/check-architecture.js` enforces the
  full cross-world import matrix across all five worlds.
- `content/` contains the isolated-world subtitle runtime: shared types and
  simulator leaf hooks (`types.ts`, `dom-hooks.ts`), zero-upward-dependency
  session state and typed event bus (`session-state.ts`), subtitle overlay DOM
  and drag/style helpers (`overlay.ts`), UI settings state (`state-ui.ts`),
  unified watch-page `MutationObserver` host controller (`watch-host.ts`),
  YouTube CC auto-enable and timedtext recovery (`cue-recovery.ts`), player
  toggle (`player-toggle.ts`), session lifecycle transitions (`session.ts`),
  versioned diagnostics (`diagnostics.ts`), channel/topic glossary hydration and
  auto-distillation (`channel-glossary.ts`), scheduling policy
  (`semantic-policy.ts`), cue playback and seeking (`cue-playback.ts`), display
  pagination (`display.ts`), semantic request/retry ownership
  (`semantic-requests.ts`: the only writer of request owners and retry holds),
  batch-result commit and retry (`semantic-results.ts`), commit-lane lookahead
  and request-limited region spans (`semantic-lookahead.ts`), streamed JSONL
  progress recovery (`semantic-progress.ts`), semantic timeline and request
  pipeline (`semantic.ts`), targeted sentence/term re-translation
  (`semantic-retranslate.ts`), delta-flushing per-video translation ledger
  (`translation-ledger.ts`), transcript data, pure DOM builders, and
  incremental/virtualized sidebar (`transcript-data.ts`,
  `transcript-sidebar-dom.ts`, `transcript-sidebar.ts`), cue indicator
  (`cue-indicator.ts`), export (`export.ts`), `MessageChannel` + fallback bridge
  (`bridge.ts`), lifecycle (`lifecycle.ts`), production entry (`index.ts`), and
  simulator entry (`sim-entry.ts`).

## Translation pipeline invariants

- **Request ownership.** `semanticRequestMeta` holds live request owners;
  `transInflight` is every owner key plus retry holds. Only the ownership
  functions at the top of `content/semantic-requests.ts` change them, and a
  retry hold is a token only its own timer can release.
- **Seeks keep wanted work.** A seek keeps the commit writer covering the new
  target and every lookahead lane that runs from its region's cursor within
  reach, and drops all demand left by the previous focus.
- **One scheduling policy.** No provider, RPM threshold or playback-speed
  tier selects behavior. Every lane uses the request-items setting (cap
  320); lookahead depth and speculative lanes are round(rate + 1); the
  semantic runway is 224 items at every speed; seek backtrack is 64 / rate;
  a visible writer is rebuilt 48 items behind after 14 s (4 s after
  progress); connect deadlines start at 20 s and follow measured first
  bytes. Each value won a simulated matrix against the tiers it replaced
  (docs/VERIFIED_DEVELOPMENT.md).
- **Commit lanes change through transitions.** Each region's lane (cursor,
  commit floor, limit, demand, lookahead, window) changes only through the
  `commitState*` transitions in `shared/commit-state.ts`; a test forbids
  direct assignment in `content/`, and the simulator checks
  `commitStateViolations` for every lane at every step.
- **RPM is a window budget.** At most RPM requests start in any 63 s window
  (60 s plus 5%), with 250 ms between starts. Visible requests go first in
  the queue; a separate reserve for them was measured (8-60 RPM) and changed
  nothing, so there is none.
- **Prefetch runs only from lane cursors.** Lookahead advances each region's
  commit lane from its cursor; there are no mid-sentence speculative windows
  and no bridge windows sized to reach them (simulated: removing both cut
  requests 1-2% and stall 0.4-2.4%).
- **Blocks start at sentences.** A recovered alignment chunk carries its
  sentence start, so a committed block never opens mid-sentence.

- **Output protocol & multi-provider adapters.** Every provider gets the same
  prompt: one JSONL line per sentence, each chunk `[start,end,"translation"]`.
  The parser also tolerates end-only `[end,"translation"]` chunks (start implied
  by the previous chunk) and accepts closed sentences while their line is still
  streaming. `background/provider-adapters.ts` and `background/sse.ts` translate
  that protocol onto native endpoints (OpenAI Chat Completions, Anthropic
  Messages with prompt caching, Google Gemini native `streamGenerateContent`,
  and OpenAI Responses API) while surfacing inline `200 OK` SSE error frames.
- **Stuck is measured, not timed.** `schedule*` (`shared/schedule.ts`)
  decides when a writer is stuck from the provider's measured latency per
  endpoint and model: first streamed progress and committed items per
  second, sampled only from streamed progress (a cache hit or adopted
  prefetch arrives at once). A writer is replaced only when stuck; distance
  behind playback alone never restarts it, since a restart pays a fresh
  first byte. The background's whole-request deadline follows the same rule
  over complete responses.
- **Pauses are relative to the video.** `semanticPauseThresholds` raises the
  900 ms / 4000 ms soft and hard floors for a video whose routine pauses are
  long, so a slow speaker's ordinary pauses never become hard boundaries.
- **A one-word sentence overrun is trimmed by shape.** Models often end a
  chunk on the next sentence's opening word (15-17% of chunks in real Gemini
  replays; uncorrected, the judged segmentation fell from 4.98 to 4.18). The
  parser moves that word to the next unit when the item before it closes a
  sentence and it opens a capitalized word in a bicameral script, unless the
  closing token is abbreviation-shaped (a capital plus at most two letters, or
  initials). No word list is used.
- **Chunks tile exactly; a lost count is never healed.** A chunk that starts
  inside the previous one, or whose translation opens with clause
  punctuation (`，`, `、`, `;`, ...), shows the model's positions drifted from
  its text. Neither it nor the chunk before it is committed: the safe prefix
  ends before both, a still-provisional unit is taken back, and the next
  request resumes there. Measured on a real Gemini replay: 2 such drifts in
  11 requests, each of which had committed text into the wrong sentence.
- **Window decision.** `semanticCommitWindowPlan` (`shared/commit-state.ts`)
  decides each commit-lane request window from plain numbers. The content
  scheduler, the deterministic simulator (`tests/sim/`) and the tests all run
  it, so a scheduling change is measured exactly as it ships.
- **Ledger & versioned cache clearing.** Committed units are stored per video in
  `chrome.storage.local` under a key covering the caption track, target
  language, provider protocol, base URL, model, extra parameters, context sizes
  and `AI_PROMPT_CACHE_VERSION`, delta-flushed by `content/translation-ledger.ts`
  and serialized/merged across concurrent tabs by `background/ledger.ts`. Cache
  clears carry versioned `allRev` + per-video `byVideo` revisions so interleaved
  clears never resurrect cleared entries. A unit is reused only if its source
  text still matches. Requests wait for the ledger to load (at most 1.5 s), and
  a commit lane skips committed blocks instead of stopping at them. At most 60
  videos / ~4 MB (UTF-8 bytes) are kept, least recently written first out.
- **Single-writer glossary & targeted re-translation.** Glossary writes from
  popup, sidebar term-lock, and background auto-distillation all serialize
  through `background/glossary.ts` (`mutateGlossary` + `glossaryWriteChain`).
  `content/semantic-retranslate.ts` re-translates individual sidebar rows or
  newly term-locked sentences via `bypassCache: true` and updates in-memory
  caches, the translation ledger, the active overlay, and the sidebar in place.
- `background/` contains service-worker types (`types.ts`), diagnostics ring
  store (`diagnostics-store.ts`), per-scope token usage and local USD pricing
  (`token-usage.ts`), serialized translation-ledger persistence (`ledger.ts`),
  shared config/cache state (`state.ts`), two-layer AI glossary distillation,
  term classification, and serialized mutations (`glossary.ts`), Chromium
  network diagnostics (`network.ts`), adaptive latency/RPM rate limiting and tab
  cancellation (`rate-limit.ts`), multi-provider adapters (`provider-adapters.ts`),
  provider-aware SSE/JSON parser (`sse.ts`), HTTP transport (`http.ts`),
  streamed JSONL observer (`jsonl-observer.ts`), translation batch orchestrator
  (`translation.ts`), message routing (`messages.ts`), production entry
  (`index.ts`), and simulator entry (`sim-entry.ts`). Network diagnostics
  observe only extension-initiated requests (`tabId: -1`).
- `inject/player-adapter.ts` abstracts Watch and Shorts player lookup,
  player-response extraction, and YouTube SPA navigation event subscriptions in
  the MAIN world.
- `inject/caption-tracks.ts` catalogs the current video's YouTube caption
  tracks in the MAIN world while keeping proof-bearing URLs private.
- `inject/video-metadata.ts` extracts video title, channel, description,
  keywords, and chapters in the MAIN world.
- `inject/track-transport.ts` fetches and parses proof-bearing json3 tracks in
  the MAIN world for both the source and an optional manual translation track.
- `inject/translation-track.ts` owns the optional manual translation-track
  loader and its selection validation in the MAIN world.
- `inject/network-hooks.ts` installs XHR, fetch, and Resource Timing observation
  hooks in the MAIN world.
- `inject/player-session.ts` owns player-response lookup, live-stream detection,
  catalog reconciliation, and visibility-aware video polling in the MAIN world.
- `inject/source-track.ts` owns source timedtext capture, refetch, and track
  quarantine recovery in the MAIN world.
- `inject/index.ts` is the MAIN-world timedtext interceptor and `MessageChannel`
  (+ `postMessage` fallback) bridge bundled into `dist/inject.js` as a
  self-contained IIFE with no bootstrap globals on `window`.
- `popup/` contains shared popup state/helpers with serialized sync writes
  (`state.ts`), local connection profile/configuration logic (`ai-profiles.ts`,
  `profile-menu.ts`, `config-transfer.ts`), AI connection & provider protocol
  controls (`ai-controls.ts`, including per-origin host-permission requests),
  the channel/topic glossary manager (`channel-glossary.ts`), the Tools
  workspace with per-model token/cost dashboard (`tools.ts`), and the popup
  controller entry (`index.ts`).

## Permissions

`https://*/*` is declared in `host_permissions` so any HTTPS API domain can be
accessed without extra permission prompts. Local API origins (`localhost` and
`127.0.0.1`) come from `optional_host_permissions` and can be requested for exactly
that origin from the popup. The worker refuses to send a request without the
grant (`AI_HOST_PERMISSION_MISSING`) and bumps `aiExtraBodyRevision` on
`permissions.onAdded`, so open video tabs retry after a grant.

Runtime modules communicate within each Chrome execution world through explicit
TypeScript ES module imports/exports, and cross-world pure helpers live under
`shared/`.

## Verification

Run `npm run check`. It runs `npm run typecheck && npm run build && npm run check:architecture && npm test` and verifies:

1. strict TypeScript typechecking (`tsc --noEmit`) passes with zero errors;
2. `scripts/build.mjs` emits all four `dist/` IIFE bundles and copies static
   assets, and each bundle parses cleanly (`node --check`);
3. every `.ts` runtime module is declared in `tests/helpers.js`, no retired
   classic-script `.js` runtime files linger, and no runtime file exceeds 900
   lines;
4. `manifest.json` and `popup.html` match the four single-bundle entries,
   `dist/inject.js` contains no MAIN bootstrap globals, and `inject/*` imports
   only `MAIN_SHARED_FILES` from `shared/`;
5. `shared/index.ts` exports remain frozen and complete;
6. the complete behavioral regression suite passes, including the
   deterministic simulation of the real bundled runtime (`tests/sim/`, see
   `docs/VERIFIED_DEVELOPMENT.md`);
7. repository agent instructions, CI, bug/PR evidence templates, and the verified
   development guide remain present and wired to the same check command.

See `docs/VERIFIED_DEVELOPMENT.md` for the required reproduce/verify/review loop
and the manual Chrome checks for changes that cross the browser boundary.
