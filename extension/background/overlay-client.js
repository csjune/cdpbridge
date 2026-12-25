/**
 * On-demand visual overlay injector and state/cursor controller.
 */

import { raceWithTimeout } from "./shared/async-utils.js";
import { SettingsStore } from "./shared/settings.js";

export const OVERLAY_FILES = ["content/overlay-styles.js", "content/visual-overlay.js"];
export const OVERLAY_RPC_TIMEOUT_MS = 1200;
const RPC_TIMEOUT = Symbol("RPC_TIMEOUT");

export class OverlayClient {
  #ownsSettings = false;
  #onTabRemoved = null;
  #onCommitted = null;
  #unsubSettings = null;
  #inFlightActivateCount = new Map();
  #desiredActiveByTab = new Map();

  constructor({ settings = null, chromeApi = globalThis.chrome, timers = globalThis } = {}) {
    this.chromeApi = chromeApi;
    this.timers = timers;
    if (settings) {
      this.settings = settings;
    } else {
      this.settings = new SettingsStore(chromeApi);
      this.#ownsSettings = true;
    }
    this.knownTabs = new Set();
    this.genByTab = new Map();
    this.disposed = false;

    this.#onTabRemoved = (tabId) => {
      this.knownTabs.delete(tabId);
      this.genByTab.delete(tabId);
      this.#inFlightActivateCount.delete(tabId);
      this.#desiredActiveByTab.delete(tabId);
    };
    this.#onCommitted = (details) => {
      if (details?.frameId === 0) {
        this.knownTabs.delete(details.tabId);
        this.#desiredActiveByTab.delete(details.tabId);
        this.#bumpGen(details.tabId);
      }
    };

    this.chromeApi?.tabs?.onRemoved?.addListener?.(this.#onTabRemoved);
    this.chromeApi?.webNavigation?.onCommitted?.addListener?.(this.#onCommitted);
    this.#unsubSettings = this.settings.subscribe(({ changed }) => {
      if (changed?.visualOverlayEnabled === false) {
        void this.hideAll();
      }
    });
  }

  #bumpGen(tabId) {
    if (tabId == null) return 0;
    const next = (this.genByTab.get(tabId) || 0) + 1;
    this.genByTab.set(tabId, next);
    return next;
  }

  async #sendMessageBounded(tabId, msg, timeoutMs = OVERLAY_RPC_TIMEOUT_MS) {
    const sendFn = this.chromeApi?.tabs?.sendMessage;
    if (typeof sendFn !== "function") return null;
    const p = Promise.resolve(sendFn.call(this.chromeApi.tabs, tabId, msg, { frameId: 0 })).catch(
      () => null
    );
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = this.timers.setTimeout(() => resolve(RPC_TIMEOUT), timeoutMs);
    });
    return await Promise.race([p, timeoutPromise]).finally(() => {
      if (timer != null) {
        this.timers.clearTimeout(timer);
        timer = null;
      }
    });
  }

  async #executeScriptBounded(injection, timeoutMs = OVERLAY_RPC_TIMEOUT_MS) {
    const executeScript = this.chromeApi?.scripting?.executeScript;
    if (typeof executeScript !== "function") return false;
    const p = Promise.resolve(executeScript.call(this.chromeApi.scripting, injection)).then(
      () => true,
      () => false
    );
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = this.timers.setTimeout(() => resolve(false), timeoutMs);
    });
    return await Promise.race([p, timeoutPromise]).finally(() => {
      if (timer != null) {
        this.timers.clearTimeout(timer);
        timer = null;
      }
    });
  }

  forgetTab(tabId) {
    if (tabId != null) {
      this.knownTabs.delete(tabId);
    }
  }

  async ensureInjected(tabId) {
    if (tabId == null || this.disposed) return false;
    await this.settings.ensureReady();
    if (this.disposed || !this.settings.get("visualOverlayEnabled")) {
      return false;
    }

    const ping = await this.#sendMessageBounded(tabId, { type: "CDPBRIDGE_OVERLAY_PING" });
    if (ping === RPC_TIMEOUT) {
      return false;
    }
    if (ping?.ok) {
      this.knownTabs.add(tabId);
      return true;
    }

    const injected = await this.#executeScriptBounded({
      target: { tabId, frameIds: [0] },
      files: OVERLAY_FILES,
      injectImmediately: true,
    });
    if (injected) {
      this.knownTabs.add(tabId);
    }
    return injected;
  }

  async #sendWithLazyInject(
    tabId,
    payload,
    { timeoutMs = OVERLAY_RPC_TIMEOUT_MS, acceptTimeoutAsOk = false } = {}
  ) {
    if (tabId == null || this.disposed) return false;
    const gen = this.genByTab.get(tabId) || 0;
    this.#desiredActiveByTab.set(tabId, true);
    this.#inFlightActivateCount.set(tabId, (this.#inFlightActivateCount.get(tabId) || 0) + 1);

    const isStaleOrDisabled = () =>
      this.disposed ||
      !this.settings.get("visualOverlayEnabled") ||
      this.#desiredActiveByTab.get(tabId) === false ||
      (this.genByTab.get(tabId) || 0) !== gen;

    const compensateIfNeeded = async () => {
      if (
        !this.disposed &&
        (this.#desiredActiveByTab.get(tabId) === false || !this.settings.get("visualOverlayEnabled"))
      ) {
        this.knownTabs.delete(tabId);
        await this.#sendMessageBounded(tabId, { type: "CDPBRIDGE_OVERLAY_STATE", active: false });
      }
    };

    try {
      await this.settings.ensureReady();
      if (isStaleOrDisabled()) return false;

      const first = await this.#sendMessageBounded(tabId, payload, timeoutMs);
      if (first?.ok) {
        if (!isStaleOrDisabled()) {
          this.knownTabs.add(tabId);
          return true;
        }
        await compensateIfNeeded();
        return false;
      }
      if (first === RPC_TIMEOUT) {
        if (acceptTimeoutAsOk && !isStaleOrDisabled()) {
          return this.knownTabs.has(tabId);
        }
        return false;
      }

      if (isStaleOrDisabled()) return false;
      const injected = await this.#executeScriptBounded({
        target: { tabId, frameIds: [0] },
        files: OVERLAY_FILES,
        injectImmediately: true,
      });
      if (!injected || isStaleOrDisabled()) return false;

      const second = await this.#sendMessageBounded(tabId, payload, timeoutMs);
      if (second?.ok || (acceptTimeoutAsOk && second === RPC_TIMEOUT)) {
        if (!isStaleOrDisabled()) {
          this.knownTabs.add(tabId);
          return true;
        }
        if (second?.ok) {
          await compensateIfNeeded();
        }
        return false;
      }
      return false;
    } finally {
      const next = (this.#inFlightActivateCount.get(tabId) || 1) - 1;
      if (next <= 0) {
        this.#inFlightActivateCount.delete(tabId);
      } else {
        this.#inFlightActivateCount.set(tabId, next);
      }
    }
  }

  async setState(tabId, state = {}) {
    if (tabId == null || this.disposed) return false;
    if (state.active !== false) {
      return await this.#sendWithLazyInject(tabId, {
        type: "CDPBRIDGE_OVERLAY_STATE",
        ...state,
      });
    }

    this.#desiredActiveByTab.set(tabId, false);
    this.#bumpGen(tabId);
    const hasInFlight = (this.#inFlightActivateCount.get(tabId) || 0) > 0;
    if (!this.knownTabs.has(tabId) && !hasInFlight && !state.isManualStop && !state.force) {
      return false;
    }
    this.knownTabs.delete(tabId);
    const { force: _force, ...payload } = state;
    await this.#sendMessageBounded(tabId, {
      type: "CDPBRIDGE_OVERLAY_STATE",
      ...payload,
    });
    return true;
  }

  async moveCursor(tabId, opts = {}) {
    return await this.#sendWithLazyInject(
      tabId,
      {
        type: "CDPBRIDGE_OVERLAY_CURSOR",
        ...opts,
      },
      { timeoutMs: 260, acceptTimeoutAsOk: true }
    );
  }

  async dodgePill(tabId, at) {
    if (tabId == null || this.disposed) return false;
    await this.settings.ensureReady();
    if (!this.settings.get("visualOverlayEnabled") || !this.knownTabs.has(tabId)) {
      return false;
    }
    await this.#sendMessageBounded(
      tabId,
      {
        type: "CDPBRIDGE_OVERLAY_HIDE",
        pillsOnly: true,
        at,
      },
      500
    );
    return true;
  }

  async hideForScreenshot(tabId) {
    if (tabId == null || this.disposed) return false;
    await this.settings.ensureReady();
    if (!this.settings.get("visualOverlayEnabled")) {
      return false;
    }
    const sendPromise = Promise.resolve(
      this.chromeApi?.tabs?.sendMessage?.(tabId, { type: "CDPBRIDGE_OVERLAY_HIDE" }, { frameId: 0 })
    ).catch(() => {});
    await raceWithTimeout(sendPromise, 120, this.timers);
    return true;
  }

  async showAfterScreenshot(tabId) {
    if (tabId == null || this.disposed) return;
    await this.#sendMessageBounded(tabId, { type: "CDPBRIDGE_OVERLAY_SHOW" }, 500);
  }

  async hideAll(extraTabIds = [], { exceptTabIds = [] } = {}) {
    const targets = new Set([
      ...this.knownTabs,
      ...this.#inFlightActivateCount.keys(),
      ...(extraTabIds || []),
    ]);
    for (const tabId of exceptTabIds) targets.delete(tabId);
    await Promise.allSettled(
      [...targets].map((tabId) => {
        if (tabId == null) return;
        this.#desiredActiveByTab.set(tabId, false);
        this.#bumpGen(tabId);
        this.knownTabs.delete(tabId);
        return this.#sendMessageBounded(
          tabId,
          {
            type: "CDPBRIDGE_OVERLAY_STATE",
            active: false,
          },
          800
        );
      })
    );
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.#onTabRemoved) {
      this.chromeApi?.tabs?.onRemoved?.removeListener?.(this.#onTabRemoved);
      this.#onTabRemoved = null;
    }
    if (this.#onCommitted) {
      this.chromeApi?.webNavigation?.onCommitted?.removeListener?.(this.#onCommitted);
      this.#onCommitted = null;
    }
    this.#unsubSettings?.();
    this.#unsubSettings = null;
    if (this.#ownsSettings) {
      this.settings.dispose();
    }
    this.knownTabs.clear();
    this.genByTab.clear();
    this.#inFlightActivateCount.clear();
    this.#desiredActiveByTab.clear();
  }
}
