(() => {
  if (globalThis.__cdpbridgeDomShared) return;

  const OVERLAY_HOST_ID = "cdpbridge-overlay-host";
  const SKIP_TAGS = new Set(["script", "style", "meta", "link", "noscript", "template"]);
  const SHADOW_HOST_TAGS = new Set([
    "article",
    "aside",
    "blockquote",
    "body",
    "div",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "main",
    "nav",
    "p",
    "section",
    "span",
  ]);
  const getShadowRoot = globalThis.chrome?.dom?.openOrClosedShadowRoot;

  const elementMap = Object.create(null);
  const reverseMap = new WeakMap();
  let refCounter = 0;

  function isElementNode(node) {
    return typeof Element !== "undefined"
      ? node instanceof Element && node.nodeType === 1
      : Boolean(node && node.nodeType === 1);
  }

  function isOverlayHost(el) {
    return Boolean(el && el.id === OVERLAY_HOST_ID);
  }

  function isInsideOverlayHost(el) {
    let cur = el;
    while (cur) {
      if (isOverlayHost(cur)) return true;
      cur = cur.parentNode || cur.host || null;
    }
    return false;
  }

  function readShadow(el) {
    if (!isElementNode(el)) return null;
    if (el.shadowRoot) return el.shadowRoot;
    if (typeof getShadowRoot === "function") {
      const local = el.localName || el.tagName?.toLowerCase() || "";
      if (local.includes("-") || SHADOW_HOST_TAGS.has(local)) {
        try {
          return getShadowRoot.call(globalThis.chrome.dom, el) || null;
        } catch {
          // Ignore shadow read error
        }
      }
    }
    return null;
  }

  function childElementsAndShadow(el) {
    if (!el || isOverlayHost(el)) return [];
    const out = [];
    const shadow = readShadow(el);
    if (shadow && shadow.children) {
      for (const c of shadow.children) {
        if (!isOverlayHost(c)) out.push(c);
      }
    }
    if (el.children) {
      for (const c of el.children) {
        if (!isOverlayHost(c)) out.push(c);
      }
    }
    return out;
  }

  function elementContainsAcrossShadow(ancestor, descendant) {
    let cur = descendant;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentNode || cur.host || null;
    }
    return false;
  }

  function queryAllDeep(
    selector,
    root = typeof document !== "undefined" ? document : null,
    opts = null
  ) {
    if (!root || typeof root.querySelectorAll !== "function") return [];
    if (isOverlayHost(root) || isInsideOverlayHost(root)) return [];

    const skipRootLightMatches = Boolean(opts && opts.skipRootLightMatches);
    // Validate selector syntax up front so invalid CSS throws SyntaxError directly.
    const rootMatches =
      selector === "*" || skipRootLightMatches ? null : root.querySelectorAll(selector);

    const overlayHost =
      typeof document !== "undefined" ? document.getElementById?.(OVERLAY_HOST_ID) : null;
    const checkOverlayAncestors = Boolean(
      overlayHost && (overlayHost.childElementCount > 0 || overlayHost.children?.length > 0)
    );
    const isExcludedOverlay = (el) =>
      isOverlayHost(el) || (checkOverlayAncestors && isInsideOverlayHost(el));

    const results = [];
    const seen = new Set();

    function addMatch(el) {
      if (!el || seen.has(el) || isExcludedOverlay(el)) return;
      seen.add(el);
      results.push(el);
    }

    function search(scope, precomputedMatches, skipScopeMatches = false) {
      if (!scope || isExcludedOverlay(scope)) return;
      const starList = scope.querySelectorAll("*");
      if (!skipScopeMatches) {
        if (selector === "*") {
          for (const el of starList) {
            addMatch(el);
          }
        } else {
          let matched = precomputedMatches;
          if (!matched) {
            try {
              matched = scope.querySelectorAll(selector);
            } catch {
              matched = [];
            }
          }
          for (const el of matched) {
            addMatch(el);
          }
        }
      }
      if (isElementNode(scope)) {
        const ownSr = readShadow(scope);
        if (ownSr) search(ownSr, null, false);
      }
      for (const el of starList) {
        if (isExcludedOverlay(el)) continue;
        const sr = readShadow(el);
        if (sr) search(sr, null, false);
      }
    }

    search(root, rootMatches, skipRootLightMatches);
    return results;
  }

  function deepElementFromPoint(x, y) {
    if (typeof document === "undefined") return null;
    let cur = null;
    if (typeof document.elementsFromPoint === "function") {
      const stack = document.elementsFromPoint(x, y) || [];
      cur =
        stack.find(
          (candidate) => candidate && !isOverlayHost(candidate) && !isInsideOverlayHost(candidate)
        ) || null;
    } else if (typeof document.elementFromPoint === "function") {
      const top = document.elementFromPoint(x, y);
      cur = top && !isOverlayHost(top) && !isInsideOverlayHost(top) ? top : null;
    }

    while (cur) {
      if (isOverlayHost(cur) || isInsideOverlayHost(cur)) return null;
      const sr = readShadow(cur);
      if (!sr) break;
      let inner = null;
      if (typeof sr.elementsFromPoint === "function") {
        const srStack = sr.elementsFromPoint(x, y) || [];
        inner =
          srStack.find(
            (candidate) => candidate && !isOverlayHost(candidate) && !isInsideOverlayHost(candidate)
          ) || null;
      } else if (typeof sr.elementFromPoint === "function") {
        inner = sr.elementFromPoint(x, y);
      }
      if (!inner || inner === cur || isOverlayHost(inner) || isInsideOverlayHost(inner)) break;
      cur = inner;
    }
    return cur;
  }

  function cleanStr(val, max = 120) {
    if (val == null) return "";
    let s = String(val).replace(/\s+/g, " ").trim();
    if (s.length > max) s = `${s.slice(0, max)}...`;
    return s;
  }

  function assignRef(el) {
    let ref = reverseMap.get(el) || null;
    if (ref) {
      const wr = elementMap[ref];
      if (!wr || wr.deref() !== el) ref = null;
    }
    if (!ref) {
      refCounter += 1;
      ref = `ref_${refCounter}`;
      elementMap[ref] = new WeakRef(el);
      reverseMap.set(el, ref);
    }
    return ref;
  }

  function pruneDeadRefs() {
    for (const key of Object.keys(elementMap)) {
      if (!elementMap[key]?.deref()) {
        delete elementMap[key];
      }
    }
  }

  function getRefElement(ref) {
    const wr = elementMap[ref];
    if (!wr) return null;
    const el = wr.deref();
    if (!el || !el.isConnected) {
      delete elementMap[ref];
      return null;
    }
    return el;
  }

  globalThis.__cdpbridgeDomShared = {
    OVERLAY_HOST_ID,
    SKIP_TAGS,
    isElementNode,
    isOverlayHost,
    isInsideOverlayHost,
    readShadow,
    childElementsAndShadow,
    elementContainsAcrossShadow,
    queryAllDeep,
    deepElementFromPoint,
    cleanStr,
    assignRef,
    pruneDeadRefs,
    getRefElement,
  };
})();
