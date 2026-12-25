/**
 * Controlled-tab content script that isolates third-party chrome-extension:// frames
 * so Chrome does not detach an active debugger session on controlled tabs.
 */
(() => {
  if (globalThis.__cdpbridgeForeignFrameGuardV2) {
    return {
      active: globalThis.__cdpbridgeForeignFrameGuardV2.isActive(),
      version: 2,
      alreadyInstalled: true,
    };
  }

  const prevControl = globalThis.__cdpbridgeForeignFrameGuardControl;
  if (prevControl) {
    if (typeof prevControl.setEnabled === "function") {
      try {
        prevControl.setEnabled(false);
      } catch {
        // Ignore legacy shutdown failure
      }
      try {
        prevControl.rearm = () => {};
      } catch {
        // Ignore read-only legacy handle
      }
    } else {
      globalThis.__cdpbridgeForeignFrameGuardLegacyReloadRequired = true;
      return {
        active: false,
        version: 1,
        reloadRequired: true,
      };
    }
  }

  if (typeof globalThis.__cdpbridgeNeutralizedForeignFrames !== "number") {
    globalThis.__cdpbridgeNeutralizedForeignFrames = 0;
  }

  const PREF_KEY = "foreignFrameGuardEnabled";
  const OWN_OVERLAY_ID = "cdpbridge-overlay-host";
  const shadowAccessor =
    typeof chrome !== "undefined" ? chrome?.dom?.openOrClosedShadowRoot : undefined;

  class ExtensionFrameBlocker {
    #prefsLoaded = false;
    #globalOn = true;
    #globalUpdatedBeforeInit = false;
    #tabOn = false;
    #activeToken = null;
    #activeGen = 0;
    #mutationObserver = null;
    #watchedRoots = new WeakSet();
    #deferredNodes = new Set();
    #flushScheduled = false;
    #resolvePrefs;
    #prefsReady;

    constructor() {
      this.#prefsReady = new Promise((resolve) => {
        this.#resolvePrefs = resolve;
      });
    }

    isActive() {
      return this.#prefsLoaded && this.#globalOn && this.#tabOn;
    }

    #isOverlayNode(node) {
      return Boolean(node && node.id === OWN_OVERLAY_ID);
    }

    #isElement(node) {
      return typeof Element !== "undefined"
        ? node instanceof Element && node.nodeType === 1
        : Boolean(node && node.nodeType === 1);
    }

    #isShadowRoot(node) {
      return (
        (typeof ShadowRoot !== "undefined" && node instanceof ShadowRoot) ||
        Boolean(node && node.nodeType === 11 && "host" in node)
      );
    }

    #getShadow(el) {
      const shared = globalThis.__cdpbridgeDomShared?.readShadow;
      if (typeof shared === "function") return shared(el);
      if (!this.#isElement(el)) return null;
      if (typeof shadowAccessor === "function") {
        try {
          return shadowAccessor.call(chrome.dom, el) || el.shadowRoot || null;
        } catch {
          // Fall back to open shadowRoot
        }
      }
      return el.shadowRoot || null;
    }

    #extractForeignExtId(rawUrl) {
      if (typeof rawUrl !== "string") return null;
      const trimmed = rawUrl.trim();
      if (!trimmed.toLowerCase().startsWith("chrome-extension://")) return null;
      const selfExtId = typeof chrome !== "undefined" ? chrome?.runtime?.id : null;
      try {
        const extHost = new URL(trimmed).host;
        return extHost && extHost !== selfExtId ? extHost : null;
      } catch {
        return null;
      }
    }

    #sandboxForeignFrame(el) {
      if (!this.#isElement(el)) return;
      const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
      if (tag !== "IFRAME" && tag !== "FRAME") return;

      const declaredSrc = el.getAttribute?.("src") || "";
      const resolvedSrc = "src" in el ? String(el.src || "") : "";
      const extId = this.#extractForeignExtId(declaredSrc) || this.#extractForeignExtId(resolvedSrc);
      if (!extId) return;

      const isIframeTag =
        typeof HTMLIFrameElement !== "undefined"
          ? el instanceof HTMLIFrameElement || tag === "IFRAME"
          : tag === "IFRAME";
      if (isIframeTag) {
        if (el.getAttribute("srcdoc") === "") return;
        el.setAttribute("data-cdpbridge-neutralized-ext", extId);
        el.setAttribute("srcdoc", "");
        globalThis.__cdpbridgeNeutralizedForeignFrames += 1;
        return;
      }
      if (declaredSrc.trim().toLowerCase() !== "about:blank") {
        el.setAttribute("data-cdpbridge-neutralized-ext", extId);
        el.setAttribute("src", "about:blank");
        globalThis.__cdpbridgeNeutralizedForeignFrames += 1;
      }
    }

    #watchRoot(root) {
      if (!this.#mutationObserver || !root || this.#watchedRoots.has(root)) return;
      this.#watchedRoots.add(root);
      try {
        this.#mutationObserver.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["src", "srcdoc"],
        });
      } catch {
        // Ignore unobservable roots
      }
    }

    #inspectSubtree(root) {
      if (!this.isActive() || !root || this.#isOverlayNode(root)) return;

      const stack = [root];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current || this.#isOverlayNode(current)) continue;

        if (this.#isShadowRoot(current)) {
          this.#watchRoot(current);
        }
        if (this.#isElement(current)) {
          this.#sandboxForeignFrame(current);
          const innerShadow = this.#getShadow(current);
          if (innerShadow) {
            stack.push(innerShadow);
          }
        }

        const kids = current.children;
        if (kids && kids.length > 0) {
          for (let i = kids.length - 1; i >= 0; i -= 1) {
            stack.push(kids[i]);
          }
        }
      }
    }

    #ancestorAlreadyQueued(node, batch) {
      let parent = node.parentNode || node.host || null;
      while (parent) {
        if (batch.has(parent)) return true;
        parent = parent.parentNode || parent.host || null;
      }
      return false;
    }

    #queueRescan(node) {
      if (!node || this.#isOverlayNode(node)) return;
      this.#deferredNodes.add(node);
      if (this.#flushScheduled) return;
      this.#flushScheduled = true;
      queueMicrotask(() => {
        this.#flushScheduled = false;
        const batch = this.#deferredNodes;
        this.#deferredNodes = new Set();
        if (!this.isActive()) return;
        for (const item of batch) {
          if (!item.isConnected || this.#isOverlayNode(item) || this.#ancestorAlreadyQueued(item, batch)) {
            continue;
          }
          this.#inspectSubtree(item);
        }
      });
    }

    #attachObserver() {
      if (this.#mutationObserver || !this.isActive() || typeof MutationObserver !== "function") {
        return;
      }
      this.#mutationObserver = new MutationObserver((records) => {
        if (!this.isActive()) return;
        const inserted = new Set();
        for (const rec of records) {
          if (rec.type === "attributes") {
            if (!this.#isOverlayNode(rec.target)) {
              this.#sandboxForeignFrame(rec.target);
            }
          } else if (rec.type === "childList") {
            for (const added of rec.addedNodes) {
              if (this.#isElement(added) && !this.#isOverlayNode(added)) {
                inserted.add(added);
              }
            }
          }
        }
        for (const el of inserted) {
          if (!el.isConnected || this.#ancestorAlreadyQueued(el, inserted)) continue;
          this.#inspectSubtree(el);
          this.#queueRescan(el);
        }
      });
      this.#watchRoot(document);
      if (document.documentElement) {
        this.#watchRoot(document.documentElement);
      }
      this.#inspectSubtree(document);
    }

    #detachObserver() {
      if (this.#mutationObserver) {
        this.#mutationObserver.disconnect();
        this.#mutationObserver = null;
      }
      this.#watchedRoots = new WeakSet();
      this.#deferredNodes.clear();
      this.#flushScheduled = false;
    }

    #reconcile() {
      if (this.isActive()) {
        this.#attachObserver();
      } else {
        this.#detachObserver();
      }
    }

    isStaleEnable(gen, token) {
      return Boolean(
        token &&
          this.#activeToken &&
          token === this.#activeToken &&
          gen != null &&
          gen < this.#activeGen
      );
    }

    setEnabled(enabled, gen = null, controllerToken = null) {
      if (this.isStaleEnable(gen, controllerToken)) {
        return;
      }
      if (controllerToken) {
        if (controllerToken !== this.#activeToken) {
          this.#activeToken = controllerToken;
          this.#activeGen = gen ?? 0;
        } else if (gen != null) {
          this.#activeGen = Math.max(this.#activeGen, gen);
        }
      } else if (gen != null) {
        this.#activeGen = Math.max(this.#activeGen, gen);
      }
      this.#tabOn = Boolean(enabled);
      this.#reconcile();
    }

    setGlobalEnabled(enabled) {
      if (!this.#prefsLoaded) {
        this.#globalUpdatedBeforeInit = true;
      }
      this.#globalOn = Boolean(enabled);
      this.#reconcile();
    }

    finishPrefsInit(items) {
      if (this.#prefsLoaded) return;
      if (!this.#globalUpdatedBeforeInit && items && typeof items === "object") {
        this.#globalOn = items[PREF_KEY] !== false;
      }
      this.#prefsLoaded = true;
      this.#reconcile();
      this.#resolvePrefs();
    }

    whenPrefsReady(fn) {
      if (this.#prefsLoaded) {
        fn();
        return false;
      }
      this.#prefsReady.then(fn);
      return true;
    }
  }

  const blocker = new ExtensionFrameBlocker();
  const publicApi = {
    isActive: () => blocker.isActive(),
    setEnabled: (val, gen = null, token = null) => blocker.setEnabled(val, gen, token),
  };

  globalThis.__cdpbridgeForeignFrameGuardV2 = publicApi;
  globalThis.__cdpbridgeForeignFrameGuardControl = {
    rearm() {},
    setEnabled(val) {
      blocker.setEnabled(val);
    },
    isActive: () => blocker.isActive(),
  };

  if (typeof chrome !== "undefined") {
    chrome.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
      if (msg?.type === "CDPBRIDGE_FOREIGN_GUARD_CTRL") {
        const enable = msg.enabled !== false;
        const msgGen = typeof msg.gen === "number" ? msg.gen : null;
        const msgToken = typeof msg.controllerToken === "string" ? msg.controllerToken : null;

        return blocker.whenPrefsReady(() => {
          if (enable && blocker.isStaleEnable(msgGen, msgToken)) {
            sendResponse({ ok: true, active: blocker.isActive(), stale: true });
            return;
          }
          blocker.setEnabled(enable, msgGen, msgToken);
          sendResponse({ ok: true, active: blocker.isActive() });
        });
      }
      if (msg?.type === "CDPBRIDGE_FOREIGN_GUARD_SET") {
        if (msg.enabled === false) {
          blocker.setEnabled(false);
        }
        sendResponse({ ok: true, active: blocker.isActive() });
        return false;
      }
      return false;
    });

    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area !== "local" || !(PREF_KEY in changes)) return;
      blocker.setGlobalEnabled(changes[PREF_KEY].newValue !== false);
    });
  }

  if (typeof chrome !== "undefined" && typeof chrome.storage?.local?.get === "function") {
    try {
      const pending = chrome.storage.local.get({ [PREF_KEY]: true }, (items) => {
        blocker.finishPrefsInit(items);
      });
      if (pending && typeof pending.then === "function") {
        pending.then(
          (items) => blocker.finishPrefsInit(items),
          () => blocker.finishPrefsInit(null)
        );
      }
    } catch {
      blocker.finishPrefsInit(null);
    }
  } else {
    blocker.finishPrefsInit(null);
  }

  return {
    active: blocker.isActive(),
    version: 2,
  };
})();
