/**
 * Sensitive domain blocklist engine with URL/wildcard/path/port matching
 * and rule sanitization shared by the service worker and popup UI.
 */

export const MAX_CUSTOM_BLOCKED_DOMAINS = 500;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const HTTP_LIKE_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern) {
  const escaped = pattern
    .split("*")
    .map((part) => escapeRegex(part))
    .join(".*");
  return new RegExp(`^${escaped}$`, "i");
}

/**
 * Normalize a user-supplied domain/URL rule into canonical form, or return null if invalid.
 *
 * Supported forms:
 * - `mybank.com`          -> matches mybank.com and *.mybank.com
 * - `*.internal.corp`     -> matches internal.corp and *.internal.corp
 * - `*.gov` / `*bank*.com`-> wildcard host matching
 * - `=exact.example.com`  -> matches exact.example.com only (no subdomains)
 * - `github.com/settings/*` -> host + path glob/prefix
 * - `https://mail.example.com/mail/u/0/` -> auto-normalized to `mail.example.com/mail/u/0`
 */
export function normalizeDomainRule(raw) {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text || text.startsWith("#") || CONTROL_CHARS_RE.test(text)) return null;

  let exact = false;
  if (text.startsWith("=")) {
    exact = true;
    text = text.slice(1).trim();
  }
  if (!text || /\s/.test(text)) return null;

  // Strip scheme if user pasted a full URL.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
    try {
      const u = new URL(text);
      if (!HTTP_LIKE_PROTOCOLS.has(u.protocol)) return null;
      const host = u.hostname.toLowerCase().replace(/\.+$/, "");
      if (!host) return null;
      const portPart = u.port ? `:${u.port}` : "";
      const rawPath = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "") : "";
      return `${exact ? "=" : ""}${host}${portPart}${rawPath}`;
    } catch {
      return null;
    }
  }

  // Strip query/hash fragments.
  const qIdx = text.search(/[?#]/);
  if (qIdx !== -1) text = text.slice(0, qIdx);

  let hostPort = text;
  let pathPart = "";
  const slashIdx = text.indexOf("/");
  if (slashIdx !== -1) {
    hostPort = text.slice(0, slashIdx);
    pathPart = text.slice(slashIdx);
  }

  // Separate optional :port (handling IPv6 bracket notation [::1]:8080).
  let host = hostPort;
  let port = "";
  if (hostPort.startsWith("[")) {
    const closeBracket = hostPort.indexOf("]");
    if (closeBracket === -1) return null;
    host = hostPort.slice(0, closeBracket + 1);
    const rest = hostPort.slice(closeBracket + 1);
    if (rest.startsWith(":")) {
      port = rest.slice(1);
    } else if (rest.length > 0) {
      return null;
    }
  } else {
    const colonIdx = hostPort.lastIndexOf(":");
    if (colonIdx !== -1) {
      const maybePort = hostPort.slice(colonIdx + 1);
      if (!/^\d{1,5}$/.test(maybePort)) return null;
      host = hostPort.slice(0, colonIdx);
      port = maybePort;
    }
  }

  host = host.toLowerCase().replace(/\.+$/, "");
  if (!host) return null;

  // Prevent accidentally blocking every website with "*" or "*.*" or "."
  const strippedStars = host.replace(/[*.]/g, "");
  if (!strippedStars) return null;

  // Validate allowed host characters (letters, digits, hyphen, dot, wildcard *, IPv6 brackets/colons).
  if (host.startsWith("[")) {
    if (!/^\[[0-9a-f:]+\]$/.test(host)) return null;
  } else if (!/^[a-z0-9.*-]+$/.test(host)) {
    return null;
  }

  if (exact && host.includes("*")) {
    return null;
  }

  if (port) {
    const num = Number(port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  }

  if (pathPart) {
    if (pathPart === "/") {
      pathPart = "";
    } else if (pathPart.length > 1 && pathPart.endsWith("/") && !pathPart.endsWith("/*")) {
      pathPart = pathPart.replace(/\/+$/, "");
    }
  }

  const normalizedPort = port ? `:${port}` : "";
  return `${exact ? "=" : ""}${host}${normalizedPort}${pathPart}`;
}

export function sanitizeDomainList(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\r\n,]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const norm = normalizeDomainRule(String(item ?? ""));
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= MAX_CUSTOM_BLOCKED_DOMAINS) break;
  }
  return out;
}

function parseRule(rule) {
  let exact = false;
  let body = rule;
  if (body.startsWith("=")) {
    exact = true;
    body = body.slice(1);
  }
  let hostPort = body;
  let pathPattern = "";
  const slashIdx = body.indexOf("/");
  if (slashIdx !== -1) {
    hostPort = body.slice(0, slashIdx);
    pathPattern = body.slice(slashIdx);
  }

  let hostPattern = hostPort;
  let port = "";
  if (hostPort.startsWith("[")) {
    const closeBracket = hostPort.indexOf("]");
    hostPattern = hostPort.slice(0, closeBracket + 1);
    const rest = hostPort.slice(closeBracket + 1);
    if (rest.startsWith(":")) port = rest.slice(1);
  } else {
    const colonIdx = hostPort.lastIndexOf(":");
    if (colonIdx !== -1) {
      hostPattern = hostPort.slice(0, colonIdx);
      port = hostPort.slice(colonIdx + 1);
    }
  }
  return { exact, hostPattern, port, pathPattern };
}

function matchHost(hostname, hostPattern, exact) {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (exact) {
    return host === hostPattern;
  }
  if (!hostPattern.includes("*")) {
    return host === hostPattern || host.endsWith(`.${hostPattern}`);
  }
  // Leading `*.domain.tld` matches both `sub.domain.tld` and apex `domain.tld` when base has a dot,
  // while `*.gov` matches `irs.gov` and `a.b.gov` (not bare `gov`).
  if (hostPattern.startsWith("*.")) {
    const suffix = hostPattern.slice(2);
    if (!suffix.includes("*")) {
      if (host.endsWith(`.${suffix}`)) return true;
      if (suffix.includes(".") && host === suffix) return true;
      return false;
    }
  }
  return globToRegExp(hostPattern).test(host);
}

function matchPath(pathname, pathPattern) {
  if (!pathPattern) return true;
  if (pathPattern.includes("*")) {
    return globToRegExp(pathPattern).test(pathname);
  }
  return pathname === pathPattern || pathname.startsWith(`${pathPattern}/`);
}

function matchSingleRule(parsedUrl, rule) {
  const { exact, hostPattern, port, pathPattern } = parseRule(rule);
  if (port) {
    const effectivePort =
      parsedUrl.port ||
      (parsedUrl.protocol === "https:" || parsedUrl.protocol === "wss:" ? "443" : "80");
    if (effectivePort !== port) return false;
  }
  if (!matchHost(parsedUrl.hostname, hostPattern, exact)) {
    return false;
  }
  return matchPath(parsedUrl.pathname || "/", pathPattern);
}

export function extractPolicyFromSettings(settingsOrPolicy) {
  if (!settingsOrPolicy) {
    return {
      enabled: false,
      domains: [],
    };
  }
  if (typeof settingsOrPolicy.getAll === "function") {
    const all = settingsOrPolicy.getAll();
    return {
      enabled: all.blockedDomainsEnabled !== false,
      domains: Array.isArray(all.blockedDomains) ? all.blockedDomains : [],
    };
  }
  const domains = Array.isArray(settingsOrPolicy.domains)
    ? settingsOrPolicy.domains
    : Array.isArray(settingsOrPolicy.customDomains)
      ? settingsOrPolicy.customDomains
      : Array.isArray(settingsOrPolicy.blockedDomains)
        ? settingsOrPolicy.blockedDomains
        : [];
  return {
    enabled: settingsOrPolicy.enabled !== false && settingsOrPolicy.blockedDomainsEnabled !== false,
    domains,
  };
}

export function checkUrlBlocked(url, settingsOrPolicy) {
  if (!url || typeof url !== "string") return { blocked: false };
  const policy = extractPolicyFromSettings(settingsOrPolicy);
  if (!policy.enabled || policy.domains.length === 0) return { blocked: false };

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { blocked: false };
  }
  if (!HTTP_LIKE_PROTOCOLS.has(parsedUrl.protocol)) {
    return { blocked: false };
  }
  const hostname = parsedUrl.hostname.toLowerCase().replace(/\.+$/, "");
  if (!hostname) return { blocked: false };

  for (const rawRule of policy.domains) {
    const rule = normalizeDomainRule(rawRule);
    if (rule && matchSingleRule(parsedUrl, rule)) {
      return {
        blocked: true,
        rule,
        hostname,
      };
    }
  }

  return { blocked: false };
}

export function countEffectiveRules(settingsOrPolicy) {
  const policy = extractPolicyFromSettings(settingsOrPolicy);
  if (!policy.enabled) return 0;
  return sanitizeDomainList(policy.domains).length;
}

export function createBlockedDomainError(match, action = "access") {
  const err = new Error(
    `Blocked by CdpBridge sensitive domain policy (${action}): '${match.hostname}' matches rule '${match.rule}'. Edit blocked domains in the CdpBridge extension popup to allow.`
  );
  err.nonRetryable = true;
  err.blockedDomain = true;
  err.blockedRule = match.rule;
  return err;
}
