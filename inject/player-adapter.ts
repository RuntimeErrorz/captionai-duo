// MAIN-world YouTube player lookup, player-response extraction, and SPA navigation hooks.

export interface YouTubePlayerElement extends HTMLElement {
  getPlayerResponse?: () => unknown;
  getVideoData?: () => unknown;
  setOption?: (module: string, option: string, value: unknown) => void;
}

export interface YouTubeGlobalWindow extends Window {
  ytInitialPlayerResponse?: unknown;
  ytInitialData?: unknown;
  ytplayer?: {
    config?: {
      args?: { player_response?: unknown; playerResponse?: unknown };
      player_response?: unknown;
    };
  };
}

export function isShortsPathname(pathnameValue?: unknown): boolean {
  try {
    const pathname = pathnameValue !== undefined
      ? String(pathnameValue || "")
      : (typeof location === "object" && location ? String(location.pathname || "") : "");
    return pathname.startsWith("/shorts/");
  } catch (_e) {
    return false;
  }
}

export function orderedPlayerElements(): YouTubePlayerElement[] {
  const players: YouTubePlayerElement[] = [];
  if (typeof document !== "object" || !document) return players;
  try {
    const shortsPlayer = typeof document.getElementById === "function"
      ? (document.getElementById("shorts-player") as YouTubePlayerElement | null) : null;
    const moviePlayer = typeof document.getElementById === "function"
      ? (document.getElementById("movie_player") as YouTubePlayerElement | null) : null;
    const html5Player = typeof document.querySelector === "function"
      ? (document.querySelector(".html5-video-player") as YouTubePlayerElement | null) : null;
    const ordered = isShortsPathname()
      ? [shortsPlayer, moviePlayer, html5Player]
      : [moviePlayer, shortsPlayer, html5Player];
    for (const candidate of ordered) {
      if (candidate && !players.includes(candidate)) players.push(candidate);
    }
  } catch (_e) { /* never throw into the page */ }
  return players;
}

export function parsePlayerResponseObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>) : null;
  } catch (_e) {
    return null;
  }
}

export function currentPlayerResponseRef(): unknown {
  for (const player of orderedPlayerElements()) {
    if (player && typeof player.getPlayerResponse === "function") {
      try {
        const res = player.getPlayerResponse();
        if (res) return res;
      } catch (_e) { /* ignore */ }
    }
  }
  try {
    return (window as YouTubeGlobalWindow).ytInitialPlayerResponse || null;
  } catch (_e) {
    return null;
  }
}

export function collectPlayerResponses(): Record<string, unknown>[] {
  const values: unknown[] = [];
  const win = window as YouTubeGlobalWindow;
  for (const player of orderedPlayerElements()) {
    if (player && typeof player.getPlayerResponse === "function") {
      try { values.push(player.getPlayerResponse()); } catch (_e) { /* ignore */ }
    }
  }
  try { values.push(win.ytInitialPlayerResponse); } catch (_e) { /* ignore */ }
  try {
    const config = win.ytplayer && win.ytplayer.config;
    const args = config && config.args;
    values.push(args && (args.player_response || args.playerResponse));
    values.push(config && config.player_response);
  } catch (_e) { /* ignore */ }
  return values
    .map(parsePlayerResponseObject)
    .filter((v): v is Record<string, unknown> => v !== null);
}

export function subscribeYouTubeNavigationEvents(callback: () => void): () => void {
  const handler = () => {
    try { callback(); } catch (_e) { /* never throw */ }
  };
  const win = typeof window === "object" && window ? window : null;
  const doc = typeof document === "object" && document ? document : null;
  const eventNames = ["yt-navigate-finish", "yt-page-data-updated"];
  for (const name of eventNames) {
    try { if (win && typeof win.addEventListener === "function") win.addEventListener(name, handler, false); } catch (_e) {}
    try { if (doc && typeof doc.addEventListener === "function") doc.addEventListener(name, handler, false); } catch (_e) {}
  }
  return () => {
    for (const name of eventNames) {
      try { if (win && typeof win.removeEventListener === "function") win.removeEventListener(name, handler, false); } catch (_e) {}
      try { if (doc && typeof doc.removeEventListener === "function") doc.removeEventListener(name, handler, false); } catch (_e) {}
    }
  };
}
