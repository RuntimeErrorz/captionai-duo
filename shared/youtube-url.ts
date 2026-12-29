// YouTube page and timedtext URL helpers.
// Kept dependency-free so the MAIN world (inject/*) bundles only these helpers.

export function videoIdFromUrl(href: string): string {
  try {
    const u = new URL(href);
    const fromQuery = u.searchParams.get("v") || "";
    if (/^[A-Za-z0-9_-]{6,32}$/.test(fromQuery)) return fromQuery;
    const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,32})(?:\/|$)/);
    return m ? m[1] : "";
  } catch (_e) {
    return "";
  }
}

export function isYoutubePageUrl(href: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === "https:" && !u.port && !u.username && !u.password &&
      (u.hostname === "www.youtube.com" || u.hostname === "youtube.com");
  } catch (_e) {
    return false;
  }
}

// Chrome may retain the document's original sender.url across a YouTube SPA
// navigation while sender.tab.url already points at the current video.  A
// restored/home document can also have no video id in either URL.  Accept a
// well-formed id when at least one candidate is a trusted YouTube page.  The
// first candidate with an id is authoritative (background passes tab.url
// first); a restored/home URL without an id is safe to fall through.
export function videoIdMatchesPageUrls(videoId: unknown, hrefs: unknown): boolean {
  if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{6,32}$/.test(videoId)) return false;
  const youtubeUrls = Array.isArray(hrefs)
    ? hrefs.filter((href): href is string => typeof href === "string" && isYoutubePageUrl(href))
    : [];
  if (!youtubeUrls.length) return false;
  const currentUrlId = youtubeUrls.map(videoIdFromUrl).find(Boolean);
  return !currentUrlId || currentUrlId === videoId;
}

export function isAllowedTimedtextUrl(value: string): boolean {
  try {
    const u = new URL(value, "https://www.youtube.com/");
    return u.protocol === "https:" && !u.port && !u.username && !u.password &&
      (u.hostname === "www.youtube.com" || u.hostname === "youtube.com") &&
      u.pathname === "/api/timedtext";
  } catch (_e) {
    return false;
  }
}
