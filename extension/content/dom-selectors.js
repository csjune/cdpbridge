(() => {
  if (globalThis.__cdpbridgeDomSelectors) return;

  const {
    SKIP_TAGS,
    isElementNode,
    isOverlayHost,
    isInsideOverlayHost,
    elementContainsAcrossShadow,
    queryAllDeep,
    deepElementFromPoint,
    cleanStr,
    assignRef,
    getRefElement,
  } = globalThis.__cdpbridgeDomShared;

  const {
    inferRole,
    isSensitive,
    buildLabelForMap,
    labelForElement,
    elementName,
    isVisible,
    isInteractive,
  } = globalThis.__cdpbridgeDomA11y;

  function isPlainCssSelector(target) {
    return (
      typeof target === "string" &&
      target.length > 0 &&
      !target.startsWith("ref_") &&
      !target.startsWith("xpath=") &&
      !target.startsWith("text=") &&
      !target.startsWith("placeholder=") &&
      !target.startsWith("label=") &&
      !target.startsWith("role=")
    );
  }

  function escapeAttrVal(val) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(val);
    }
    return String(val).replace(/(["\\])/g, "\\$1");
  }

  function matchBySelectorString(target) {
    if (target.startsWith("ref_")) {
      const el = getRefElement(target);
      return el ? [el] : [];
    }
    if (target.startsWith("xpath=")) {
      const expr = target.slice("xpath=".length);
      const snapshotType =
        typeof XPathResult !== "undefined" ? XPathResult.ORDERED_NODE_SNAPSHOT_TYPE : 7;
      const snap = document.evaluate(expr, document, null, snapshotType, null);
      const out = [];
      for (let i = 0; i < snap.snapshotLength; i += 1) {
        const node = snap.snapshotItem(i);
        if (isElementNode(node) && !isOverlayHost(node) && !isInsideOverlayHost(node)) {
          out.push(node);
        }
      }
      return out;
    }
    if (target.startsWith("text=")) {
      const needle = target.slice(5).trim().replace(/^["']|["']$/g, "").toLowerCase();
      if (!needle) return [];
      const all = queryAllDeep("*");
      // Pre-filter cheaply via textContent before touching innerText to avoid full-DOM reflow.
      const candidates = all.filter((el) => {
        const tag = el.tagName?.toLowerCase();
        if (!tag || isOverlayHost(el) || isInsideOverlayHost(el) || SKIP_TAGS.has(tag)) return false;
        const raw = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        if (!raw.includes(needle)) return false;
        const txt = cleanStr(el.innerText || el.textContent, 200).toLowerCase();
        return txt === needle || (isInteractive(el) && txt.includes(needle));
      });
      // Prefer innermost matching elements, while keeping interactive ancestors (e.g. button > span).
      const innermost = candidates.filter((el, i) => {
        if (isInteractive(el)) {
          return !candidates.some(
            (other, j) => j !== i && isInteractive(other) && elementContainsAcrossShadow(el, other)
          );
        }
        return !candidates.some(
          (other, j) =>
            j !== i &&
            (elementContainsAcrossShadow(el, other) ||
              (isInteractive(other) && elementContainsAcrossShadow(other, el)))
        );
      });
      innermost.sort((a, b) => Number(isInteractive(b)) - Number(isInteractive(a)));
      return innermost;
    }
    if (target.startsWith("placeholder=")) {
      const val = target.slice("placeholder=".length).trim().replace(/^["']|["']$/g, "");
      if (!val) return [];
      return queryAllDeep(`[placeholder*="${escapeAttrVal(val)}" i]`);
    }
    if (target.startsWith("label=")) {
      const needle = target.slice("label=".length).trim().replace(/^["']|["']$/g, "").toLowerCase();
      if (!needle) return [];
      const labelMap = buildLabelForMap(typeof document !== "undefined" ? document : null);
      return queryAllDeep(
        "input, textarea, select, [role='textbox'], [role='searchbox'], [role='combobox'], [role='checkbox'], [role='radio'], [role='switch'], [role='slider'], [role='spinbutton'], [contenteditable]"
      ).filter((el) => labelForElement(el, labelMap).toLowerCase().includes(needle));
    }
    if (target.startsWith("role=")) {
      const rest = target.slice("role=".length).trim();
      const m = /^([a-zA-Z0-9_-]+)(?:\[name=(?:"([^"]*)"|'([^']*)'|([^\]]*))\])?$/.exec(rest);
      if (!m) {
        throw new SyntaxError(`Invalid role selector syntax '${target}'`);
      }
      const wantRole = m[1].toLowerCase();
      const wantName = (m[2] ?? m[3] ?? (m[4] != null ? m[4].trim() : "")).toLowerCase();
      return queryAllDeep("*").filter((el) => {
        const tag = el.tagName?.toLowerCase();
        if (!tag || isOverlayHost(el) || isInsideOverlayHost(el) || SKIP_TAGS.has(tag)) return false;
        if (inferRole(el) !== wantRole) return false;
        if (!wantName) return true;
        return elementName(el).toLowerCase().includes(wantName);
      });
    }
    return queryAllDeep(target);
  }

  function buildDiagnostics(matches, action, target) {
    return {
      action,
      target,
      matchCount: matches.length,
      visibleCount: matches.filter((el) => isVisible(el)).length,
      matches: matches.slice(0, 5).map((el) => ({
        ref: assignRef(el),
        tag: el.tagName.toLowerCase(),
        role: inferRole(el),
        name: elementName(el),
        text: isSensitive(el) ? "[redacted]" : cleanStr(el.textContent, 80),
        visible: isVisible(el),
        disabled: Boolean(el.disabled || el.getAttribute?.("aria-disabled") === "true"),
      })),
    };
  }

  async function waitForStableRect(el) {
    // Background tabs throttle/pause rAF, so waiting 2 rAF frames would stall 100ms on fallback timers.
    if (typeof document !== "undefined" && document.hidden === true) {
      return el.getBoundingClientRect();
    }
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : (cb) => setTimeout(cb, 16);
    const waitFrame = () =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 50);
        raf(() => {
          clearTimeout(timer);
          resolve();
        });
      });

    let prev = el.getBoundingClientRect();
    let stableCount = 0;
    for (let i = 0; i < 6; i += 1) {
      await waitFrame();
      const next = el.getBoundingClientRect();
      if (
        Math.abs(prev.left - next.left) < 0.5 &&
        Math.abs(prev.top - next.top) < 0.5 &&
        Math.abs(prev.width - next.width) < 0.5 &&
        Math.abs(prev.height - next.height) < 0.5
      ) {
        stableCount += 1;
        if (stableCount >= 2) return next;
      } else {
        stableCount = 0;
      }
      prev = next;
    }
    return prev;
  }

  function matchSelectorPreferVisible(selector, { firstOnly = false } = {}) {
    const sel = String(selector);
    if (
      isPlainCssSelector(sel) &&
      typeof document !== "undefined" &&
      typeof document.querySelectorAll === "function"
    ) {
      const rawLight = document.querySelectorAll(sel);
      if (firstOnly) {
        let matchedAny = false;
        for (const el of rawLight) {
          if (isOverlayHost(el) || isInsideOverlayHost(el)) continue;
          matchedAny = true;
          if (isVisible(el)) {
            return { matches: [el], visibleMatches: [el], firstVisible: el, matchedAny: true };
          }
        }
        const shadowMatches = queryAllDeep(sel, document, { skipRootLightMatches: true });
        if (shadowMatches.length > 0) matchedAny = true;
        const firstVisible = shadowMatches.find((el) => isVisible(el)) || null;
        return {
          matches: shadowMatches,
          visibleMatches: firstVisible ? [firstVisible] : [],
          firstVisible,
          matchedAny,
        };
      }

      const lightMatches = Array.from(rawLight).filter(
        (el) => !isOverlayHost(el) && !isInsideOverlayHost(el)
      );
      const visibleLight = lightMatches.filter((el) => isVisible(el));
      if (visibleLight.length > 0) {
        return {
          matches: lightMatches,
          visibleMatches: visibleLight,
          firstVisible: visibleLight[0],
          matchedAny: true,
        };
      }
      const shadowMatches = queryAllDeep(sel, document, { skipRootLightMatches: true });
      const matches = lightMatches.length > 0 ? [...lightMatches, ...shadowMatches] : shadowMatches;
      const visibleShadow = shadowMatches.filter((el) => isVisible(el));
      return {
        matches,
        visibleMatches: visibleShadow,
        firstVisible: visibleShadow[0] || null,
        matchedAny: matches.length > 0,
      };
    }

    const matches = matchBySelectorString(sel);
    if (firstOnly) {
      const firstVisible = matches.find((el) => isVisible(el)) || null;
      return {
        matches,
        visibleMatches: firstVisible ? [firstVisible] : [],
        firstVisible,
        matchedAny: matches.length > 0,
      };
    }
    const visibleMatches = matches.filter((el) => isVisible(el));
    return {
      matches,
      visibleMatches,
      firstVisible: visibleMatches[0] || null,
      matchedAny: matches.length > 0,
    };
  }

  async function resolveTarget(target, opts = {}) {
    if (!target || typeof target !== "string") {
      return { ok: false, error: "Target selector or ref_N is required" };
    }
    let lookup;
    try {
      lookup = matchSelectorPreferVisible(target, { firstOnly: false });
    } catch (err) {
      return { ok: false, error: `Invalid target selector '${target}': ${err.message}` };
    }
    const { matches, visibleMatches } = lookup;

    if (matches.length === 0) {
      return {
        ok: false,
        error: `No element matched '${target}'.`,
        diagnostics: buildDiagnostics([], opts.action || "resolve", target),
      };
    }

    if (visibleMatches.length === 0) {
      return {
        ok: false,
        error: `Element matched '${target}' but is not visible.`,
        diagnostics: buildDiagnostics(matches, opts.action || "resolve", target),
      };
    }
    const el = visibleMatches[0];

    if (opts.scroll !== false) {
      el.scrollIntoView?.({ behavior: "instant", block: "center", inline: "center" });
    }

    const rect = opts.waitStable === false ? el.getBoundingClientRect() : await waitForStableRect(el);
    if (rect.width <= 0 || rect.height <= 0) {
      return {
        ok: false,
        error: `Element '${target}' has zero bounding box.`,
        diagnostics: buildDiagnostics(matches, opts.action || "resolve", target),
      };
    }

    const x = Math.round((rect.left + rect.width / 2) * 100) / 100;
    const y = Math.round((rect.top + rect.height / 2) * 100) / 100;

    if (opts.checkHitTarget) {
      const hit = deepElementFromPoint(x, y);
      if (hit && hit !== el && !elementContainsAcrossShadow(el, hit)) {
        let elPointerNone = false;
        try {
          elPointerNone =
            typeof getComputedStyle === "function" && getComputedStyle(el).pointerEvents === "none";
        } catch {
          // Ignore style read error
        }
        const containedInInteractiveHit =
          elementContainsAcrossShadow(hit, el) && (elPointerNone || isInteractive(hit));
        const isLabelForEl =
          (typeof HTMLLabelElement !== "undefined" &&
            hit instanceof HTMLLabelElement &&
            hit.control === el) ||
          hit.closest?.("label")?.control === el;
        if (!containedInInteractiveHit && !isLabelForEl) {
          const blockerTag = hit.tagName?.toLowerCase() || "unknown";
          const blockerText = isSensitive(hit) ? "[redacted]" : cleanStr(hit.textContent, 40);
          return {
            ok: false,
            error: `Target '${target}' at (${x}, ${y}) is obscured by <${blockerTag}> "${blockerText}".`,
            diagnostics: buildDiagnostics(matches, opts.action || "click", target),
          };
        }
      }
    }

    return {
      ok: true,
      ref: assignRef(el),
      x,
      y,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      disabled: Boolean(el.disabled || el.getAttribute?.("aria-disabled") === "true"),
      tag: el.tagName.toLowerCase(),
      matchCount: matches.length,
    };
  }

  function getIframeOffset(frameUrl = null) {
    let targetFrame;
    if (frameUrl === null) {
      targetFrame = window.frameElement;
      if (!targetFrame) return null;
    } else {
      // A hidden sibling can be the requested frame too. Check identity before visibility.
      const matches = queryAllDeep("iframe").filter((el) => frameUrl && el.src === frameUrl);
      if (matches.length > 1) {
        return { ok: false, error: `Ambiguous iframe URL: ${frameUrl}. Pass explicit (x, y) coordinates.` };
      }
      targetFrame = matches[0];
    }
    if (!targetFrame || !isVisible(targetFrame)) {
      return { ok: false, error: "Matching visible iframe not found" };
    }
    targetFrame.scrollIntoView?.({ behavior: "instant", block: "nearest", inline: "nearest" });
    const rect = targetFrame.getBoundingClientRect();
    let paddingLeft = 0;
    let paddingTop = 0;
    try {
      if (typeof getComputedStyle === "function") {
        const cs = getComputedStyle(targetFrame);
        paddingLeft = parseFloat(cs.paddingLeft) || 0;
        paddingTop = parseFloat(cs.paddingTop) || 0;
      }
    } catch {
      // Ignore style read error
    }
    return {
      ok: true,
      left: rect.left + (targetFrame.clientLeft || 0) + paddingLeft,
      top: rect.top + (targetFrame.clientTop || 0) + paddingTop,
    };
  }

  globalThis.__cdpbridgeDomSelectors = {
    isPlainCssSelector,
    matchBySelectorString,
    matchSelectorPreferVisible,
    buildDiagnostics,
    waitForStableRect,
    resolveTarget,
    getIframeOffset,
  };
})();
