# Popup and configuration invariants

- A configuration profile is one atomic local unit: name, target language, Base
  URL, model, API key, request parameters, context counts, and prefetch depth.
- Secrets and complete profiles stay in `chrome.storage.local`. Sync storage may
  contain only the currently materialized non-secret settings and a revision.
  Never persist an invalid/unnormalized Base URL or blank model to sync storage,
  and never overwrite saved profile credentials when input validation fails.
- On profile switch, config import, and Reset, cancel pending debounced saves
  and await `chrome.storage.local` updates before `chrome.storage.sync.set` so
  downstream `sync.onChanged` listeners never observe a new revision paired with
  stale local keys or parameters.
- One user action must produce one configuration revision and one retranslation;
  avoid independent local/sync listeners that restart the same work twice.
- Every visible string and accessible label needs both English and Simplified
  Chinese locale entries. Never inject localized text via `innerHTML`. Keep
  controls keyboard accessible, avoid tearing down open `<select>` elements on
  no-op polling ticks, and keep all workspaces scrollable within the fixed popup
  width.
- Provider-specific JSON is untrusted input: canonicalize it, reject unsafe or
  protected fields, and include its canonical value in request/cache identity.
