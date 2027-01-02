// Pure diagnostic redaction shared by every extension execution world.

const REDACTED = "[REDACTED]";
const SECRET_KEY_NAMES = new Set([
  "authorization", "proxyauthorization", "apikey", "xapikey", "xgoogapikey",
  "aiapikey", "password", "secret", "token", "accesstoken", "refreshtoken",
  "idtoken", "cookie", "setcookie", "credentials", "credential", "aiapikeys",
  "aiconfigprofilestorev1", "pot", "sig", "signature"
]);

export interface SanitizeDiagnosticOptions {
  secrets?: string | Iterable<unknown>;
  maxDepth?: number | string;
  maxKeys?: number | string;
  maxArray?: number | string;
  maxStringChars?: number | string;
}

function compactDiagnosticKey(value: unknown): string {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isDiagnosticSecretKey(value: unknown): boolean {
  return SECRET_KEY_NAMES.has(compactDiagnosticKey(value));
}

function isConnectionProfile(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = new Set(Object.keys(value).map(compactDiagnosticKey));
  return keys.has("baseurl") && keys.has("model") &&
    (keys.has("apikey") || keys.has("extrabody") || keys.has("thinking"));
}

function replaceAllLiteral(value: string, needle: string, replacement: string): string {
  if (!needle || !value.includes(needle)) return value;
  return value.split(needle).join(replacement);
}

function sanitizeDiagnosticUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.username) url.username = REDACTED;
    if (url.password) url.password = REDACTED;
    for (const key of Array.from(url.searchParams.keys())) {
      if (isDiagnosticSecretKey(key) || compactDiagnosticKey(key) === "key") {
        url.searchParams.set(key, REDACTED);
      }
    }
    if (url.hash && url.hash.includes("=")) {
      const frag = new URLSearchParams(url.hash.slice(1));
      let changed = false;
      for (const key of Array.from(frag.keys())) {
        if (isDiagnosticSecretKey(key) || compactDiagnosticKey(key) === "key") {
          frag.set(key, REDACTED);
          changed = true;
        }
      }
      if (changed) url.hash = "#" + frag.toString();
    }
    return url.toString();
  } catch (_e) {
    return rawUrl;
  }
}

function sanitizeDiagnosticString(value: unknown, secrets: string[], maxStringChars: number): string {
  let text = String(value || "");
  for (const secret of secrets) text = replaceAllLiteral(text, secret, REDACTED);
  text = text
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
      const trailing = match.match(/[),.;:\]]+$/);
      const rawUrl = trailing ? match.slice(0, -trailing[0].length) : match;
      return sanitizeDiagnosticUrl(rawUrl) + (trailing ? trailing[0] : "");
    })
    .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=:-]+/gi, "$1 [REDACTED]")
    .replace(/\b((?:set-)?cookie)\s*:\s*[^\r\n]+/gi, "$1: [REDACTED]")
    .replace(/\b((?:proxy-)?authorization|x-(?:goog-)?api-key|ai-api-key|x-auth-token|api-key)\s*:\s*[^\r\n,;]+/gi,
      "$1: [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, REDACTED)
    .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, REDACTED)
    .replace(/([?&#](?:x[_-]?goog[_-]?api[_-]?key|x[_-]?api[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|key|pot|sig|signature)=)(?!%5BREDACTED%5D|\[REDACTED\])[^&#\s"'<>}\])]+/gi,
      "$1[REDACTED]")
    .replace(/(\\+["'](?:x[_-]?goog[_-]?api[_-]?key|x[_-]?api[_-]?key|ai[_-]?api[_-]?key|api[_-]?key|proxy[_-]?authorization|authorization|access[_-]?token|refresh[_-]?token|id[_-]?token|token|set[_-]?cookie|cookie|secret|password|credentials?|pot|sig|signature)\\+["']\s*:\s*\\+["'])(?:(?!\\+["'])[^"'])*/gi,
      "$1[REDACTED]")
    .replace(/(?<!\\)(["'](?:x[_-]?goog[_-]?api[_-]?key|x[_-]?api[_-]?key|ai[_-]?api[_-]?key|api[_-]?key|proxy[_-]?authorization|authorization|access[_-]?token|refresh[_-]?token|id[_-]?token|token|set[_-]?cookie|cookie|secret|password|credentials?|pot|sig|signature)["']\s*:\s*["'])(?:\\.|[^"'\\])*/gi,
      "$1[REDACTED]");
  if (text.length > maxStringChars) {
    return `${text.slice(0, maxStringChars)}…[TRUNCATED:${text.length}]`;
  }
  return text;
}

export function sanitizeDiagnosticValue(value: unknown, options?: SanitizeDiagnosticOptions): unknown {
  const opts = options && typeof options === "object" ? options : {};
  const rawSecrets = typeof opts.secrets === "string"
    ? [opts.secrets] : (opts.secrets || []);
  const secretSet = new Set<string>();
  for (const rawSecret of rawSecrets) {
    const trimmed = String(rawSecret || "").trim();
    if (trimmed.length < 4) continue;
    secretSet.add(trimmed);
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded && encoded !== trimmed && encoded.length >= 4) secretSet.add(encoded);
    } catch (_e) {}
  }
  const secrets = Array.from(secretSet).sort((a, b) => b.length - a.length);
  const parseLimit = (raw: unknown, fallback: number): number => {
    if (typeof raw !== "number" && typeof raw !== "string") return fallback;
    if (typeof raw === "string" && raw.trim() === "") return fallback;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : fallback;
  };
  const maxDepth = Math.max(2, Math.min(12, parseLimit(opts.maxDepth, 8)));
  const maxKeys = Math.max(8, Math.min(256, parseLimit(opts.maxKeys, 80)));
  const maxArray = Math.max(8, Math.min(512, parseLimit(opts.maxArray, 160)));
  const maxStringChars = Math.max(256,
    Math.min(30000, parseLimit(opts.maxStringChars, 12000)));
  const seen = new Set<object>();

  function visit(current: unknown, depth: number, keyHint: string): unknown {
    if (isDiagnosticSecretKey(keyHint)) return REDACTED;
    if (current == null || typeof current === "boolean") return current;
    if (typeof current === "number") return Number.isFinite(current) ? current : String(current);
    if (typeof current === "bigint") return String(current);
    if (typeof current === "string") {
      return sanitizeDiagnosticString(current, secrets, maxStringChars);
    }
    if (typeof current !== "object") {
      return sanitizeDiagnosticString(String(current), secrets, maxStringChars);
    }
    if (depth >= maxDepth) return "[MAX_DEPTH]";
    if (seen.has(current)) return "[CIRCULAR]";
    if (isConnectionProfile(current)) return { redacted: "connection-profile" };
    seen.add(current);
    let result: unknown;
    if (Array.isArray(current)) {
      const arr = current.slice(0, maxArray).map((item) => visit(item, depth + 1, ""));
      if (current.length > maxArray) arr.push(`[TRUNCATED:${current.length}]`);
      result = arr;
    } else {
      const out: Record<string, unknown> = {};
      const record = current as Record<string, unknown>;
      if (current instanceof Error || Object.prototype.toString.call(current) === "[object Error]") {
        const err = current as Error;
        if (typeof err.name === "string" && err.name) {
          out.name = sanitizeDiagnosticString(err.name, secrets, 160);
        }
        if (typeof err.message === "string") {
          out.message = sanitizeDiagnosticString(err.message, secrets, maxStringChars);
        }
        if (typeof err.stack === "string" && err.stack) {
          out.stack = sanitizeDiagnosticString(err.stack, secrets, maxStringChars);
        }
      }
      const allKeys = Object.keys(record);
      const keys = allKeys.slice(0, maxKeys);
      const headerName = typeof record.name === "string" &&
        isDiagnosticSecretKey(record.name);
      for (const key of keys) {
        const compactKey = compactDiagnosticKey(key);
        const safeKey = ["proto", "prototype", "constructor"].includes(compactKey)
          ? "[UNSAFE_KEY]" : sanitizeDiagnosticString(key, secrets, 160);
        out[safeKey] = headerName && compactDiagnosticKey(key) === "value"
          ? REDACTED : visit(record[key], depth + 1, key);
      }
      if (allKeys.length > maxKeys) {
        out.__truncatedKeys = allKeys.length - maxKeys;
      }
      result = out;
    }
    seen.delete(current);
    return result;
  }

  return visit(value, 0, "");
}
