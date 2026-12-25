(() => {
  if (globalThis.__cdpbridgeDomA11y) return;

  const { cleanStr } = globalThis.__cdpbridgeDomShared;

  const HEADING_TAG_RE = /^h[1-6]$/;
  const HEADING_TAGS = Array.from({ length: 6 }, (_, idx) => `h${idx + 1}`);

  const TAG_ROLE_MAP = {
    a: "link",
    article: "article",
    aside: "complementary",
    button: "button",
    dialog: "dialog",
    footer: "contentinfo",
    form: "form",
    header: "banner",
    iframe: "iframe",
    img: "image",
    label: "label",
    li: "listitem",
    main: "main",
    nav: "navigation",
    ol: "list",
    section: "region",
    select: "combobox",
    table: "table",
    textarea: "textbox",
    ul: "list",
  };

  const INTERACTIVE_TAGS = new Set([
    "a",
    "button",
    "input",
    "select",
    "textarea",
    "details",
    "summary",
    "option",
  ]);

  const INTERACTIVE_ROLES = new Set([
    "button",
    "link",
    "textbox",
    "searchbox",
    "checkbox",
    "radio",
    "combobox",
    "listbox",
    "option",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "tab",
    "switch",
    "slider",
    "spinbutton",
  ]);

  const KNOWN_ARIA_ROLES = new Set([
    ...INTERACTIVE_ROLES,
    ...Object.values(TAG_ROLE_MAP),
    "heading",
    "alert",
    "alertdialog",
    "application",
    "blockquote",
    "caption",
    "cell",
    "code",
    "columnheader",
    "definition",
    "deletion",
    "directory",
    "document",
    "emphasis",
    "feed",
    "figure",
    "generic",
    "grid",
    "gridcell",
    "group",
    "img",
    "insertion",
    "log",
    "marquee",
    "math",
    "menu",
    "menubar",
    "meter",
    "none",
    "note",
    "paragraph",
    "presentation",
    "progressbar",
    "radiogroup",
    "row",
    "rowgroup",
    "rowheader",
    "scrollbar",
    "search",
    "separator",
    "status",
    "strong",
    "subscript",
    "superscript",
    "tablist",
    "tabpanel",
    "term",
    "time",
    "timer",
    "toolbar",
    "tooltip",
    "tree",
    "treegrid",
    "treeitem",
  ]);

  const LANDMARK_TAGS = new Set([
    ...HEADING_TAGS,
    "nav",
    "main",
    "header",
    "footer",
    "section",
    "article",
    "aside",
    "form",
    "table",
    "dialog",
  ]);

  const SENSITIVE_AUTOCOMPLETE = [
    "current-password",
    "new-password",
    "one-time-code",
    "cc-number",
    "cc-csc",
    "cc-exp",
    "cc-exp-month",
    "cc-exp-year",
  ];

  const CONTAINER_TAGS = new Set([
    "tr",
    "li",
    "article",
    "dialog",
    "fieldset",
    "form",
    "section",
    "aside",
    "nav",
  ]);

  const CONTAINER_ROLES = new Set(["row", "listitem", "article", "dialog", "alertdialog"]);

  const ID_ATTRS = ["id", "name", "data-testid", "data-test-id", "data-test"];

  const LABELABLE_TAGS = new Set([
    "input",
    "textarea",
    "select",
    "button",
    "meter",
    "output",
    "progress",
  ]);

  const LABELABLE_ROLES = new Set([
    "textbox",
    "combobox",
    "listbox",
    "checkbox",
    "radio",
    "switch",
    "slider",
    "spinbutton",
    "searchbox",
  ]);

  function escapeCssIdent(str) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(str);
    }
    return String(str).replace(/([^\w-])/g, "\\$1");
  }

  function explicitRole(el) {
    const raw = el.getAttribute?.("role");
    if (!raw) return null;
    const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;
    return tokens.find((t) => KNOWN_ARIA_ROLES.has(t)) || tokens[0];
  }

  function inferRole(el) {
    const explicit = explicitRole(el);
    if (explicit) return explicit;
    const tag = el.tagName?.toLowerCase() || "";
    if (tag === "input") {
      const t = (el.getAttribute?.("type") || el.type || "text").toLowerCase();
      if (t === "submit" || t === "button" || t === "reset" || t === "file") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return "searchbox";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      return "textbox";
    }
    if (HEADING_TAG_RE.test(tag)) return "heading";
    return TAG_ROLE_MAP[tag] || "generic";
  }

  function isSensitive(el) {
    const tag = el.tagName?.toLowerCase() || "";
    const type = (el.getAttribute?.("type") || el.type || "").toLowerCase();
    if (type === "password" || type === "hidden") return true;
    const ac = (el.getAttribute?.("autocomplete") || "").toLowerCase();
    if (ac && SENSITIVE_AUTOCOMPLETE.some((token) => ac.includes(token))) return true;
    if ((tag === "input" || tag === "textarea") && typeof getComputedStyle === "function") {
      try {
        const cs = getComputedStyle(el);
        const wts = cs.webkitTextSecurity;
        if (wts && wts !== "none") return true;
        if ((cs.fontFamily || "").toLowerCase().includes("text-security")) return true;
      } catch {
        // Ignore style read error
      }
    }
    return false;
  }

  function directText(el) {
    const textNodeType = typeof Node !== "undefined" ? Node.TEXT_NODE : 3;
    let text = "";
    for (const child of el.childNodes || []) {
      if (child.nodeType === textNodeType) {
        text += child.textContent || "";
      }
    }
    return cleanStr(text, 120);
  }

  function canHaveForLabel(el) {
    if (!el) return false;
    const tag = el.tagName?.toLowerCase() || "";
    if (LABELABLE_TAGS.has(tag) || tag.includes("-")) return true;
    const role = explicitRole(el);
    if (role && LABELABLE_ROLES.has(role)) return true;
    if (el.isContentEditable) return true;
    const ce = el.getAttribute?.("contenteditable");
    if (ce != null && ["", "true", "plaintext-only"].includes(ce.toLowerCase())) return true;
    return false;
  }

  function indexLabelsInScope(scope) {
    const map = new Map();
    if (!scope) return map;
    let labels = null;
    if (typeof scope.getElementsByTagName === "function") {
      try {
        labels = scope.getElementsByTagName("label");
      } catch {
        labels = null;
      }
    }
    if (!labels && typeof scope.querySelectorAll === "function") {
      try {
        labels = scope.querySelectorAll("label[for]");
      } catch {
        labels = null;
      }
    }
    if (!labels) return map;
    for (const lbl of labels) {
      const forId = lbl.getAttribute?.("for");
      if (forId && !map.has(forId)) {
        map.set(forId, lbl);
      }
    }
    return map;
  }

  function resolveIndexedLabel(map, id) {
    if (!map || !id || !map.has(id)) return "";
    const entry = map.get(id);
    if (typeof entry === "string") return entry;
    const text = entry ? cleanStr(entry.innerText || entry.textContent, 80) : "";
    map.set(id, text);
    return text;
  }

  function buildLabelForMap(root = typeof document !== "undefined" ? document : null) {
    const doc = typeof document !== "undefined" ? document : null;
    const docScope = root || doc;
    const docMap = indexLabelsInScope(docScope);
    const byRoot = new WeakMap();
    if (docScope) byRoot.set(docScope, docMap);
    if (doc && doc !== docScope) {
      byRoot.set(doc, indexLabelsInScope(doc));
    }

    function getScopeMap(rootNode) {
      if (!rootNode) return docMap;
      let m = byRoot.get(rootNode);
      if (!m) {
        m = indexLabelsInScope(rootNode);
        byRoot.set(rootNode, m);
      }
      return m;
    }

    return {
      hasForId(el) {
        if (!el || !el.id || !canHaveForLabel(el)) return false;
        const rootNode = typeof el.getRootNode === "function" ? el.getRootNode() : doc;
        const scopeMap = getScopeMap(rootNode);
        if (scopeMap.has(el.id)) return true;
        if (doc && rootNode !== doc) {
          return getScopeMap(doc).has(el.id);
        }
        return false;
      },
      lookup(el, rootNode) {
        if (!el || !el.id) return "";
        const scopeMap = getScopeMap(rootNode);
        const hit = resolveIndexedLabel(scopeMap, el.id);
        if (hit) return hit;
        if (doc && rootNode !== doc) {
          return resolveIndexedLabel(getScopeMap(doc), el.id);
        }
        return "";
      },
    };
  }

  function labelForElement(el, labelMap = null) {
    if (el.labels && el.labels.length > 0) {
      const joined = Array.from(el.labels)
        .slice(0, 3)
        .map((l) => cleanStr(l.innerText || l.textContent, 80))
        .filter(Boolean)
        .join(" ");
      if (joined) return joined;
    }

    const doc = typeof document !== "undefined" ? document : null;
    const rootNode = typeof el.getRootNode === "function" ? el.getRootNode() : doc;

    if (el.id && canHaveForLabel(el)) {
      if (labelMap) {
        if (typeof labelMap.lookup === "function") {
          const hit = labelMap.lookup(el, rootNode);
          if (hit) return hit;
        } else if (labelMap instanceof Map) {
          const hit = resolveIndexedLabel(labelMap, el.id);
          if (hit) return hit;
        }
      } else {
        const skipDocScan =
          rootNode === doc &&
          typeof doc?.getElementsByTagName === "function" &&
          doc.getElementsByTagName("label").length === 0;
        if (!skipDocScan) {
          try {
            const sel = `label[for="${escapeCssIdent(el.id)}"]`;
            let lbl =
              rootNode && typeof rootNode.querySelector === "function"
                ? rootNode.querySelector(sel)
                : null;
            if (!lbl && doc && rootNode !== doc && typeof doc.querySelector === "function") {
              const docHasLabels =
                typeof doc.getElementsByTagName !== "function" ||
                doc.getElementsByTagName("label").length > 0;
              if (docHasLabels) {
                lbl = doc.querySelector(sel);
              }
            }
            if (lbl) return cleanStr(lbl.innerText || lbl.textContent, 80);
          } catch {
            // Ignore invalid selector
          }
        }
      }
    }

    const labelledBy = el.getAttribute?.("aria-labelledby");
    if (labelledBy) {
      const findById = (id) => {
        if (!id) return null;
        if (rootNode) {
          if (typeof rootNode.getElementById === "function") {
            const hit = rootNode.getElementById(id);
            if (hit) return hit;
          } else if (typeof rootNode.querySelector === "function") {
            try {
              const hit = rootNode.querySelector(`#${escapeCssIdent(id)}`);
              if (hit) return hit;
            } catch {
              // Ignore
            }
          }
        }
        if (doc && rootNode !== doc && typeof doc.getElementById === "function") {
          return doc.getElementById(id);
        }
        return null;
      };

      const parts = labelledBy
        .trim()
        .split(/\s+/)
        .slice(0, 3)
        .map((id) => {
          const refEl = findById(id);
          return refEl ? cleanStr(refEl.innerText || refEl.textContent, 60) : "";
        })
        .filter(Boolean);
      if (parts.length) return parts.join(" ");
    }

    return "";
  }

  function elementName(el, textCache = null) {
    const tag = el.tagName?.toLowerCase() || "";
    const aria = cleanStr(el.getAttribute?.("aria-label"), 100);
    if (aria) return aria;
    const lbl = labelForElement(el, textCache?.labelMap || null);
    if (textCache) textCache.label = lbl;
    if (lbl) return lbl;
    const placeholder = cleanStr(el.getAttribute?.("placeholder"), 100);
    if (placeholder) return placeholder;
    const title = cleanStr(el.getAttribute?.("title"), 100);
    if (title) return title;
    const alt = cleanStr(el.getAttribute?.("alt"), 100);
    if (alt) return alt;

    if (tag === "input") {
      const t = (el.getAttribute?.("type") || el.type || "").toLowerCase();
      if ((t === "submit" || t === "button" || t === "reset") && el.value) {
        return cleanStr(el.value, 100);
      }
      if (isSensitive(el)) return el.value ? "[redacted]" : "";
      if (el.value) return cleanStr(el.value, 60);
    }
    if (tag === "textarea") {
      if (isSensitive(el)) return el.value ? "[redacted]" : "";
      if (el.value) return cleanStr(el.value, 60);
    }
    if (tag === "select") {
      if (isSensitive(el)) return "[redacted]";
      const sel = el.options?.[el.selectedIndex];
      if (sel) return cleanStr(sel.textContent, 80);
    }
    if (INTERACTIVE_TAGS.has(tag) || LANDMARK_TAGS.has(tag) || INTERACTIVE_ROLES.has(inferRole(el))) {
      const raw120 = cleanStr(el.innerText || el.textContent, 120);
      if (textCache) textCache.raw = raw120;
      const t = raw120.length > 100 ? cleanStr(raw120, 100) : raw120;
      if (t) return t;
    }
    const dt = directText(el);
    if (dt.length >= 2) return dt;
    return "";
  }

  function findParentSelect(optionEl) {
    if (typeof optionEl.closest === "function") {
      return optionEl.closest("select");
    }
    let cur = optionEl.parentElement;
    while (cur) {
      if (cur.tagName?.toLowerCase() === "select") return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function getVisibilityInfo(el) {
    if (!el || !el.isConnected) {
      return { visible: false, inViewport: false, rect: null };
    }
    const tag = el.tagName?.toLowerCase() || "";
    if (tag === "option") {
      const select = findParentSelect(el);
      if (select && select !== el) {
        return getVisibilityInfo(select);
      }
      return { visible: true, inViewport: true, rect: null };
    }
    try {
      if (typeof el.checkVisibility === "function") {
        if (
          !el.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
            opacityProperty: true,
            visibilityProperty: true,
          })
        ) {
          return { visible: false, inViewport: false, rect: null };
        }
      } else if (typeof getComputedStyle === "function") {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") {
          return { visible: false, inViewport: false, rect: null };
        }
      }
    } catch {
      return { visible: false, inViewport: false, rect: null };
    }
    if (typeof el.getBoundingClientRect !== "function") {
      return { visible: false, inViewport: false, rect: null };
    }
    const rect = el.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0;
    const vw = typeof window !== "undefined" ? window.innerWidth : 0;
    const vh = typeof window !== "undefined" ? window.innerHeight : 0;
    const inViewport =
      visible && rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw;
    return { visible, inViewport, rect };
  }

  function isVisible(el) {
    return getVisibilityInfo(el).visible;
  }

  function isInViewport(el) {
    return getVisibilityInfo(el).inViewport;
  }

  function isInteractive(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (INTERACTIVE_TAGS.has(tag)) return true;
    const role = explicitRole(el);
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute?.("onclick") || el.hasAttribute?.("tabindex")) {
      return el.getAttribute("tabindex") !== "-1" || el.hasAttribute("onclick");
    }
    const ce = (el.getAttribute?.("contenteditable") || "").toLowerCase();
    if (ce === "" && el.hasAttribute?.("contenteditable")) return true;
    if (ce === "true" || ce === "plaintext-only") return true;
    return false;
  }

  function parentAcrossShadow(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const pn = node.parentNode;
    if (pn) {
      if (pn.nodeType === 1) return pn;
      if (pn.host) return pn.host;
    }
    return node.host || null;
  }

  function containerContext(el, containerCache = null) {
    const body = typeof document !== "undefined" ? document.body : null;
    const docEl = typeof document !== "undefined" ? document.documentElement : null;
    let cur = parentAcrossShadow(el);
    for (let i = 0; i < 6 && cur && cur !== body && cur !== docEl; i += 1) {
      const tag = cur.tagName?.toLowerCase() || "";
      const role = explicitRole(cur) || "";
      if (CONTAINER_TAGS.has(tag) || CONTAINER_ROLES.has(role)) {
        if (containerCache && containerCache.has(cur)) {
          return containerCache.get(cur);
        }
        const ctx = cleanStr(cur.innerText || cur.textContent, 160);
        if (containerCache) {
          containerCache.set(cur, ctx);
        }
        return ctx;
      }
      cur = parentAcrossShadow(cur);
    }
    return "";
  }

  globalThis.__cdpbridgeDomA11y = {
    TAG_ROLE_MAP,
    INTERACTIVE_TAGS,
    INTERACTIVE_ROLES,
    LANDMARK_TAGS,
    SENSITIVE_AUTOCOMPLETE,
    CONTAINER_TAGS,
    CONTAINER_ROLES,
    ID_ATTRS,
    LABELABLE_TAGS,
    LABELABLE_ROLES,
    explicitRole,
    inferRole,
    isSensitive,
    directText,
    canHaveForLabel,
    buildLabelForMap,
    labelForElement,
    elementName,
    getVisibilityInfo,
    isVisible,
    isInViewport,
    isInteractive,
    containerContext,
  };
})();
