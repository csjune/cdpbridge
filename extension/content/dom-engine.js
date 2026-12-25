(() => {
  if (globalThis.__cdpbridgeDomEngine) return;

  const {
    SKIP_TAGS,
    isOverlayHost,
    isInsideOverlayHost,
    readShadow,
    childElementsAndShadow,
    queryAllDeep,
    deepElementFromPoint,
    cleanStr,
    assignRef,
    pruneDeadRefs,
    getRefElement,
  } = globalThis.__cdpbridgeDomShared;

  const {
    LANDMARK_TAGS,
    ID_ATTRS,
    inferRole,
    isSensitive,
    directText,
    buildLabelForMap,
    labelForElement,
    elementName,
    getVisibilityInfo,
    isVisible,
    isInteractive,
    containerContext,
  } = globalThis.__cdpbridgeDomA11y;

  const {
    matchBySelectorString,
    matchSelectorPreferVisible,
    resolveTarget,
    getIframeOffset,
  } = globalThis.__cdpbridgeDomSelectors;

  const lastSnapshots = new Map();

  function isSubtreeHidden(el) {
    if (el.getAttribute?.("aria-hidden") === "true") return true;
    try {
      if (typeof getComputedStyle === "function") {
        const cs = getComputedStyle(el);
        if (cs && cs.display) {
          return cs.display === "none";
        }
      }
    } catch {
      // Ignore style read error
    }
    return el.hidden === true || el.style?.display === "none";
  }

  function shouldInclude(el, filter, isRootOverride) {
    const tag = el.tagName?.toLowerCase() || "";
    if (!tag || isOverlayHost(el) || SKIP_TAGS.has(tag)) return false;
    if (isRootOverride) return true;

    if (filter === "interactive") {
      if (!isInteractive(el) && tag !== "iframe") return false;
      if (el.getAttribute?.("aria-hidden") === "true") return false;
      const vis = getVisibilityInfo(el);
      return vis.visible && vis.inViewport;
    }

    if (filter !== "all") {
      if (el.getAttribute?.("aria-hidden") === "true") return false;
      const vis = getVisibilityInfo(el);
      if (!vis.visible || !vis.inViewport) return false;
    }

    if (isInteractive(el) || LANDMARK_TAGS.has(tag) || tag === "iframe") return true;
    const role = inferRole(el);
    if (role !== "generic" && role !== "image") return true;
    return directText(el).length >= 2;
  }

  function formatLine(el, depth, ref, labelMap = null) {
    const tag = el.tagName.toLowerCase();
    const role = inferRole(el);
    const name = elementName(el, labelMap ? { labelMap } : null).replace(/"/g, '\\"');
    const parts = [`${" ".repeat(depth)}${role}`];
    if (name) parts.push(`"${name}"`);
    parts.push(`[${ref}]`);

    const inputTypeAttr = el.getAttribute?.("type");
    if (tag === "input" && inputTypeAttr) {
      parts.push(`type=${inputTypeAttr}`);
    }
    if (tag === "a" && el.getAttribute?.("href")) {
      parts.push(`href="${cleanStr(el.getAttribute("href"), 80)}"`);
    }
    if ((tag === "input" || tag === "textarea") && el.value && !isSensitive(el)) {
      parts.push(`val="${cleanStr(el.value, 40).replace(/"/g, '\\"')}"`);
    }
    const inputType = (inputTypeAttr || el.type || "").toLowerCase();
    if (tag === "input" && (inputType === "checkbox" || inputType === "radio")) {
      parts.push(el.checked ? "(checked)" : "(unchecked)");
    }
    if (el.disabled || el.getAttribute?.("aria-disabled") === "true") {
      parts.push("(disabled)");
    }
    if (tag === "iframe") {
      const src = el.getAttribute?.("src");
      if (src) parts.push(`src="${cleanStr(src, 80)}"`);
    }
    return parts.join(" ");
  }

  function computeCompactDiff(prevLines, nextLines) {
    const prevNorm = prevLines.map((l) => l.trimStart());
    const nextNorm = nextLines.map((l) => l.trimStart());
    const prevSet = new Set(prevNorm);
    const nextSet = new Set(nextNorm);
    const diffLines = [];
    let unchanged = 0;

    for (const line of prevNorm) {
      if (!nextSet.has(line)) diffLines.push(`- ${line}`);
    }
    for (const line of nextNorm) {
      if (!prevSet.has(line)) {
        diffLines.push(`+ ${line}`);
      } else {
        unchanged += 1;
      }
    }
    if (diffLines.length === 0) {
      return `[No changes vs previous snapshot (${unchanged} elements unchanged)]`;
    }
    return `[Diff vs previous snapshot: ${unchanged} unchanged]\n` + diffLines.join("\n");
  }

  function generateTree(opts = {}) {
    const filter = opts.filter || "interactive";
    const maxDepth = opts.depth ?? 15;
    const maxChars = opts.maxChars ?? 40000;
    const refId = opts.refId || null;
    const refPrefix = typeof opts.refPrefix === "string" ? opts.refPrefix : "";
    const diff = opts.diff === true;
    const maxElements = 10000;

    let rootEl = document.body || document.documentElement;
    if (refId) {
      rootEl = getRefElement(refId);
      if (!rootEl) {
        return {
          error: `Element '${refPrefix}${refId}' not found or removed. Re-run cdpbridge_read_page without refId.`,
          pageContent: "",
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      }
    }

    const lines = [];
    const iframeRefs = [];
    const labelMap = buildLabelForMap(typeof document !== "undefined" ? document : null);
    let count = 0;

    function walk(el, d) {
      if (!el || count >= maxElements || d > maxDepth) return;
      const tag = el.tagName?.toLowerCase();
      if (!tag || isOverlayHost(el) || SKIP_TAGS.has(tag)) return;

      const isRootOverride = Boolean(refId && el === rootEl);
      if (filter !== "all" && !isRootOverride && isSubtreeHidden(el)) return;

      const include = shouldInclude(el, filter, isRootOverride);
      if (include) {
        const ref = assignRef(el);
        const fullRef = refPrefix ? `${refPrefix}${ref}` : ref;
        count += 1;
        lines.push(formatLine(el, d, fullRef, labelMap));
        if (tag === "iframe") {
          iframeRefs.push(fullRef);
        }
      }
      const nextDepth = include ? d + 1 : d;
      if (nextDepth <= maxDepth) {
        for (const child of childElementsAndShadow(el)) {
          walk(child, nextDepth);
          if (count >= maxElements) break;
        }
      }
    }

    if (rootEl) walk(rootEl, 0);
    pruneDeadRefs();

    const diffKey = `${refPrefix}${filter}:${refId || "root"}`;
    const prevLines = lastSnapshots.get(diffKey);
    if (!lastSnapshots.has(diffKey) && lastSnapshots.size >= 30) {
      const oldestKey = lastSnapshots.keys().next().value;
      if (oldestKey !== undefined) lastSnapshots.delete(oldestKey);
    }
    lastSnapshots.set(diffKey, lines);

    const isDiff = diff && Array.isArray(prevLines);
    let output = isDiff ? computeCompactDiff(prevLines, lines) : lines.join("\n");

    if (lines.length === 0 && !isDiff) {
      output = `(No ${filter} elements found in current view; try scrolling or filter="viewport"/"all")`;
    } else if (count >= maxElements) {
      output += `\n[truncated at ${maxElements} elements]`;
    }

    if (maxChars && output.length > maxChars) {
      const cut = output.lastIndexOf("\n", maxChars);
      const idx = cut > 0 ? cut : maxChars;
      output =
        output.slice(0, idx) +
        `\n[truncated at ${idx} of ${output.length} chars; use filter="interactive", depth, or refId]`;
    }

    return {
      pageContent: output,
      elementCount: count,
      iframeRefs,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: window.scrollX, y: window.scrollY },
    };
  }

  function collectFindNodes() {
    const deadline = Date.now() + 1500;
    const nodes = [];
    const root = document.body || document.documentElement;
    if (!root) return { nodes };

    const labelMap = buildLabelForMap(typeof document !== "undefined" ? document : null);
    const containerCache = new WeakMap();
    const stack = [root];
    let visited = 0;
    while (stack.length > 0 && nodes.length < 4000 && visited < 15000) {
      const el = stack.pop();
      visited += 1;
      const tag = el?.tagName?.toLowerCase();
      if (!tag || isOverlayHost(el) || SKIP_TAGS.has(tag)) continue;

      const isFileInput =
        tag === "input" && (el.getAttribute?.("type") || el.type || "").toLowerCase() === "file";
      if (!isFileInput && isSubtreeHidden(el)) {
        // Skip hidden leaf elements and SVGs without <foreignObject>, which cannot contain <input type="file">.
        const hasChildEl =
          el.firstElementChild != null || (Array.isArray(el.children) && el.children.length > 0);
        if (!hasChildEl && !readShadow(el)) {
          continue;
        }
        const isSvg = tag === "svg" || el.namespaceURI === "http://www.w3.org/2000/svg";
        if (isSvg) {
          const hasForeignObj =
            typeof el.getElementsByTagName === "function"
              ? el.getElementsByTagName("foreignObject").length > 0
              : Boolean(el.querySelector?.("foreignObject"));
          if (!hasForeignObj) continue;
        }
        // Still surface hidden <input type="file"> (including inside Shadow DOM) within hidden wrappers.
        const hiddenFiles = queryAllDeep('input[type="file"]', el);
        for (let i = hiddenFiles.length - 1; i >= 0; i -= 1) {
          if (hiddenFiles[i] && !isOverlayHost(hiddenFiles[i])) {
            stack.push(hiddenFiles[i]);
          }
        }
        continue;
      }

      const inter = isFileInput || isInteractive(el);
      const isLandmark = LANDMARK_TAGS.has(tag);
      let candidateDirectText = null;
      let skipVisAndInclude = false;

      if (!inter && !isLandmark) {
        // Skip expensive checkVisibility + getBoundingClientRect on empty layout/SVG wrappers
        // that cannot produce a non-empty elementName().
        const hasCheapNameAttr = Boolean(
          el.getAttribute?.("aria-label") ||
            el.getAttribute?.("aria-labelledby") ||
            el.getAttribute?.("placeholder") ||
            el.getAttribute?.("title") ||
            el.getAttribute?.("alt")
        );
        const hasForLabel =
          !hasCheapNameAttr &&
          Boolean((el.labels && el.labels.length > 0) || labelMap.hasForId(el));
        if (!hasCheapNameAttr && !hasForLabel) {
          const dt = directText(el);
          if (dt.length < 2) {
            skipVisAndInclude = true;
          } else {
            candidateDirectText = dt;
          }
        }
      }

      if (!skipVisAndInclude) {
        const hiddenAttr = el.getAttribute?.("aria-hidden") === "true";
        const visInfo = hiddenAttr ? { visible: false, inViewport: false } : getVisibilityInfo(el);
        const vis = visInfo.visible;
        const inView = visInfo.inViewport;
        const textCache = { raw: null, label: undefined, labelMap };
        const name =
          inter || isLandmark || vis
            ? candidateDirectText !== null
              ? candidateDirectText
              : elementName(el, textCache)
            : "";

        if (inter || isLandmark || (vis && name.length > 0)) {
          const ref = assignRef(el);
          const role = isFileInput ? "file-input" : inferRole(el);
          const sensitive = isSensitive(el);
          const ids = ID_ATTRS.map((attr) => el.getAttribute?.(attr)).filter(Boolean).join(" ");

          const node = {
            ref,
            tag,
            role,
            name,
            aria: cleanStr(el.getAttribute?.("aria-label"), 100),
            label:
              textCache.label !== undefined
                ? textCache.label
                : candidateDirectText !== null
                  ? ""
                  : labelForElement(el, labelMap),
            placeholder: cleanStr(el.getAttribute?.("placeholder"), 100),
            title: cleanStr(el.getAttribute?.("title"), 100),
            text: sensitive
              ? "[redacted]"
              : inter
                ? textCache.raw !== null
                  ? textCache.raw
                  : cleanStr(el.innerText || el.textContent, 120)
                : candidateDirectText !== null
                  ? candidateDirectText
                  : directText(el),
            href: cleanStr(el.getAttribute?.("href"), 140),
            ids: cleanStr(ids, 100),
            container: Date.now() < deadline && inter ? containerContext(el, containerCache) : "",
            visible: vis,
            inViewport: inView,
            disabled: Boolean(el.disabled || el.getAttribute?.("aria-disabled") === "true"),
          };
          nodes.push(node);
        }
      }

      const children = childElementsAndShadow(el);
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const c = children[i];
        const cTag = c?.tagName?.toLowerCase();
        if (c && !isOverlayHost(c) && (!cTag || !SKIP_TAGS.has(cTag))) {
          stack.push(c);
        }
      }
    }
    pruneDeadRefs();
    return { nodes };
  }

  function parseBool(val) {
    if (typeof val === "boolean") return val;
    if (typeof val === "number") return val !== 0;
    if (typeof val === "string") {
      const norm = val.trim().toLowerCase();
      if (norm === "" || norm === "false" || norm === "0" || norm === "no" || norm === "off") {
        return false;
      }
      return true;
    }
    return Boolean(val);
  }

  function setNativeValue(el, value) {
    const isTA =
      (typeof HTMLTextAreaElement !== "undefined" && el instanceof HTMLTextAreaElement) ||
      el.tagName?.toLowerCase() === "textarea";
    const isSel =
      (typeof HTMLSelectElement !== "undefined" && el instanceof HTMLSelectElement) ||
      el.tagName?.toLowerCase() === "select";
    const proto = isTA
      ? typeof HTMLTextAreaElement !== "undefined" && HTMLTextAreaElement.prototype
      : isSel
        ? typeof HTMLSelectElement !== "undefined" && HTMLSelectElement.prototype
        : typeof HTMLInputElement !== "undefined" && HTMLInputElement.prototype;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
    if (desc && typeof desc.set === "function") {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  async function formInput(target, value) {
    const resolved = await resolveTarget(target, { action: "form_input", waitStable: false });
    if (!resolved.ok) return resolved;

    const el = getRefElement(resolved.ref);
    if (!el) return { ok: false, error: `Ref '${resolved.ref}' became stale` };
    if (resolved.disabled) {
      return { ok: false, error: `Element '${target}' is disabled` };
    }

    const tag = el.tagName.toLowerCase();
    const inputType = (el.getAttribute?.("type") || el.type || "").toLowerCase();
    if (tag === "input" && inputType === "file") {
      return {
        ok: false,
        error: `Cannot set value on <input type="file"> via form_input; use cdpbridge_file_upload instead.`,
      };
    }
    if (el.readOnly || el.getAttribute?.("aria-readonly") === "true") {
      return { ok: false, error: `Element '${target}' is read-only` };
    }

    const sensitive = isSensitive(el);

    if (tag === "select") {
      const want = String(value);
      const opts = Array.from(el.options || []);
      const idx = opts.findIndex((o) => o.value === want || (o.text || o.textContent || "").trim() === want);
      if (idx === -1) {
        const available = sensitive
          ? "[redacted]"
          : opts
              .slice(0, 30)
              .map((o) => `${(o.text || o.textContent || "").trim()} (value=${o.value})`)
              .join(", ");
        return { ok: false, error: `Option "${want}" not found. Available: ${available}` };
      }
      el.focus?.();
      el.selectedIndex = idx;
      el.dispatchEvent?.(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent?.(new Event("change", { bubbles: true }));
      return {
        ok: true,
        ref: resolved.ref,
        tag,
        value: sensitive ? "[redacted]" : opts[idx].value,
      };
    }

    const isInput =
      (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement) || tag === "input";
    if (isInput && (inputType === "checkbox" || inputType === "radio")) {
      const want = parseBool(value);
      el.focus?.();
      if (inputType === "radio") {
        if (want && !el.checked) el.click();
      } else if (Boolean(el.checked) !== want) {
        el.click();
      }
      return { ok: true, ref: resolved.ref, tag, checked: Boolean(el.checked) };
    }

    const isTextArea =
      (typeof HTMLTextAreaElement !== "undefined" && el instanceof HTMLTextAreaElement) ||
      tag === "textarea";
    if (isInput || isTextArea) {
      const strVal = String(value);
      el.focus?.();
      setNativeValue(el, strVal);
      const InputEvt = typeof InputEvent === "function" ? InputEvent : Event;
      el.dispatchEvent?.(
        new InputEvt("input", {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: "insertText",
          data: strVal,
        })
      );
      el.dispatchEvent?.(new Event("change", { bubbles: true }));
      return {
        ok: true,
        ref: resolved.ref,
        tag,
        value: sensitive ? "[redacted]" : el.value,
      };
    }

    const ceAttr = el.getAttribute?.("contenteditable");
    const isCE =
      typeof el.isContentEditable === "boolean"
        ? el.isContentEditable
        : ceAttr != null && ["", "true", "plaintext-only"].includes(ceAttr.toLowerCase());
    if (isCE) {
      const hitCheck = await resolveTarget(resolved.ref, {
        action: "form_input",
        waitStable: false,
        scroll: false,
        checkHitTarget: true,
      });
      if (!hitCheck.ok) return hitCheck;
      el.focus?.();
      return {
        ok: true,
        needsCdpInsert: true,
        ref: hitCheck.ref,
        x: hitCheck.x,
        y: hitCheck.y,
      };
    }

    return { ok: false, error: `Element <${tag}> does not support form_input` };
  }

  function readElementText(el) {
    if (!el) return "";
    return typeof el.innerText === "string" ? el.innerText : el.textContent || "";
  }

  function extractText(opts = {}) {
    const maxChars = opts.maxChars ?? 50000;
    let el = document.body || null;
    if (opts.selector) {
      let lookup;
      try {
        lookup = matchSelectorPreferVisible(opts.selector, { firstOnly: true });
      } catch (err) {
        return { ok: false, error: `Invalid selector '${opts.selector}': ${err.message}` };
      }
      if (!lookup.matchedAny) {
        return { ok: false, error: `No element matched selector '${opts.selector}'` };
      }
      if (!lookup.firstVisible) {
        return {
          ok: true,
          title: document.title,
          url: location.href,
          text: "",
        };
      }
      el = lookup.firstVisible;
    }
    let text = readElementText(el).replace(/\n{3,}/g, "\n\n").trim();
    if (maxChars && text.length > maxChars) {
      text = text.slice(0, maxChars) + `\n[truncated at ${maxChars} chars]`;
    }
    return {
      ok: true,
      title: document.title,
      url: location.href,
      text,
    };
  }

  function queryWait(opts = {}) {
    if (opts.text || opts.textGone) {
      const bodyText = readElementText(document.body || null);
      if (opts.text && !bodyText.includes(opts.text)) {
        return { matched: false, reason: `Waiting for text "${opts.text}"` };
      }
      if (opts.textGone && bodyText.includes(opts.textGone)) {
        return { matched: false, reason: `Waiting for text "${opts.textGone}" to disappear` };
      }
    }
    if (opts.selector) {
      let lookup;
      try {
        lookup = matchSelectorPreferVisible(String(opts.selector), { firstOnly: true });
      } catch (err) {
        return { matched: false, fatalError: err?.message || String(err) };
      }
      if (!lookup.firstVisible) {
        return { matched: false, reason: `Waiting for visible selector "${opts.selector}"` };
      }
    }
    return { matched: true };
  }

  function isFileInputEl(el) {
    if (!el || el.tagName?.toLowerCase() !== "input") return false;
    return (el.getAttribute?.("type") || el.type || "").toLowerCase() === "file";
  }

  function unwrapFileInput(el) {
    if (!el) return { el: null, error: null };
    if (isFileInputEl(el)) return { el, error: null };
    const tag = el.tagName?.toLowerCase() || "";
    if (tag === "label") {
      if (isFileInputEl(el.control)) {
        return { el: el.control, error: null };
      }
      const htmlFor = el.getAttribute?.("for");
      if (htmlFor && typeof document !== "undefined") {
        const target = document.getElementById?.(htmlFor);
        if (isFileInputEl(target)) return { el: target, error: null };
      }
    }
    const nested = queryAllDeep('input[type="file"]', el);
    if (nested.length === 1) return { el: nested[0], error: null };
    if (nested.length > 1) {
      return {
        el: null,
        error: `Element <${tag}> contains ${nested.length} <input type="file"> descendants; pass a more specific selector or ref_N.`,
      };
    }
    return { el: null, error: null };
  }

  function prepareFileInput(target, fileCount = 1) {
    if (!target || typeof target !== "string") {
      return { ok: false, error: "Target selector or ref_N is required" };
    }
    let matches = [];
    try {
      matches = matchBySelectorString(target);
    } catch (err) {
      return { ok: false, error: `Invalid target selector '${target}': ${err.message}` };
    }
    if (matches.length === 0) {
      return { ok: false, error: `No element matched '${target}'.` };
    }

    let inputEl = null;
    let unwrapError = null;
    const directInputs = matches.filter((m) => isFileInputEl(m));
    if (directInputs.length > 0) {
      inputEl =
        directInputs.find((m) => !m.disabled && m.getAttribute?.("aria-disabled") !== "true") ||
        directInputs[0];
    } else {
      let firstDisabled = null;
      for (const m of matches) {
        const res = unwrapFileInput(m);
        if (res.el) {
          if (!res.el.disabled && res.el.getAttribute?.("aria-disabled") !== "true") {
            inputEl = res.el;
            break;
          }
          if (!firstDisabled) firstDisabled = res.el;
        }
        if (res.error && !unwrapError) unwrapError = res.error;
      }
      if (!inputEl) inputEl = firstDisabled;
    }

    if (!inputEl) {
      return {
        ok: false,
        error:
          unwrapError ||
          `Element '${target}' is not an <input type="file"> (nor a <label>/container wrapping a single file input).`,
      };
    }
    if (inputEl.disabled || inputEl.getAttribute?.("aria-disabled") === "true") {
      return { ok: false, error: `File input '${target}' is disabled` };
    }
    const acceptsMultiple = Boolean(inputEl.multiple || inputEl.hasAttribute?.("multiple"));
    if (fileCount > 1 && !acceptsMultiple) {
      return {
        ok: false,
        error: `Target <input type="file"> does not accept multiple files (got ${fileCount} files).`,
      };
    }

    const token =
      "cdpbridge_fu_" +
      Date.now().toString(36) +
      "_" +
      Math.random().toString(36).slice(2, 10);
    inputEl.setAttribute("data-cdpbridge-file-upload", token);
    const ref = assignRef(inputEl);
    return {
      ok: true,
      ref,
      token,
      multiple: acceptsMultiple,
      accept: inputEl.getAttribute?.("accept") || "",
    };
  }

  function clearFileInputMarker(token, ref = null) {
    if (!token) return;
    if (ref) {
      const el = getRefElement(ref);
      if (el && el.getAttribute?.("data-cdpbridge-file-upload") === token) {
        el.removeAttribute?.("data-cdpbridge-file-upload");
        return;
      }
    }
    const matches = queryAllDeep(`[data-cdpbridge-file-upload="${token}"]`);
    for (const el of matches) {
      el.removeAttribute?.("data-cdpbridge-file-upload");
    }
  }

  globalThis.__cdpbridgeDomEngine = {
    generateTree,
    collectFindNodes,
    resolveTarget,
    formInput,
    prepareFileInput,
    clearFileInputMarker,
    extractText,
    queryWait,
    getRefElement,
    getIframeOffset,
    parseBool,
    deepElementFromPoint,
    computeCompactDiff,
  };
})();
