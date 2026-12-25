/**
 * Per-tab foreign-extension iframe guard lifecycle manager with generation-gated injection.
 */

import { raceWithTimeoutResult } from "./shared/async-utils.js";
import { SettingsStore } from "./shared/settings.js";
import { isProtectedUrl } from "./shared/url-utils.js";

export const GUARD_FILES = ["content/dom-shared.js", "content/extension-frame-blocker.js"];
export const GUARD_RPC_TIMEOUT_MS = 1200;
const SESSION_KEY_CONTROLLED = "cdpbridgeControlledTabsV1";

export class ForeignFrameGuard {
  #ownsSettings = false;
  #desiredByTab = new Map();
  #inFlightEnsureByTab = new Map();
  #navSeqByTab = new Map();
  #mutatedDuringLoad = new Set();
  #controllerToken;
  #onCommitted = null;
  #onTabRemoved = null;
  #unsubSettings = null;

  constructor({ settings = null, chromeApi = globalThis.chrome, timers = globalThis } = {}) {
    this.chromeApi = chromeApi;
    this.timers = timers;
    this.#controllerToken =
      globalThis.crypto?.randomUUID?.() ||
      `ffg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    if (settings) {
      this.settings = settings;
    } else {
      this.settings = new SettingsStore(chromeApi);
      this.#ownsSettings = true;
    }
    this.controlledTabs = new Set();
    this.guardedTabs = new Set();
    this.genByTab = new Map();
    this.disposed = false;
    this.controlledReady = this.#loadControlledSession();

    this.#onCommitted = (details) => {
      if (this.disposed || details?.tabId == null) return;
      this.#navSeqByTab.set(details.tabId, (this.#navSeqByTab.get(details.tabId) || 0) + 1);
      this.guardedTabs.delete(details.tabId);
      if (details.frameId === 0 && this.controlledTabs.has(details.tabId)) {
        this.#inFlightEnsureByTab.delete(details.tabId);
        void this.ensureForTab(details.tabId);
      }
    };
    this.#onTabRemoved = (tabId) => {
      this.#mutatedDuringLoad.add(tabId);
      const removed = this.controlledTabs.delete(tabId);
      this.guardedTabs.delete(tabId);
      this.genByTab.delete(tabId);
      this.#desiredByTab.delete(tabId);
      this.#inFlightEnsureByTab.delete(tabId);
      this.#navSeqByTab.delete(tabId);
      if (removed) {
        void this.#saveControlledSession();
      }
    };

    this.chromeApi?.webNavigation?.onCommitted?.addListener?.(this.#onCommitted);
    this.chromeApi?.tabs?.onRemoved?.addListener?.(this.#onTabRemoved);
    if (typeof this.settings?.subscribe === "function") {
      this.#unsubSettings = this.settings.subscribe(({ changed }) => {
        if ("foreignFrameGuardEnabled" in (changed || {}) && !changed.foreignFrameGuardEnabled) {
          this.guardedTabs.clear();
        }
      });
    }
  }

  async #loadControlledSession() {
    try {
      const getFn = this.chromeApi?.storage?.session?.get;
      if (typeof getFn !== "function") return;
      const data = await Promise.resolve(
        getFn.call(this.chromeApi.storage.session, { [SESSION_KEY_CONTROLLED]: [] })
      );
      const list = data?.[SESSION_KEY_CONTROLLED];
      if (!this.disposed && Array.isArray(list)) {
        for (const id of list) {
          const num = Number(id);
          if (Number.isFinite(num) && !this.#mutatedDuringLoad.has(num)) {
            this.controlledTabs.add(num);
          }
        }
      }
    } catch {
      // Ignore session storage load errors
    }
  }

  async #saveControlledSession() {
    try {
      const setFn = this.chromeApi?.storage?.session?.set;
      if (typeof setFn !== "function") return;
      await Promise.resolve(
        setFn.call(this.chromeApi.storage.session, {
          [SESSION_KEY_CONTROLLED]: [...this.controlledTabs],
        })
      );
    } catch {
      // Ignore session storage save errors
    }
  }

  async #sendMessageBounded(tabId, msg, timeoutMs = GUARD_RPC_TIMEOUT_MS) {
    const sendFn = this.chromeApi?.tabs?.sendMessage;
    if (typeof sendFn !== "function") return null;
    const p = Promise.resolve(sendFn.call(this.chromeApi.tabs, tabId, msg)).catch(() => null);
    const outcome = await raceWithTimeoutResult(p, timeoutMs, this.timers);
    return outcome.timedOut ? null : outcome.value;
  }

  async ensureForTab(tabId) {
    if (tabId == null || this.disposed) return false;
    if (
      this.guardedTabs.has(tabId) &&
      !this.#inFlightEnsureByTab.has(tabId) &&
      this.settings?.get?.("foreignFrameGuardEnabled") !== false
    ) {
      return true;
    }
    const existing = this.#inFlightEnsureByTab.get(tabId);
    if (existing) {
      return await existing;
    }
    const task = this.#ensureForTabImpl(tabId).finally(() => {
      if (this.#inFlightEnsureByTab.get(tabId) === task) {
        this.#inFlightEnsureByTab.delete(tabId);
      }
    });
    this.#inFlightEnsureByTab.set(tabId, task);
    return await task;
  }

  async #ensureForTabImpl(tabId) {
    if (tabId == null || this.disposed) return false;
    const gen = (this.genByTab.get(tabId) || 0) + 1;
    const startNavSeq = this.#navSeqByTab.get(tabId) || 0;
    this.genByTab.set(tabId, gen);
    this.#desiredByTab.set(tabId, true);

    await this.settings.ensureReady();
    if (this.disposed || this.genByTab.get(tabId) !== gen) return false;
    if (!this.settings.get("foreignFrameGuardEnabled")) {
      this.guardedTabs.delete(tabId);
      return false;
    }

    const tab = await Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null);
    if (!tab) return false;
    if (String(tab.url || "").toLowerCase() === "about:blank") {
      if (this.disposed || this.genByTab.get(tabId) !== gen) return false;
      this.#mutatedDuringLoad.add(tabId);
      const wasControlled = this.controlledTabs.has(tabId);
      this.controlledTabs.add(tabId);
      if (!wasControlled) {
        void this.#saveControlledSession();
      }
      return false;
    }
    if (isProtectedUrl(tab.url)) return false;
    if (this.disposed || this.genByTab.get(tabId) !== gen) return false;

    this.#mutatedDuringLoad.add(tabId);
    const wasControlled = this.controlledTabs.has(tabId);
    this.controlledTabs.add(tabId);
    if (!wasControlled) {
      void this.#saveControlledSession();
    }

    let injectResults = null;
    let injectTimedOut = false;
    const executeScript = this.chromeApi?.scripting?.executeScript;
    if (typeof executeScript === "function") {
      const execPromise = Promise.resolve(
        executeScript.call(this.chromeApi.scripting, {
          target: { tabId, allFrames: true },
          files: GUARD_FILES,
          injectImmediately: true,
        })
      ).catch(() => null);
      const execOutcome = await raceWithTimeoutResult(execPromise, GUARD_RPC_TIMEOUT_MS, this.timers);
      injectTimedOut = execOutcome.timedOut;
      injectResults = execOutcome.value;
    }

    const legacyReloadRequired =
      Array.isArray(injectResults) &&
      injectResults.some((entry) => entry?.result?.reloadRequired === true);

    if (
      this.disposed ||
      this.genByTab.get(tabId) !== gen ||
      !this.#desiredByTab.get(tabId) ||
      injectTimedOut ||
      legacyReloadRequired
    ) {
      if (this.disposed) return false;
      const isCurrentGen = this.genByTab.get(tabId) === gen;
      const explicitlyDisabled = this.#desiredByTab.get(tabId) === false;
      if (explicitlyDisabled || isCurrentGen) {
        this.guardedTabs.delete(tabId);
      }
      if (explicitlyDisabled || (isCurrentGen && legacyReloadRequired)) {
        this.#mutatedDuringLoad.add(tabId);
        if (this.controlledTabs.delete(tabId)) {
          void this.#saveControlledSession();
        }
        await this.#sendMessageBounded(tabId, {
          type: "CDPBRIDGE_FOREIGN_GUARD_CTRL",
          enabled: false,
          gen: this.genByTab.get(tabId) || gen,
          controllerToken: this.#controllerToken,
        });
      }
      return false;
    }

    const ctrlResp = await this.#sendMessageBounded(tabId, {
      type: "CDPBRIDGE_FOREIGN_GUARD_CTRL",
      enabled: true,
      gen,
      controllerToken: this.#controllerToken,
    });

    if (this.disposed || this.genByTab.get(tabId) !== gen || !this.#desiredByTab.get(tabId)) {
      if (this.disposed) return false;
      if (this.#desiredByTab.get(tabId) === false) {
        this.#mutatedDuringLoad.add(tabId);
        this.guardedTabs.delete(tabId);
        if (this.controlledTabs.delete(tabId)) {
          void this.#saveControlledSession();
        }
        await this.#sendMessageBounded(tabId, {
          type: "CDPBRIDGE_FOREIGN_GUARD_CTRL",
          enabled: false,
          gen: this.genByTab.get(tabId) || gen,
          controllerToken: this.#controllerToken,
        });
      }
      return false;
    }

    if (ctrlResp?.active === true && (this.#navSeqByTab.get(tabId) || 0) === startNavSeq) {
      this.guardedTabs.add(tabId);
    } else {
      this.guardedTabs.delete(tabId);
    }

    return true;
  }

  captureCloseCleanup(tabId) {
    const gen = this.genByTab.get(tabId);
    return async () => {
      // A skipped disable advances the generation too. Only skip compensation if
      // a different operation reclaimed the tab, or the tab has since disappeared.
      if (this.genByTab.get(tabId) !== gen && this.#desiredByTab.get(tabId) !== false) return;
      await this.disableForTab(tabId);
    };
  }

  async disableForTab(tabId, { skipNotify = false } = {}) {
    if (tabId == null) return;
    this.#mutatedDuringLoad.add(tabId);
    this.#inFlightEnsureByTab.delete(tabId);
    const gen = (this.genByTab.get(tabId) || 0) + 1;
    this.genByTab.set(tabId, gen);
    this.#desiredByTab.set(tabId, false);
    this.guardedTabs.delete(tabId);
    if (this.controlledTabs.delete(tabId)) {
      void this.#saveControlledSession();
    }

    if (skipNotify) return;

    await this.#sendMessageBounded(tabId, {
      type: "CDPBRIDGE_FOREIGN_GUARD_CTRL",
      enabled: false,
      gen,
      controllerToken: this.#controllerToken,
    });
  }

  isControlled(tabId) {
    return this.controlledTabs.has(tabId);
  }

  getControlledTabIds() {
    return [...this.controlledTabs];
  }

  async getControlledTabIdsAsync() {
    await this.controlledReady;
    return [...this.controlledTabs];
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.#onCommitted) {
      this.chromeApi?.webNavigation?.onCommitted?.removeListener?.(this.#onCommitted);
      this.#onCommitted = null;
    }
    if (this.#onTabRemoved) {
      this.chromeApi?.tabs?.onRemoved?.removeListener?.(this.#onTabRemoved);
      this.#onTabRemoved = null;
    }
    this.#unsubSettings?.();
    this.#unsubSettings = null;
    if (this.#ownsSettings) {
      this.settings.dispose();
    }
    this.controlledTabs.clear();
    this.guardedTabs.clear();
    this.genByTab.clear();
    this.#desiredByTab.clear();
    this.#inFlightEnsureByTab.clear();
    this.#mutatedDuringLoad.clear();
  }
}
