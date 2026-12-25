// Pure diagnostic redaction shared by every extension execution world.
(() => {
  "use strict";
  if (globalThis.YTDS_SHARED) return;
  const internal = globalThis.__captionAiDuoSharedModulesV1__;
  if (!internal) throw new Error("CaptionAI shared modules loaded out of order");
  const REDACTED = "[REDACTED]";
  const SECRET_KEY_NAMES = new Set([
    "authorization", "proxyauthorization", "apikey", "xapikey", "xgoogapikey",
    "aiapikey", "password", "secret", "token", "accesstoken", "refreshtoken",
    "idtoken", "cookie", "setcookie", "credentials", "credential", "aiapikeys",
    "aiconfigprofilestorev1", "pot", "sig", "signature"
  ]);

  function compactDiagnosticKey(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function isDiagnosticSecretKey(value) {
    return SECRET_KEY_NAMES.has(compactDiagnosticKey(value));
  }

  function isConnectionProfile(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const keys = new Set(Object.keys(value).map(compactDiagnosticKey));
    return keys.has("baseurl") && keys.has("model") &&
      (keys.has("apikey") || keys.has("extrabody") || keys.has("thinking"));
  }

  function replaceAllLiteral(value, needle, replacement) {
    if (!needle || !value.includes(needle)) return value;
    return value.split(needle).join(replacement);
  }

  function sanitizeDiagnosticUrl(rawUrl) {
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

  function sanitizeDiagnosticString(value, secrets, maxStringChars) {
    let text = String(value || "");
    for (const secret of secrets) text = replaceAllLiteral(text, secret, REDACTED);
    text = text
      .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
        const trailing = match.match(/[),.;:\]]+$/);
        const rawUrl = trailing ? match.slice(0, -trailing[0].length) : match;
        return sanitizeDiagnosticUrl(rawUrl) + (trailing ? trailing[0] : "");
      })
      .replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
      .replace(/\b((?:proxy-)?authorization|x-(?:goog-)?api-key|api-key)\s*:\s*[^\r\n,;]+/gi,
        "$1: [REDACTED]")
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, REDACTED)
      .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, REDACTED)
      .replace(/([?&#](?:x[_-]?goog[_-]?api[_-]?key|x[_-]?api[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|key|pot|sig|signature)=)(?!%5BREDACTED%5D|\[REDACTED\])[^&#\s]*/gi,
        "$1[REDACTED]")
      .replace(/(\\*["'](?:x[_-]?goog[_-]?api[_-]?key|x[_-]?api[_-]?key|ai[_-]?api[_-]?key|api[_-]?key|proxy[_-]?authorization|authorization|access[_-]?token|refresh[_-]?token|id[_-]?token|token|set[_-]?cookie|cookie|secret|password|credentials?)\\*["']\s*:\s*\\*["'])(?:\\.|[^"'\\])*/gi,
        "$1[REDACTED]");
    if (text.length > maxStringChars) {
      return `${text.slice(0, maxStringChars)}…[TRUNCATED:${text.length}]`;
    }
    return text;
  }

  function sanitizeDiagnosticValue(value, options) {
    const opts = options && typeof options === "object" ? options : {};
    const secrets = Array.from(new Set(Array.from(opts.secrets || [], (secret) =>
      String(secret || "").trim()).filter((secret) => secret.length >= 4)))
      .sort((a, b) => b.length - a.length);
    const maxDepth = Math.max(2, Math.min(12, Number(opts.maxDepth) || 8));
    const maxKeys = Math.max(8, Math.min(256, Number(opts.maxKeys) || 80));
    const maxArray = Math.max(8, Math.min(512, Number(opts.maxArray) || 160));
    const maxStringChars = Math.max(256,
      Math.min(30000, Number(opts.maxStringChars) || 12000));
    const seen = new Set();

    function visit(current, depth, keyHint) {
      if (isDiagnosticSecretKey(keyHint)) return REDACTED;
      if (current == null || typeof current === "boolean") return current;
      if (typeof current === "number") return Number.isFinite(current) ? current : String(current);
      if (typeof current === "bigint") return String(current);
      if (typeof current === "string") {
        return sanitizeDiagnosticString(current, secrets, maxStringChars);
      }
      if (typeof current !== "object") return String(current);
      if (depth >= maxDepth) return "[MAX_DEPTH]";
      if (seen.has(current)) return "[CIRCULAR]";
      if (isConnectionProfile(current)) return { redacted: "connection-profile" };
      seen.add(current);
      let result;
      if (Array.isArray(current)) {
        result = current.slice(0, maxArray).map((item) => visit(item, depth + 1, ""));
        if (current.length > maxArray) result.push(`[TRUNCATED:${current.length}]`);
      } else {
        result = {};
        if (current instanceof Error || Object.prototype.toString.call(current) === "[object Error]") {
          if (typeof current.name === "string" && current.name) {
            result.name = sanitizeDiagnosticString(current.name, secrets, 160);
          }
          if (typeof current.message === "string") {
            result.message = sanitizeDiagnosticString(current.message, secrets, maxStringChars);
          }
          if (typeof current.stack === "string" && current.stack) {
            result.stack = sanitizeDiagnosticString(current.stack, secrets, maxStringChars);
          }
        }
        const allKeys = Object.keys(current);
        const keys = allKeys.slice(0, maxKeys);
        const headerName = typeof current.name === "string" &&
          isDiagnosticSecretKey(current.name);
        for (const key of keys) {
          const compactKey = compactDiagnosticKey(key);
          const safeKey = ["proto", "prototype", "constructor"].includes(compactKey)
            ? "[UNSAFE_KEY]" : sanitizeDiagnosticString(key, secrets, 160);
          result[safeKey] = headerName && compactDiagnosticKey(key) === "value"
            ? REDACTED : visit(current[key], depth + 1, key);
        }
        if (allKeys.length > maxKeys) {
          result.__truncatedKeys = allKeys.length - maxKeys;
        }
      }
      seen.delete(current);
      return result;
    }

    return visit(value, 0, "");
  }

  Object.assign(internal, { sanitizeDiagnosticValue });
})();
