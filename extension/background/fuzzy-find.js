import { clampFiniteInt } from "./shared/async-utils.js";

/**
 * Local bilingual (Korean + English) element matcher using weighted field matching,
 * explicit/soft role-intent hints, symbol preservation, and 1-edit Damerau-Levenshtein tolerance.
 */

// Unambiguous UI control type words that express explicit role intent.
const EXPLICIT_CONTROL_ROLES = new Map([
  ["button", ["button"]],
  ["btn", ["button"]],
  ["버튼", ["button"]],
  ["input", ["textbox", "searchbox", "combobox", "spinbutton", "slider", "file-input"]],
  ["textbox", ["textbox", "searchbox"]],
  ["검색창", ["searchbox", "textbox"]],
  ["입력창", ["textbox", "searchbox"]],
  ["dropdown", ["combobox", "listbox"]],
  ["드롭다운", ["combobox", "listbox"]],
  ["checkbox", ["checkbox"]],
  ["체크박스", ["checkbox"]],
  ["heading", ["heading"]],
]);

// Words that denote a UI role hint AND frequently appear as actual visible labels/placeholders.
const SOFT_ROLE_KEYWORDS = new Map([
  ["link", ["link"]],
  ["링크", ["link"]],
  ["radio", ["radio"]],
  ["라디오", ["radio"]],
  ["switch", ["switch"]],
  ["스위치", ["switch"]],
  ["제목", ["heading"]],
  ["click", ["button", "link"]],
  ["클릭", ["button", "link"]],
  ["submit", ["button"]],
  ["제출", ["button"]],
  ["search", ["searchbox", "textbox"]],
  ["검색", ["searchbox", "textbox"]],
  ["입력", ["textbox", "searchbox"]],
  ["select", ["combobox", "listbox"]],
  ["선택", ["combobox", "listbox", "checkbox", "radio"]],
  ["tab", ["tab"]],
  ["탭", ["tab"]],
  ["file", ["file-input"]],
  ["upload", ["file-input"]],
  ["파일", ["file-input"]],
  ["업로드", ["file-input"]],
]);

const ROLE_EXTRA_TERMS = new Map([
  ["file-input", ["file", "files", "upload", "attachment", "파일", "업로드"]],
]);

const FILLER_WORDS = new Set(["the", "a", "an", "to", "for", "of", "with", "element"]);

const FIELD_WEIGHTS = {
  primary: 10,
  text: 8,
  attr: 4,
  context: 2,
};

const MAX_QUERY_TERMS = 12;

function extractTerms(input) {
  if (!input) return [];
  return String(input)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function normalizePhrase(input) {
  const terms = extractTerms(input);
  return terms.length > 0 ? terms.join(" ") : "";
}

/**
 * Checks whether two tokens differ by at most one edit (insert, delete, substitute,
 * or adjacent character transposition). Restricted to tokens of length >= 3.
 */
function isNearTokenMatch(source, target) {
  if (source === target) return true;
  const lenA = source.length;
  const lenB = target.length;
  if (Math.abs(lenA - lenB) > 1 || Math.min(lenA, lenB) < 3) return false;

  let prefix = 0;
  const minLen = Math.min(lenA, lenB);
  while (prefix < minLen && source[prefix] === target[prefix]) {
    prefix += 1;
  }

  if (lenA === lenB) {
    if (source.slice(prefix + 1) === target.slice(prefix + 1)) return true;
    return (
      prefix + 1 < lenA &&
      source[prefix] === target[prefix + 1] &&
      source[prefix + 1] === target[prefix] &&
      source.slice(prefix + 2) === target.slice(prefix + 2)
    );
  }

  const longer = lenA > lenB ? source : target;
  const shorter = lenA > lenB ? target : source;
  return longer.slice(prefix + 1) === shorter.slice(prefix);
}

function scoreTermAgainstBag(term, bag) {
  if (bag.size === 0) return 0;
  if (bag.has(term)) return 1.0;

  let bestRatio = 0;
  for (const candidate of bag) {
    if (term.length >= 2 && candidate.startsWith(term)) {
      bestRatio = Math.max(bestRatio, 0.85);
      if (bestRatio >= 0.85) break;
    } else if (term.length >= 2 && candidate.includes(term)) {
      bestRatio = Math.max(bestRatio, 0.65);
    } else if (isNearTokenMatch(term, candidate)) {
      bestRatio = Math.max(bestRatio, 0.55);
    }
  }
  return bestRatio;
}

function scoreSymbolAgainstFields(symbol, rawFields) {
  let best = 0;
  for (const field of rawFields) {
    if (field.trim() === symbol) return FIELD_WEIGHTS.primary;
    if (field.includes(symbol)) {
      best = Math.max(best, FIELD_WEIGHTS.primary * 0.7);
    }
  }
  return best;
}

function applyNodeStateAdjustments(rawScore, node) {
  let adjusted = rawScore;
  if (node.inViewport) adjusted += 1.5;
  if (!node.visible) adjusted *= 0.45;
  if (node.disabled) adjusted *= 0.65;
  return adjusted;
}

function parseQueryIntent(normalizedQuery) {
  const chunks = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : [];
  const allTerms = [];
  const symbolTerms = [];

  for (const chunk of chunks) {
    const chunkTerms = extractTerms(chunk);
    if (chunkTerms.length === 0) {
      symbolTerms.push(chunk);
    } else {
      allTerms.push(...chunkTerms);
    }
  }

  const explicitRoleHints = new Set();
  const softRoleHints = new Set();
  const contentTerms = [];
  const phraseTerms = [];
  let hasPlainContentTerm = false;

  for (const term of allTerms) {
    const explicitRoles = EXPLICIT_CONTROL_ROLES.get(term);
    if (explicitRoles) {
      for (const role of explicitRoles) explicitRoleHints.add(role);
      continue;
    }

    phraseTerms.push(term);

    const softRoles = SOFT_ROLE_KEYWORDS.get(term);
    if (softRoles) {
      for (const role of softRoles) softRoleHints.add(role);
    }

    if (!FILLER_WORDS.has(term)) {
      contentTerms.push(term);
      if (!softRoles) {
        hasPlainContentTerm = true;
      }
    }
  }

  // If every alphanumeric word was a filler word (e.g. "Element", "To") and no explicit role/symbol exists,
  // treat those words as literal search terms rather than returning empty results.
  let effectiveWordTerms = [...new Set(contentTerms)].slice(0, MAX_QUERY_TERMS);
  if (
    effectiveWordTerms.length === 0 &&
    symbolTerms.length === 0 &&
    explicitRoleHints.size === 0 &&
    allTerms.length > 0
  ) {
    effectiveWordTerms = [...new Set(allTerms)].slice(0, MAX_QUERY_TERMS);
    hasPlainContentTerm = true;
  }

  const uniqueSymbols = [...new Set(symbolTerms)].slice(0, MAX_QUERY_TERMS);

  // Explicit structural role words ("button", "입력창") override soft role hints ("search", "제목")
  // so queries like "Search button" or "제목 입력창" boost the requested control type cleanly.
  const hasExplicitRole = explicitRoleHints.size > 0;
  const activeRoleHints = hasExplicitRole ? explicitRoleHints : softRoleHints;
  const totalContentTerms = effectiveWordTerms.length + uniqueSymbols.length;

  // Role-only fallback (matching a node with zero text match solely by role) is allowed ONLY when
  // the query has no plain text terms and no symbol terms, and either has no content terms at all
  // ("button") or only soft role words ("검색", "switch", "파일 업로드") without an explicit control conflict.
  const allowRoleOnlyFallback =
    activeRoleHints.size > 0 &&
    !hasPlainContentTerm &&
    uniqueSymbols.length === 0 &&
    (totalContentTerms === 0 || !hasExplicitRole);

  return {
    wordTerms: effectiveWordTerms,
    symbolTerms: uniqueSymbols,
    activeRoleHints,
    hasExplicitRole,
    totalContentTerms,
    roleOnly: totalContentTerms === 0 && activeRoleHints.size > 0,
    allowRoleOnlyFallback,
    phrase: phraseTerms.join(" "),
  };
}

function buildNodeTokenBags(node) {
  const extraRoleTerms = ROLE_EXTRA_TERMS.get(node.role) || [];
  return {
    primary: new Set([
      ...extractTerms(node.name),
      ...extractTerms(node.label),
      ...extractTerms(node.aria),
      ...extractTerms(node.placeholder),
      ...extractTerms(node.title),
      ...extraRoleTerms,
    ]),
    text: new Set(extractTerms(node.text)),
    attr: new Set([...extractTerms(node.ids), ...extractTerms(node.href)]),
    context: new Set(extractTerms(node.container)),
  };
}

function getRawPrimaryFields(node) {
  return [node.name, node.aria, node.label, node.placeholder, node.title, node.text]
    .filter((val) => typeof val === "string" && val.length > 0)
    .map((val) => val.toLowerCase());
}

export function rankFindNodes(nodes, query, limit = 20) {
  const maxResults = clampFiniteInt(limit, 20, 1, 100);
  const normalizedQuery = String(query || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const intent = parseQueryIntent(normalizedQuery);

  if (intent.totalContentTerms === 0 && intent.activeRoleHints.size === 0) {
    return {
      matches: [],
      totalMatching: 0,
      totalNodes: nodes.length,
    };
  }

  const ranked = [];
  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx];
    const matchesRole = intent.activeRoleHints.has(node.role);
    if (intent.roleOnly && !matchesRole) continue;

    let termPoints = 0;
    if (intent.wordTerms.length > 0) {
      const bags = buildNodeTokenBags(node);
      for (const term of intent.wordTerms) {
        const bestFieldPoints = Math.max(
          scoreTermAgainstBag(term, bags.primary) * FIELD_WEIGHTS.primary,
          scoreTermAgainstBag(term, bags.text) * FIELD_WEIGHTS.text,
          scoreTermAgainstBag(term, bags.attr) * FIELD_WEIGHTS.attr,
          scoreTermAgainstBag(term, bags.context) * FIELD_WEIGHTS.context
        );
        termPoints += bestFieldPoints;
      }
    }

    let rawFields = null;
    if (intent.symbolTerms.length > 0) {
      rawFields = getRawPrimaryFields(node);
      for (const sym of intent.symbolTerms) {
        termPoints += scoreSymbolAgainstFields(sym, rawFields);
      }
    }

    let baseScore = intent.totalContentTerms > 0 ? termPoints / intent.totalContentTerms : 0;
    if (baseScore === 0 && !intent.roleOnly) {
      if (intent.allowRoleOnlyFallback && matchesRole) {
        baseScore = 0.5;
      } else {
        continue;
      }
    }

    if (matchesRole) {
      baseScore += intent.hasExplicitRole ? 4.5 : 3.5;
    }

    if (intent.phrase && baseScore > 0) {
      const fields = rawFields || getRawPrimaryFields(node);
      if (fields.some((field) => normalizePhrase(field).includes(intent.phrase))) {
        baseScore += 3.5;
      }
    }

    const finalScore = applyNodeStateAdjustments(baseScore, node);
    ranked.push({ node, index: idx, score: finalScore });
  }

  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  return {
    matches: ranked.slice(0, maxResults).map(({ node, score }) => ({
      ref: node.ref,
      role: node.role,
      name: node.name || node.text || node.placeholder || node.aria || node.title || "",
      score: Math.round((score / FIELD_WEIGHTS.primary) * 1000) / 1000,
      visible: node.visible,
      inViewport: node.inViewport,
      disabled: node.disabled,
      ...(node.href ? { href: node.href } : {}),
      ...(node.placeholder ? { placeholder: node.placeholder } : {}),
    })),
    totalMatching: ranked.length,
    totalNodes: nodes.length,
  };
}
