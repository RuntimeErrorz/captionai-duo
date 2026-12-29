# CaptionAI Duo agent map

This repository is a Chrome MV3 extension for semantic, bilingual YouTube
captions. Read [ARCHITECTURE.md](ARCHITECTURE.md) before changing runtime load
order or moving code across execution worlds.

## Required loop

1. Inspect the current worktree and preserve unrelated user changes.
2. Turn the request or log into explicit acceptance criteria and a reproducible
   failure before editing. For a bug, identify the violated invariant—not just
   the example phrase or timestamp.
3. Implement the smallest coherent root-cause fix. Do not add phrase-specific,
   video-specific, timestamp-specific, or provider-hostname exceptions when a
   protocol or state invariant can express the behavior.
4. For runtime, data-flow, lifecycle, or interaction changes, add a behavioral
   regression test. Prefer executable state/transport tests over source-text
   assertions; use randomized invariant tests for timelines. Purely visual
   popup changes (font, spacing, color, border, arrow position, and similar CSS)
   do not require a regression test; verify them with the relevant manual UI
   smoke check instead.
5. Run the nearest relevant check while iterating. Run `npm run check` before
   handoff for runtime or behavioral changes; CSS-only changes need the
   architecture check plus the relevant manual UI smoke check.
6. Review the final diff for secret leakage, permission growth, stale compatibility
   paths, duplicated state transitions, and changes unrelated to the request.

## Repository rules

- `shared/` is pure cross-context TypeScript logic with zero runtime
  dependencies; `inject/`, `content/`, `background/`, and `popup/` are separate
  Chrome execution worlds bundled into `dist/` by `scripts/build.mjs`.
- Keep every runtime `.ts` file below 900 lines. Update `tests/helpers.js` and
  architecture checks whenever a runtime module is added or moved.
- API keys and complete connection profiles stay in `chrome.storage.local` and
  must never enter sync storage, logs, thrown errors, fixtures, or screenshots.
- Treat network/model output as untrusted. Validate structure at boundaries and
  preserve the underlying Chromium/network error in diagnostics. Guard JavaScript
  coercion edges at every boundary: never pass `null`, `""`, or booleans through
  bare `Number(v)` (which coerces to `0`), never rely on `Array.prototype.slice(-0)`
  (which returns the whole array), and validate URLs against the allowed
  scheme/origin contract before credentialed fetches or sync persistence.
- Do not add speculative old/new protocol compatibility. Add compatibility only
  for a documented, currently supported provider contract and cover it with a
  fixture.
- When retiring a subsystem or changing a manifest/policy contract, remove dead
  call sites, unused state fields, obsolete tests, and stale docs in the same
  change so no contradictory instructions or half-retired paths linger.
- A change is not complete solely because unit tests pass. UI, extension
  lifecycle, permission, or first-load changes also require the relevant manual
  Chrome smoke checks in [docs/VERIFIED_DEVELOPMENT.md](docs/VERIFIED_DEVELOPMENT.md).
- Use [docs/VIBE_CODING_WITH_CODEX.md](docs/VIBE_CODING_WITH_CODEX.md) as the
  human-facing operating manual for planning, steering, reviewing, and
  integrating Codex-assisted changes.

More specific instructions live in `content/AGENTS.md`, `background/AGENTS.md`,
`popup/AGENTS.md`, and `tests/AGENTS.md`.
