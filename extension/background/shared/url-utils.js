/**
 * URL classification, origin extraction, and navigation normalization utilities.
 */

export const PROTECTED_SCHEMES = [
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "chrome-search:",
  "edge:",
  "brave:",
  "vivaldi:",
  "opera:",
  "devtools:",
  "about:",
  "view-source:",
];

const NON_SLASH_SCHEMES_RE =
  /^(?:about|data|blob|javascript|mailto|tel|view-source|chrome|chrome-extension|chrome-untrusted|chrome-search|edge|brave|vivaldi|opera|devtools):/i;
const SLASH_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

export function isProtectedUrl(url, { allowAboutBlank = false } = {}) {
  if (!url || typeof url !== "string") return false;
  const lower = url.toLowerCase();
  if (allowAboutBlank && lower === "about:blank") return false;
  return PROTECTED_SCHEMES.some((prefix) => lower.startsWith(prefix));
}

export function originOf(url) {
  if (!url || typeof url !== "string") return "";
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

export function normalizeNavigableUrl(
  raw,
  { allowEmptyAsBlank = false, blockJavascript = true } = {}
) {
  const trimmed =
    typeof raw === "string"
      ? raw.trim()
      : raw == null
        ? ""
        : String(raw).trim();

  if (!trimmed) {
    if (allowEmptyAsBlank) return "about:blank";
    throw new Error("URL is required");
  }

  // Strip ASCII control characters before scheme inspection so obfuscated javascript: URLs are caught.
  const schemeCandidate = trimmed.replace(/[\u0000-\u001f\u007f]+/g, "");
  if (blockJavascript && /^javascript:/i.test(schemeCandidate)) {
    throw new Error("Blocked javascript: URL; use cdpbridge_page_eval instead.");
  }

  if (SLASH_SCHEME_RE.test(trimmed) || NON_SLASH_SCHEMES_RE.test(trimmed)) {
    return trimmed;
  }

  if (LOCAL_HOST_RE.test(trimmed)) {
    return `http://${trimmed}`;
  }

  return `https://${trimmed}`;
}
