/**
 * Core Chrome DevTools Protocol lifecycle manager: serialized per-tab attach/detach locks,
 * epoch-guarded retries, focus emulation with mute persistence, and controller delegation.
 */

import {
  awaitWithSignalAndTimeout,
  checkTabFrozenOrDiscarded,
  FROZEN_TAB_CHECK_MS,
  raceWithTimeout,
  raceWithTimeoutResult,
  throwIfAborted,
  toAbortError,
} from "./shared/async-utils.js";
import { isProtectedUrl, originOf } from "./shared/url-utils.js";
import { checkUrlBlocked, createBlockedDomainError } from "./shared/domain-guard.js";
import { SettingsStore } from "./shared/settings.js";
import { OverlayClient } from "./overlay-client.js";
import { ForeignFrameGuard } from "./foreign-frame-guard.js";
import { DiagnosticsStore } from "./cdp/diagnostics-store.js";
import { InputController } from "./cdp/input-controller.js";
import { ScreenshotController } from "./cdp/screenshot-controller.js";

export const IDLE_DETACH_MS = 180_000;
export const DETACH_STEP_TIMEOUT_MS = 3000;
const SESSION_KEY_MUTED = "cdpbridgeMutedTabsV1";
const SESSION_KEY_NON_DISCARDABLE = "cdpbridgeNonDiscardableTabsV1";

export const NETWORK_PRESETS = Object.freeze({
  none: Object.freeze({
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  }),
  offline: Object.freeze({
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  }),
  "slow-3g": Object.freeze({
    offline: false,
    latency: 400,
    downloadThroughput: Math.floor((500 * 1024) / 8),
    uploadThroughput: Math.floor((500 * 1024) / 8),
  }),
  "fast-3g": Object.freeze({
    offline: false,
    latency: 150,
    downloadThroughput: Math.floor((1.6 * 1024 * 1024) / 8),
    uploadThroughput: Math.floor((750 * 1024) / 8),
  }),
  "4g": Object.freeze({
    offline: false,
    latency: 20,
    downloadThroughput: Math.floor((4 * 1024 * 1024) / 8),
    uploadThroughput: Math.floor((3 * 1024 * 1024) / 8),
  }),
});

export class CdpManager {
  #ownsSettings = false;
  #ownsOverlay = false;
  #ownsGuard = false;
  #onDebuggerEventListener = null;
  #onDebuggerDetachListener = null;
  #onTabRemovedListener = null;
  #onTabUpdatedListener = null;

  constructor({
    settings = null,
    foreignFrameGuard = null,
    overlayClient = null,
    chromeApi = globalThis.chrome,
    timers = globalThis,
  } = {}) {
    this.chromeApi = chromeApi;
    this.timers = timers;

    if (settings) {
      this.settings = settings;
    } else {
      this.settings = new SettingsStore(chromeApi);
      this.#ownsSettings = true;
    }

    if (overlayClient) {
      this.overlayClient = overlayClient;
    } else {
      this.overlayClient = new OverlayClient({ settings: this.settings, chromeApi, timers });
      this.#ownsOverlay = true;
    }

    if (foreignFrameGuard) {
      this.foreignFrameGuard = foreignFrameGuard;
    } else {
      this.foreignFrameGuard = new ForeignFrameGuard({ settings: this.settings, chromeApi, timers });
      this.#ownsGuard = true;
    }

    this.attachedTabs = new Set();
    this.initializedTabs = new Set();
    this.focusEmulatedTabs = new Set();
    this.focusEmulationInFlight = new Map();
    this.nonRetryableDetachTabs = new Set();
    this.activeHoldCounts = new Map();
    this.idleDetachTimers = new Map();
    this.lastActivityAt = new Map();
    this.activitySeqByTab = new Map();
    this.mainFrameIds = new Map();
    this.mutedByUsTabs = new Set();
    this.mutedEpochByTab = new Map();
    this.nonDiscardableByUsTabs = new Set();
    this.nonDiscardableEpochByTab = new Map();
    this.nonDiscardableCheckedTabs = new Set();
    this.nonDiscardableInFlight = new Map();
    this.emulationStateByTab = new Map();
    this.inputAbortersByTab = new Map();
    this.tabLocks = new Map();
    this.pendingDetachSettleByTab = new Map();
    this.epochByTab = new Map();
    this.eventListeners = new Set();
    this.detachListeners = new Set();
    this.disposed = false;

    this.diagnostics = new DiagnosticsStore();
    this.input = new InputController({
      cdp: this,
      overlayClient: this.overlayClient,
      settings: this.settings,
      timers,
    });
    this.screenshot = new ScreenshotController({
      cdp: this,
      overlayClient: this.overlayClient,
      settings: this.settings,
      chromeApi,
      timers,
    });

    this.mutedReady = this.#loadMutedSession();
    this.nonDiscardableReady = this.#loadNonDiscardableSession();

    this.#onDebuggerEventListener = (source, method, params) => {
      this.#onDebuggerEvent(source, method, params);
    };
    this.#onDebuggerDetachListener = (source, reason) => {
      const tabId = source?.tabId;
      if (tabId == null) return;
      if (reason === "canceled_by_user" || reason === "target_closed") {
        this.nonRetryableDetachTabs.add(tabId);
        this.epochByTab.set(tabId, (this.epochByTab.get(tabId) || 0) + 1);
      }
      this.#cleanupTabState(tabId, reason);
      if (reason === "canceled_by_user") {
        void this.foreignFrameGuard.disableForTab(tabId).catch(() => {});
        void this.overlayClient.setState(tabId, { active: false, force: true }).catch(() => {});
      }
      this.#emitDetach(tabId, reason);
    };
    this.#onTabRemovedListener = (tabId) => {
      this.#cleanupTabState(tabId, "tab_removed");
      this.nonRetryableDetachTabs.delete(tabId);
      this.mutedEpochByTab.delete(tabId);
      this.nonDiscardableEpochByTab.delete(tabId);
      this.inputAbortersByTab.delete(tabId);
      this.epochByTab.delete(tabId);
      this.activeHoldCounts.delete(tabId);
      this.idleDetachTimers.delete(tabId);
      this.activitySeqByTab.delete(tabId);
      this.diagnostics.clearTab(tabId, { preserveLogs: false });
      this.screenshot.clearTab(tabId);
    };
    this.#onTabUpdatedListener = (tabId, changeInfo) => {
      if (this.disposed || !changeInfo?.url) return;
      if (!this.attachedTabs.has(tabId) && !this.foreignFrameGuard.isControlled(tabId)) return;
      const match = checkUrlBlocked(changeInfo.url, this.settings);
      if (match.blocked) {
        this.nonRetryableDetachTabs.add(tabId);
        void this.detach(tabId, { nonRetryable: true, reason: "blocked_domain" }).catch(() => {});
      }
    };

    this.chromeApi?.debugger?.onEvent?.addListener?.(this.#onDebuggerEventListener);
    this.chromeApi?.debugger?.onDetach?.addListener?.(this.#onDebuggerDetachListener);
    this.chromeApi?.tabs?.onRemoved?.addListener?.(this.#onTabRemovedListener);
    this.chromeApi?.tabs?.onUpdated?.addListener?.(this.#onTabUpdatedListener);
  }

  get controlledTabs() {
    return this.foreignFrameGuard.controlledTabs;
  }

  async #loadMutedSession() {
    try {
      const getFn = this.chromeApi?.storage?.session?.get;
      if (typeof getFn !== "function") return;
      const data = await Promise.resolve(getFn.call(this.chromeApi.storage.session, { [SESSION_KEY_MUTED]: [] }));
      const list = data?.[SESSION_KEY_MUTED];
      if (!this.disposed && Array.isArray(list)) {
        for (const id of list) {
          const num = Number(id);
          if (Number.isFinite(num)) this.mutedByUsTabs.add(num);
        }
      }
    } catch {
      // Ignore session storage load errors
    }
  }

  async #saveMutedSession() {
    try {
      const setFn = this.chromeApi?.storage?.session?.set;
      if (typeof setFn !== "function") return;
      await Promise.resolve(
        setFn.call(this.chromeApi.storage.session, {
          [SESSION_KEY_MUTED]: [...this.mutedByUsTabs],
        })
      );
    } catch {
      // Ignore session storage save errors
    }
  }

  async #loadNonDiscardableSession() {
    try {
      const getFn = this.chromeApi?.storage?.session?.get;
      if (typeof getFn !== "function") return;
      const data = await Promise.resolve(
        getFn.call(this.chromeApi.storage.session, { [SESSION_KEY_NON_DISCARDABLE]: [] })
      );
      const list = data?.[SESSION_KEY_NON_DISCARDABLE];
      if (!this.disposed && Array.isArray(list)) {
        for (const id of list) {
          const num = Number(id);
          if (Number.isFinite(num)) this.nonDiscardableByUsTabs.add(num);
        }
      }
    } catch {
      // Ignore session storage load errors
    }
  }

  async #saveNonDiscardableSession() {
    try {
      const setFn = this.chromeApi?.storage?.session?.set;
      if (typeof setFn !== "function") return;
      await Promise.resolve(
        setFn.call(this.chromeApi.storage.session, {
          [SESSION_KEY_NON_DISCARDABLE]: [...this.nonDiscardableByUsTabs],
        })
      );
    } catch {
      // Ignore session storage save errors
    }
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onDetachEvent(listener) {
    this.detachListeners.add(listener);
    return () => this.detachListeners.delete(listener);
  }

  #emitDetach(tabId, reason) {
    for (const listener of [...this.detachListeners]) {
      try {
        listener(tabId, reason);
      } catch {
        // Ignore listener error
      }
    }
  }

  async #runInTabLock(tabId, fn, { signal = null } = {}) {
    throwIfAborted(signal);
    const prev = this.tabLocks.get(tabId) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => {
        throwIfAborted(signal);
        return fn();
      });
    const tail = next
      .catch(() => {})
      .finally(() => {
        if (this.tabLocks.get(tabId) === tail) {
          this.tabLocks.delete(tabId);
        }
      });
    this.tabLocks.set(tabId, tail);
    return await awaitWithSignalAndTimeout(next, { signal });
  }

  #clearIdleTimer(tabId) {
    const t = this.idleDetachTimers.get(tabId);
    if (t != null) {
      this.timers.clearTimeout(t);
      this.idleDetachTimers.delete(tabId);
    }
  }

  async ensureForeignFrameGuard(tabId) {
    return await this.foreignFrameGuard.ensureForTab(tabId);
  }

  async disableForeignFrameGuard(tabId) {
    return await this.foreignFrameGuard.disableForTab(tabId);
  }

  beginTabHold(tabId) {
    if (tabId == null) return;
    this.activeHoldCounts.set(tabId, (this.activeHoldCounts.get(tabId) || 0) + 1);
    this.lastActivityAt.set(tabId, Date.now());
    this.activitySeqByTab.set(tabId, (this.activitySeqByTab.get(tabId) || 0) + 1);
    this.#clearIdleTimer(tabId);
  }

  endTabHold(tabId) {
    if (tabId == null) return;
    const prev = this.activeHoldCounts.get(tabId) || 0;
    const next = Math.max(0, prev - 1);
    if (next === 0) {
      this.activeHoldCounts.delete(tabId);
    } else {
      this.activeHoldCounts.set(tabId, next);
    }
    this.lastActivityAt.set(tabId, Date.now());
    this.activitySeqByTab.set(tabId, (this.activitySeqByTab.get(tabId) || 0) + 1);
    if (next === 0 && (this.attachedTabs.has(tabId) || this.foreignFrameGuard.isControlled(tabId))) {
      this.scheduleIdleDetach(tabId);
    }
  }

  touchTabActivity(tabId) {
    if (tabId == null) return;
    this.lastActivityAt.set(tabId, Date.now());
    this.activitySeqByTab.set(tabId, (this.activitySeqByTab.get(tabId) || 0) + 1);
    if (
      (this.activeHoldCounts.get(tabId) || 0) === 0 &&
      (this.attachedTabs.has(tabId) || this.foreignFrameGuard.isControlled(tabId))
    ) {
      this.scheduleIdleDetach(tabId);
    }
  }

  scheduleIdleDetach(tabId, delayMs = IDLE_DETACH_MS) {
    if (tabId == null || this.disposed) return;
    this.#clearIdleTimer(tabId);
    const expectedSeq = this.activitySeqByTab.get(tabId) || 0;
    const timer = this.timers.setTimeout(() => {
      this.idleDetachTimers.delete(tabId);
      if (this.disposed) return;
      if ((this.activeHoldCounts.get(tabId) || 0) > 0) return;
      if (!this.attachedTabs.has(tabId) && !this.foreignFrameGuard.isControlled(tabId)) return;
      void this.detach(tabId, {
        nonRetryable: false,
        reason: "idle_timeout",
        forceIfIdle: true,
        minIdleMs: delayMs,
        expectedActivitySeq: expectedSeq,
      });
    }, delayMs);
    this.idleDetachTimers.set(tabId, timer);
  }

  async checkIdleDetaches(now = Date.now()) {
    await this.foreignFrameGuard?.controlledReady;
    const attached = await this.getAllAttachedTabIds();
    const candidates = new Set([...attached, ...this.foreignFrameGuard.getControlledTabIds()]);
    for (const tabId of candidates) {
      if ((this.activeHoldCounts.get(tabId) || 0) > 0) continue;
      const last = this.lastActivityAt.get(tabId) || 0;
      if (now - last >= IDLE_DETACH_MS) {
        const expectedSeq = this.activitySeqByTab.get(tabId) || 0;
        await this.detach(tabId, {
          nonRetryable: false,
          reason: "idle_timeout",
          forceIfIdle: true,
          idleNow: now,
          minIdleMs: IDLE_DETACH_MS,
          expectedActivitySeq: expectedSeq,
        });
      }
    }
  }

  #abortInputWaiters(tabId, err) {
    const set = this.inputAbortersByTab.get(tabId);
    if (!set) return;
    for (const abortFn of [...set]) {
      abortFn(err);
    }
    set.clear();
    this.inputAbortersByTab.delete(tabId);
  }

  async #unmuteTab(tabId) {
    this.mutedEpochByTab.delete(tabId);
    if (!this.mutedByUsTabs.delete(tabId)) return false;
    await Promise.resolve(this.chromeApi?.tabs?.update?.(tabId, { muted: false })).catch(() => {});
    await this.#saveMutedSession();
    return true;
  }

  async #restoreDiscardable(tabId) {
    this.nonDiscardableEpochByTab.delete(tabId);
    this.nonDiscardableCheckedTabs.delete(tabId);
    if (!this.nonDiscardableByUsTabs.delete(tabId)) return false;
    await Promise.resolve(
      this.chromeApi?.tabs?.update?.(tabId, { autoDiscardable: true })
    ).catch(() => {});
    await this.#saveNonDiscardableSession();
    return true;
  }

  #cleanupTabState(tabId, reason = "") {
    this.#clearIdleTimer(tabId);
    this.lastActivityAt.delete(tabId);
    this.attachedTabs.delete(tabId);
    this.initializedTabs.delete(tabId);
    this.focusEmulatedTabs.delete(tabId);
    this.focusEmulationInFlight.delete(tabId);
    this.nonDiscardableCheckedTabs.delete(tabId);
    this.nonDiscardableInFlight.delete(tabId);
    this.emulationStateByTab.delete(tabId);
    this.mainFrameIds.delete(tabId);
    this.diagnostics.clearTab(tabId, { preserveLogs: true });

    const errMsg = reason ? `Debugger detached (${reason})` : "Debugger detached";
    this.#abortInputWaiters(tabId, new Error(errMsg));

    if (this.mutedByUsTabs.has(tabId)) {
      void this.#unmuteTab(tabId);
    } else {
      void this.mutedReady.then(() => this.#unmuteTab(tabId));
    }

    if (this.nonDiscardableByUsTabs.has(tabId)) {
      void this.#restoreDiscardable(tabId);
    } else {
      void this.nonDiscardableReady.then(() => this.#restoreDiscardable(tabId));
    }
  }

  #onDebuggerEvent(source, method, params) {
    const tabId = source?.tabId;
    if (tabId == null) return;

    this.diagnostics.onDebuggerEvent(tabId, method, params);

    if (method === "Page.javascriptDialogOpening") {
      this.#abortInputWaiters(
        tabId,
        new Error(`Blocked by JavaScript ${params?.type || "dialog"}: ${params?.message || ""}`)
      );
    } else if (method === "Page.frameNavigated") {
      if (!params?.frame?.parentId && params?.frame?.id) {
        this.mainFrameIds.set(tabId, params.frame.id);
        const frameUrl = params?.frame?.url;
        if (frameUrl) {
          const match = checkUrlBlocked(frameUrl, this.settings);
          if (match.blocked) {
            this.nonRetryableDetachTabs.add(tabId);
            this.#abortInputWaiters(tabId, createBlockedDomainError(match, "navigate"));
            void this.detach(tabId, { nonRetryable: true, reason: "blocked_domain" }).catch(() => {});
          }
        }
      }
    }

    for (const listener of [...this.eventListeners]) {
      try {
        listener(tabId, method, params);
      } catch {
        // Ignore listener failure
      }
    }
  }

  #clearLocalAttachState(tabId) {
    this.attachedTabs.delete(tabId);
    this.initializedTabs.delete(tabId);
    this.focusEmulatedTabs.delete(tabId);
    this.focusEmulationInFlight.delete(tabId);
    this.nonDiscardableCheckedTabs.delete(tabId);
    this.nonDiscardableInFlight.delete(tabId);
    this.emulationStateByTab.delete(tabId);
    this.mainFrameIds.delete(tabId);
  }

  #invokeDebuggerApi(fn, args, onDone) {
    try {
      let cbCalled = false;
      const ret = fn.call(this.chromeApi.debugger, ...args, (result) => {
        cbCalled = true;
        const lastErr = this.chromeApi.runtime?.lastError;
        onDone(lastErr ? lastErr.message : null, result);
      });
      if (ret && typeof ret.then === "function") {
        ret.then(
          (result) => {
            if (!cbCalled) onDone(null, result);
          },
          (err) => {
            if (!cbCalled) onDone(err?.message || String(err));
          }
        );
      }
    } catch (err) {
      onDone(err?.message || String(err));
    }
  }

  async isAttached(tabId) {
    const getTargets = this.chromeApi?.debugger?.getTargets;
    if (typeof getTargets !== "function") {
      return this.attachedTabs.has(tabId);
    }
    const startEpoch = this.epochByTab.get(tabId) || 0;
    const targets = await Promise.resolve(getTargets.call(this.chromeApi.debugger)).catch(() => null);
    if (!Array.isArray(targets)) {
      return this.attachedTabs.has(tabId);
    }
    if ((this.epochByTab.get(tabId) || 0) !== startEpoch) {
      return this.attachedTabs.has(tabId);
    }
    const ok = targets.some((t) => t?.tabId === tabId && t?.attached);
    if (ok && !this.pendingDetachSettleByTab.has(tabId)) {
      this.attachedTabs.add(tabId);
    } else if (!ok) {
      this.#clearLocalAttachState(tabId);
    }
    return ok && !this.pendingDetachSettleByTab.has(tabId);
  }

  async getAllAttachedTabIds() {
    const merged = new Set(this.attachedTabs);
    const getTargets = this.chromeApi?.debugger?.getTargets;
    if (typeof getTargets === "function") {
      const epochSnapshot = new Map(this.epochByTab);
      const startAttached = new Set(this.attachedTabs);
      const targets = await Promise.resolve(getTargets.call(this.chromeApi.debugger)).catch(() => null);
      if (Array.isArray(targets)) {
        const liveAttached = new Set();
        for (const t of targets) {
          if (t?.attached && t.tabId != null) {
            liveAttached.add(t.tabId);
            const sameEpoch = (this.epochByTab.get(t.tabId) || 0) === (epochSnapshot.get(t.tabId) || 0);
            if (sameEpoch && !this.pendingDetachSettleByTab.has(t.tabId)) {
              merged.add(t.tabId);
              this.attachedTabs.add(t.tabId);
            }
          }
        }
        for (const tabId of startAttached) {
          const sameEpoch = (this.epochByTab.get(tabId) || 0) === (epochSnapshot.get(tabId) || 0);
          if (!liveAttached.has(tabId) && sameEpoch) {
            this.#clearLocalAttachState(tabId);
            merged.delete(tabId);
          }
        }
      }
    }
    return [...merged];
  }

  async attach(tabId, { signal = null, wake = false } = {}) {
    throwIfAborted(signal);
    if (
      !this.tabLocks.has(tabId) &&
      !this.pendingDetachSettleByTab.has(tabId) &&
      this.attachedTabs.has(tabId) &&
      this.initializedTabs.has(tabId) &&
      (!wake || this.focusEmulatedTabs.has(tabId))
    ) {
      this.nonRetryableDetachTabs.delete(tabId);
      this.touchTabActivity(tabId);
      return;
    }
    return await this.#runInTabLock(
      tabId,
      () => this.#attachLocked(tabId, { signal, wake }),
      { signal }
    );
  }

  async #attachLocked(tabId, { signal = null, wake = false } = {}) {
    throwIfAborted(signal);
    const pendingSettle = this.pendingDetachSettleByTab.get(tabId);
    if (pendingSettle) {
      await awaitWithSignalAndTimeout(pendingSettle, { signal });
    }
    throwIfAborted(signal);

    this.nonRetryableDetachTabs.delete(tabId);
    const alreadyAttached = await this.isAttached(tabId);
    if (alreadyAttached && this.initializedTabs.has(tabId)) {
      if (wake && !this.focusEmulatedTabs.has(tabId)) {
        await this.ensureFocusEmulation(tabId, { signal, skipFrozenProbe: true });
      }
      return;
    }
    throwIfAborted(signal);

    if (!alreadyAttached) {
      if (typeof this.settings?.ensureReady === "function") {
        await awaitWithSignalAndTimeout(this.settings.ensureReady(), { signal });
      }
      const tab = await awaitWithSignalAndTimeout(this.chromeApi.tabs.get(tabId), { signal });
      if (isProtectedUrl(tab?.url, { allowAboutBlank: true })) {
        throw new Error(`Cannot attach debugger to protected URL: ${tab?.url}`);
      }
      if (
        typeof tab?.url === "string" &&
        /^https?:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)(?:\/|$)/i.test(
          tab.url
        )
      ) {
        throw new Error(`Cannot attach debugger to Chrome Web Store page: ${tab.url}`);
      }
      const blockedMatch = checkUrlBlocked(tab?.url || tab?.pendingUrl, this.settings);
      if (blockedMatch.blocked) {
        throw createBlockedDomainError(blockedMatch, "attach debugger");
      }
      throwIfAborted(signal);

      this.#clearLocalAttachState(tabId);
      const attachEpoch = (this.epochByTab.get(tabId) || 0) + 1;
      this.epochByTab.set(tabId, attachEpoch);
      await this.foreignFrameGuard.ensureForTab(tabId);
      throwIfAborted(signal);
      await this.#attachRaw(tabId, { signal, expectedEpoch: attachEpoch });
      if (signal?.aborted) {
        if ((this.epochByTab.get(tabId) || 0) === attachEpoch) {
          await Promise.resolve(this.chromeApi?.debugger?.detach?.({ tabId })).catch(() => {});
        }
        throwIfAborted(signal);
      }
    }

    this.attachedTabs.add(tabId);
    this.touchTabActivity(tabId);

    if (wake && !this.focusEmulatedTabs.has(tabId)) {
      // Enable focus emulation BEFORE domain enable commands: EmulationHandler runs in the browser
      // process and increments visible_capturer_count_, unfreezing collapsed/frozen tabs immediately.
      await this.ensureFocusEmulation(tabId, { signal, skipFrozenProbe: true });
      throwIfAborted(signal);
    }

    let pageOk = false;
    let runtimeOk = false;
    let networkOk = false;
    const runInit = async (method, params, timeoutMs, onSuccess) => {
      try {
        const res = await this.sendOnce(tabId, method, params, timeoutMs, { signal });
        onSuccess?.(res);
      } catch (err) {
        if (err?.name === "AbortError" || err?.nonRetryable) {
          throw err;
        }
      }
    };

    await awaitWithSignalAndTimeout(
      Promise.all([
        runInit("Page.enable", {}, 3000, () => {
          pageOk = true;
        }),
        runInit("Runtime.enable", {}, 3000, () => {
          runtimeOk = true;
        }),
        runInit("Network.enable", {}, 3000, () => {
          networkOk = true;
        }),
        runInit("Page.getFrameTree", {}, 2000, (res) => {
          const mainId = res?.frameTree?.frame?.id;
          if (mainId) this.mainFrameIds.set(tabId, mainId);
        }),
      ]),
      { signal }
    );
    if (this.attachedTabs.has(tabId) && pageOk && runtimeOk && networkOk) {
      this.initializedTabs.add(tabId);
    }
  }

  async #attachRaw(tabId, { signal = null, expectedEpoch = null } = {}) {
    throwIfAborted(signal);
    await new Promise((resolve, reject) => {
      let settled = false;
      let cancelled = false;
      let onAbort = null;

      const cleanupListeners = () => {
        this.timers.clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = null;
        }
      };

      const timer = this.timers.setTimeout(() => {
        if (settled) return;
        settled = true;
        cancelled = true;
        cleanupListeners();
        reject(new Error(`chrome.debugger.attach timed out on tab ${tabId}`));
      }, 5000);

      if (signal) {
        onAbort = () => {
          if (settled) return;
          settled = true;
          cancelled = true;
          cleanupListeners();
          reject(toAbortError(signal.reason));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const finish = (errMsg) => {
        cleanupListeners();
        if (cancelled) {
          const sameEpoch =
            expectedEpoch == null || (this.epochByTab.get(tabId) || 0) === expectedEpoch;
          if (!errMsg && sameEpoch) {
            Promise.resolve(this.chromeApi?.debugger?.detach?.({ tabId })).catch(() => {});
          }
          return;
        }
        if (settled) return;
        settled = true;
        if (errMsg) {
          reject(new Error(errMsg));
        } else {
          resolve();
        }
      };

      this.#invokeDebuggerApi(this.chromeApi.debugger.attach, [{ tabId }, "1.3"], (errMsg) => {
        finish(errMsg);
      });
    });
  }

  async detach(
    tabId,
    {
      nonRetryable = true,
      reason = "manual_detach",
      forceIfIdle = false,
      idleNow = null,
      minIdleMs = IDLE_DETACH_MS,
      expectedActivitySeq = null,
      isManualStop = false,
      skipTabMessaging = false,
      detailed = false,
    } = {}
  ) {
    return await this.#runInTabLock(tabId, async () => {
      if (forceIfIdle) {
        if ((this.activeHoldCounts.get(tabId) || 0) > 0) {
          return detailed ? { ok: true, skipped: true, status: "skipped_active" } : false;
        }
        if (
          expectedActivitySeq != null &&
          (this.activitySeqByTab.get(tabId) || 0) !== expectedActivitySeq
        ) {
          return detailed ? { ok: true, skipped: true, status: "skipped_active" } : false;
        }
        const refNow = idleNow ?? Date.now();
        const last = this.lastActivityAt.get(tabId) || 0;
        if (refNow - last < minIdleMs) {
          return detailed ? { ok: true, skipped: true, status: "skipped_active" } : false;
        }
      }

      if (nonRetryable) {
        this.nonRetryableDetachTabs.add(tabId);
      }
      this.epochByTab.set(tabId, (this.epochByTab.get(tabId) || 0) + 1);
      this.#clearIdleTimer(tabId);

      await raceWithTimeout(
        this.endFocusEmulation(tabId).catch(() => {}),
        DETACH_STEP_TIMEOUT_MS,
        this.timers
      );

      const attachCheck = await raceWithTimeoutResult(
        this.isAttached(tabId).catch(() => null),
        DETACH_STEP_TIMEOUT_MS,
        this.timers
      );
      const confirmedDetached = !attachCheck.timedOut && attachCheck.value === false;
      const confirmedAttached = !attachCheck.timedOut && attachCheck.value === true;

      let status = "not_attached";
      let ok = true;
      let detachError = null;

      if (!confirmedDetached) {
        const detachFn = this.chromeApi?.debugger?.detach;
        if (typeof detachFn === "function") {
          let detachCallPromise;
          try {
            detachCallPromise = Promise.resolve(detachFn.call(this.chromeApi.debugger, { tabId }));
          } catch (err) {
            detachCallPromise = Promise.reject(err);
          }
          const taggedPromise = detachCallPromise.then(
            () => ({ error: null }),
            (err) => ({ error: err instanceof Error ? err : new Error(String(err)) })
          );
          const detachOutcome = await raceWithTimeoutResult(
            taggedPromise,
            DETACH_STEP_TIMEOUT_MS,
            this.timers
          );
          if (detachOutcome.timedOut) {
            status = "timed_out";
            ok = false;
            detachError = `chrome.debugger.detach timed out on tab ${tabId}`;
            const settlePromise = taggedPromise.finally(() => {
              if (this.pendingDetachSettleByTab.get(tabId) === settlePromise) {
                this.pendingDetachSettleByTab.delete(tabId);
              }
            });
            this.pendingDetachSettleByTab.set(tabId, settlePromise);
          } else if (detachOutcome.value?.error) {
            const errMsg = detachOutcome.value.error.message || String(detachOutcome.value.error);
            const lower = errMsg.toLowerCase();
            if (
              lower.includes("not attached") ||
              lower.includes("no tab") ||
              lower.includes("detached")
            ) {
              status = "not_attached";
              ok = true;
            } else {
              status = "failed";
              ok = false;
              detachError = errMsg;
            }
          } else {
            status = "detached";
            ok = true;
          }
        }
      }

      const hasActiveHold = (this.activeHoldCounts.get(tabId) || 0) > 0;
      if (!forceIfIdle || !hasActiveHold) {
        if (skipTabMessaging) {
          await this.foreignFrameGuard.disableForTab(tabId, { skipNotify: true });
          if (typeof this.overlayClient?.forgetTab === "function") {
            this.overlayClient.forgetTab(tabId);
          } else {
            this.overlayClient?.knownTabs?.delete?.(tabId);
          }
        } else {
          await Promise.all([
            this.foreignFrameGuard.disableForTab(tabId),
            this.overlayClient.setState(tabId, {
              active: false,
              ...(isManualStop ? { isManualStop: true } : {}),
              ...(confirmedAttached || status === "detached" ? { force: true } : {}),
            }),
          ]);
        }
      }
      this.#cleanupTabState(tabId, reason);
      this.#emitDetach(tabId, reason);
      return detailed
        ? {
            ok,
            status,
            detached: status === "detached",
            ...(detachError ? { error: detachError } : {}),
          }
        : ok;
    });
  }

  async sendOnce(
    tabId,
    method,
    params = {},
    timeoutMs = 15000,
    { signal = null, skipFrozenProbe = false } = {}
  ) {
    throwIfAborted(signal);
    if (method === "Target.exposeDevToolsProtocol") {
      throw new Error("Blocked unsafe CDP method: Target.exposeDevToolsProtocol");
    }
    if (
      method === "Target.setAutoAttach" &&
      params?.autoAttach !== false &&
      params?.flatten !== true
    ) {
      throw new Error("Target.setAutoAttach requires flatten: true");
    }
    if (method.startsWith("Input.") && this.diagnostics.dialogsByTab.has(tabId)) {
      const d = this.diagnostics.getDialogStatus(tabId);
      throw new Error(
        `Blocked by JavaScript ${d.type} dialog: "${d.message}". Handle with cdpbridge_diagnostics.`
      );
    }

    let aborter = null;
    let onAbort = null;
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        let frozenCheckTimer = null;
        const cleanup = () => {
          this.timers.clearTimeout(timer);
          if (frozenCheckTimer != null) {
            this.timers.clearTimeout(frozenCheckTimer);
            frozenCheckTimer = null;
          }
          if (signal && onAbort) {
            signal.removeEventListener("abort", onAbort);
            onAbort = null;
          }
        };

        const timer = this.timers.setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`CDP "${method}" timed out after ${timeoutMs}ms on tab ${tabId}`));
        }, timeoutMs);

        if (
          !skipFrozenProbe &&
          timeoutMs > FROZEN_TAB_CHECK_MS &&
          typeof this.chromeApi?.tabs?.get === "function"
        ) {
          frozenCheckTimer = this.timers.setTimeout(async () => {
            frozenCheckTimer = null;
            if (settled) return;
            const earlyErr = await checkTabFrozenOrDiscarded(this.chromeApi, tabId, {
              timers: this.timers,
              label: `CDP "${method}"`,
            });
            if (settled || !earlyErr) return;
            settled = true;
            cleanup();
            reject(earlyErr);
          }, FROZEN_TAB_CHECK_MS);
        }

        if (signal) {
          onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(toAbortError(signal.reason));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }

        if (method.startsWith("Input.")) {
          aborter = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          };
          let set = this.inputAbortersByTab.get(tabId);
          if (!set) {
            set = new Set();
            this.inputAbortersByTab.set(tabId, set);
          }
          set.add(aborter);
        }

        const finish = (errMsg, result) => {
          cleanup();
          if (settled) return;
          settled = true;
          if (errMsg) {
            reject(new Error(errMsg));
          } else {
            resolve(result || {});
          }
        };

        this.#invokeDebuggerApi(
          this.chromeApi.debugger.sendCommand,
          [{ tabId }, method, params],
          finish
        );
      });
    } finally {
      if (aborter) {
        const set = this.inputAbortersByTab.get(tabId);
        if (set) {
          set.delete(aborter);
          if (set.size === 0) this.inputAbortersByTab.delete(tabId);
        }
      }
    }
  }

  async sendAttachedCommand(tabId, method, params = {}, opts = {}) {
    const signal = opts.signal || null;
    throwIfAborted(signal);
    this.touchTabActivity(tabId);
    const timeoutMs = opts.timeoutMs ?? 15000;
    const startEpoch = this.epochByTab.get(tabId) || 0;
    const expectedOrigin = opts.expectedOrigin ?? "";

    try {
      return await this.sendOnce(tabId, method, params, timeoutMs, { signal });
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) {
        throw err;
      }
      if (err?.nonRetryable || this.nonRetryableDetachTabs.has(tabId)) {
        throw err;
      }
      if ((this.epochByTab.get(tabId) || 0) !== startEpoch) {
        throw err;
      }
      const msg = String(err?.message || err).toLowerCase();
      if (
        msg.includes("extensions gallery") ||
        msg.includes("chrome web store") ||
        msg.includes("another debugger") ||
        msg.includes("no tab with") ||
        msg.includes("no target with")
      ) {
        throw err;
      }
      const detached =
        msg.includes("debugger is not attached") ||
        msg.includes("detached while handling command") ||
        !(await this.isAttached(tabId));
      throwIfAborted(signal);
      if (
        !detached ||
        this.nonRetryableDetachTabs.has(tabId) ||
        (this.epochByTab.get(tabId) || 0) !== startEpoch
      ) {
        throw err;
      }

      this.#clearLocalAttachState(tabId);
      await this.attach(tabId, { signal, wake: opts.focusEmulation !== false });
      throwIfAborted(signal);
      if (opts.focusEmulation !== false) {
        await this.ensureFocusEmulation(tabId, { signal, skipFrozenProbe: true });
        throwIfAborted(signal);
      }
      const afterTab = await awaitWithSignalAndTimeout(
        Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null),
        { signal }
      );
      const afterBlocked = checkUrlBlocked(afterTab?.url || afterTab?.pendingUrl, this.settings);
      if (afterBlocked.blocked) {
        void this.detach(tabId, { nonRetryable: true, reason: "blocked_domain" }).catch(() => {});
        throw createBlockedDomainError(afterBlocked, "retry after detach");
      }
      const afterOrigin = originOf(afterTab?.url);
      if (
        expectedOrigin &&
        afterOrigin &&
        expectedOrigin !== afterOrigin &&
        method.startsWith("Input.")
      ) {
        throw new Error(
          `Aborted retry after debugger detach: tab origin changed from ${expectedOrigin} to ${afterOrigin}`
        );
      }
      return await this.sendOnce(tabId, method, params, timeoutMs, { signal });
    }
  }

  async sendCommand(tabId, method, params = {}, opts = {}) {
    const signal = opts.signal || null;
    throwIfAborted(signal);
    await this.attach(tabId, { signal, wake: opts.focusEmulation !== false });
    throwIfAborted(signal);
    if (opts.focusEmulation !== false) {
      await this.ensureFocusEmulation(tabId, { signal, skipFrozenProbe: true });
      throwIfAborted(signal);
    }
    let expectedOrigin = opts.expectedOrigin ?? "";
    if (!expectedOrigin && method.startsWith("Input.")) {
      const beforeTab = await awaitWithSignalAndTimeout(
        Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null),
        { signal }
      );
      expectedOrigin = originOf(beforeTab?.url);
    }
    return await this.sendAttachedCommand(tabId, method, params, { ...opts, expectedOrigin });
  }

  async isForegroundTab(tab) {
    if (!tab || !tab.active) return false;
    const win = await Promise.resolve(this.chromeApi?.windows?.get?.(tab.windowId)).catch(() => null);
    return Boolean(win?.focused && win.state !== "minimized");
  }

  async ensureFocusEmulation(tabId, { signal = null, skipFrozenProbe = false } = {}) {
    throwIfAborted(signal);
    if (this.focusEmulatedTabs.has(tabId)) return;
    if (this.focusEmulationInFlight.has(tabId)) {
      return await awaitWithSignalAndTimeout(this.focusEmulationInFlight.get(tabId), { signal });
    }

    const promise = (async () => {
      await this.mutedReady;
      const startEpoch = this.epochByTab.get(tabId) || 0;
      let mutedHere = false;
      const isStale = () =>
        !this.attachedTabs.has(tabId) || (this.epochByTab.get(tabId) || 0) !== startEpoch;
      const unmuteIfOwned = async () => {
        if (!mutedHere) return;
        if (this.mutedEpochByTab.get(tabId) !== startEpoch) return;
        mutedHere = false;
        await this.#unmuteTab(tabId);
      };

      const tab = await Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null);
      if (!tab || isStale()) return;

      if (!(await this.isForegroundTab(tab)) && !tab.audible && !tab.mutedInfo?.muted) {
        try {
          await this.chromeApi.tabs.update(tabId, { muted: true });
          if (isStale()) {
            // This update succeeded after detach, before we registered ownership.
            // #unmuteTab only handles registered mutes. Leave a newer owner's mute alone.
            if (!this.mutedByUsTabs.has(tabId)) {
              await this.chromeApi.tabs.update(tabId, { muted: false });
            }
            return;
          }
          this.mutedByUsTabs.add(tabId);
          this.mutedEpochByTab.set(tabId, startEpoch);
          mutedHere = true;
          await this.#saveMutedSession();
        } catch {
          // Ignore mute failure
        }
      }

      if (isStale()) {
        await unmuteIfOwned();
        return;
      }

      try {
        await this.sendOnce(
          tabId,
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          3000,
          { skipFrozenProbe }
        );
        if (isStale()) {
          this.focusEmulatedTabs.delete(tabId);
          await unmuteIfOwned();
          return;
        }
        this.focusEmulatedTabs.add(tabId);
      } catch (err) {
        this.focusEmulatedTabs.delete(tabId);
        await unmuteIfOwned();
        if (err?.nonRetryable) {
          throw err;
        }
      }
    })().finally(() => {
      if (this.focusEmulationInFlight.get(tabId) === promise) {
        this.focusEmulationInFlight.delete(tabId);
      }
    });

    this.focusEmulationInFlight.set(tabId, promise);
    return await awaitWithSignalAndTimeout(promise, { signal });
  }

  async ensureNonDiscardable(tabId, { signal = null } = {}) {
    throwIfAborted(signal);
    if (this.nonDiscardableCheckedTabs.has(tabId)) return;
    if (this.nonDiscardableInFlight.has(tabId)) {
      return await awaitWithSignalAndTimeout(this.nonDiscardableInFlight.get(tabId), { signal });
    }

    const promise = (async () => {
      await this.nonDiscardableReady;
      const startEpoch = this.epochByTab.get(tabId) || 0;
      const isStale = () =>
        !this.attachedTabs.has(tabId) || (this.epochByTab.get(tabId) || 0) !== startEpoch;

      const tab = await Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null);
      if (!tab || isStale()) return;

      if (tab.autoDiscardable === false) {
        this.nonDiscardableCheckedTabs.add(tabId);
        return;
      }

      try {
        await this.chromeApi.tabs.update(tabId, { autoDiscardable: false });
        if (isStale()) {
          if (!this.nonDiscardableByUsTabs.has(tabId)) {
            await Promise.resolve(
              this.chromeApi?.tabs?.update?.(tabId, { autoDiscardable: true })
            ).catch(() => {});
          }
          return;
        }
        this.nonDiscardableByUsTabs.add(tabId);
        this.nonDiscardableEpochByTab.set(tabId, startEpoch);
        this.nonDiscardableCheckedTabs.add(tabId);
        await this.#saveNonDiscardableSession();
      } catch {
        // Ignore autoDiscardable failure on unsupported browsers/mocks
      }
    })().finally(() => {
      if (this.nonDiscardableInFlight.get(tabId) === promise) {
        this.nonDiscardableInFlight.delete(tabId);
      }
    });

    this.nonDiscardableInFlight.set(tabId, promise);
    return await awaitWithSignalAndTimeout(promise, { signal });
  }

  async ensureTabLive(tabId, { signal = null, forceWake = false } = {}) {
    throwIfAborted(signal);
    if (
      !forceWake &&
      !this.tabLocks.has(tabId) &&
      !this.pendingDetachSettleByTab.has(tabId) &&
      this.attachedTabs.has(tabId) &&
      this.initializedTabs.has(tabId) &&
      this.focusEmulatedTabs.has(tabId) &&
      this.nonDiscardableCheckedTabs.has(tabId)
    ) {
      this.nonRetryableDetachTabs.delete(tabId);
      this.touchTabActivity(tabId);
      return;
    }

    if (forceWake) {
      this.focusEmulatedTabs.delete(tabId);
    }

    await this.attach(tabId, { signal, wake: true });
    throwIfAborted(signal);
    await this.ensureFocusEmulation(tabId, { signal, skipFrozenProbe: true });
    throwIfAborted(signal);
    await this.ensureNonDiscardable(tabId, { signal });
    this.touchTabActivity(tabId);
  }

  async endFocusEmulation(tabId) {
    await Promise.all([this.mutedReady, this.nonDiscardableReady]);
    if (this.focusEmulatedTabs.delete(tabId)) {
      await this.sendOnce(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false }, 2000).catch(
        () => {}
      );
    }
    await Promise.all([this.#unmuteTab(tabId), this.#restoreDiscardable(tabId)]);
  }

  async restoreOrphanedNonDiscardables() {
    await this.nonDiscardableReady;
    if (this.nonDiscardableByUsTabs.size === 0) return [];
    const attachedIds = new Set(await this.getAllAttachedTabIds());
    const restored = [];
    for (const tabId of [...this.nonDiscardableByUsTabs]) {
      if (!attachedIds.has(tabId) && !this.nonDiscardableInFlight.has(tabId)) {
        this.nonDiscardableByUsTabs.delete(tabId);
        this.nonDiscardableCheckedTabs.delete(tabId);
        await Promise.resolve(
          this.chromeApi?.tabs?.update?.(tabId, { autoDiscardable: true })
        ).catch(() => {});
        restored.push(tabId);
      }
    }
    if (restored.length > 0) {
      await this.#saveNonDiscardableSession();
    }
    return restored;
  }

  async getNetworkResponseBody(tabId, requestId, { maxChars = 50000, signal = null } = {}) {
    if (!requestId || typeof requestId !== "string") {
      throw new Error("cdpbridge_diagnostics(action='network_body') requires string 'requestId'");
    }
    const res = await this.sendCommand(
      tabId,
      "Network.getResponseBody",
      { requestId },
      { signal, focusEmulation: false }
    );
    const rawBody = typeof res?.body === "string" ? res.body : "";
    const totalLength = rawBody.length;
    const truncated = totalLength > maxChars;
    const body = truncated ? rawBody.slice(0, maxChars) : rawBody;
    return {
      requestId,
      base64Encoded: Boolean(res?.base64Encoded),
      body,
      truncated,
      totalLength,
    };
  }

  async emulate(tabId, opts = {}, { signal = null } = {}) {
    throwIfAborted(signal);
    await this.ensureTabLive(tabId, { signal });
    throwIfAborted(signal);

    const send = (method, params = {}) =>
      this.sendAttachedCommand(tabId, method, params, { signal, focusEmulation: false });

    const applied = [];
    let state = this.emulationStateByTab.get(tabId) || {};

    if (opts.reset === true) {
      await Promise.all([
        send("Emulation.clearDeviceMetricsOverride").catch(() => {}),
        send("Emulation.setEmulatedMedia", { media: "", features: [] }).catch(() => {}),
        send("Emulation.clearGeolocationOverride").catch(() => {}),
        send("Emulation.setTimezoneOverride", { timezoneId: "" }).catch(() => {}),
        send("Emulation.setLocaleOverride", { locale: "" }).catch(() => {}),
        send("Emulation.setUserAgentOverride", { userAgent: "" }).catch(() => {}),
        send("Network.emulateNetworkConditions", NETWORK_PRESETS.none).catch(() => {}),
        send("Network.setBlockedURLs", { urls: [] }).catch(() => {}),
        send("Network.setExtraHTTPHeaders", { headers: {} }).catch(() => {}),
      ]);
      state = {};
      this.emulationStateByTab.delete(tabId);
      applied.push("reset");
    }

    if ("viewport" in opts) {
      if (opts.viewport === null) {
        await send("Emulation.clearDeviceMetricsOverride");
        delete state.viewport;
        applied.push("viewport:clear");
      } else if (opts.viewport && typeof opts.viewport === "object") {
        const width = Math.round(Number(opts.viewport.width));
        const height = Math.round(Number(opts.viewport.height));
        if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
          throw new Error("viewport requires positive numeric width and height");
        }
        const dprNum = Number(opts.viewport.deviceScaleFactor);
        const deviceScaleFactor = Number.isFinite(dprNum) && dprNum > 0 ? dprNum : 1;
        const mobile = Boolean(opts.viewport.mobile);
        await send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor,
          mobile,
        });
        state.viewport = { width, height, deviceScaleFactor, mobile };
        applied.push("viewport");
      }
    }

    if ("colorScheme" in opts || "reducedMotion" in opts || "media" in opts) {
      const nextMedia =
        "media" in opts ? String(opts.media || "") : (state.media ?? "");
      const nextColorScheme =
        "colorScheme" in opts ? String(opts.colorScheme || "") : (state.colorScheme ?? "");
      const nextReducedMotion =
        "reducedMotion" in opts ? String(opts.reducedMotion || "") : (state.reducedMotion ?? "");
      const features = [];
      if (nextColorScheme) {
        features.push({ name: "prefers-color-scheme", value: nextColorScheme });
      }
      if (nextReducedMotion) {
        features.push({ name: "prefers-reduced-motion", value: nextReducedMotion });
      }
      await send("Emulation.setEmulatedMedia", { media: nextMedia, features });
      if (nextMedia) state.media = nextMedia;
      else delete state.media;
      if (nextColorScheme) state.colorScheme = nextColorScheme;
      else delete state.colorScheme;
      if (nextReducedMotion) state.reducedMotion = nextReducedMotion;
      else delete state.reducedMotion;
      applied.push("media");
    }

    if ("geolocation" in opts) {
      if (opts.geolocation === null) {
        await send("Emulation.clearGeolocationOverride");
        delete state.geolocation;
        applied.push("geolocation:clear");
      } else if (opts.geolocation && typeof opts.geolocation === "object") {
        const latitude = Number(opts.geolocation.latitude);
        const longitude = Number(opts.geolocation.longitude);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
          throw new Error("geolocation requires numeric latitude and longitude");
        }
        const accNum = Number(opts.geolocation.accuracy);
        const accuracy = Number.isFinite(accNum) && accNum > 0 ? accNum : 50;
        await send("Emulation.setGeolocationOverride", { latitude, longitude, accuracy });
        state.geolocation = { latitude, longitude, accuracy };
        applied.push("geolocation");
      }
    }

    if (typeof opts.timezone === "string") {
      await send("Emulation.setTimezoneOverride", { timezoneId: opts.timezone });
      if (opts.timezone) state.timezone = opts.timezone;
      else delete state.timezone;
      applied.push("timezone");
    }

    if (typeof opts.locale === "string") {
      await send("Emulation.setLocaleOverride", { locale: opts.locale });
      if (opts.locale) state.locale = opts.locale;
      else delete state.locale;
      applied.push("locale");
    }

    if (typeof opts.userAgent === "string") {
      await send("Emulation.setUserAgentOverride", { userAgent: opts.userAgent });
      if (opts.userAgent) state.userAgent = opts.userAgent;
      else delete state.userAgent;
      applied.push("userAgent");
    }

    if (typeof opts.offline === "boolean" || typeof opts.networkPreset === "string") {
      let cond;
      if (typeof opts.networkPreset === "string") {
        const key = opts.networkPreset.toLowerCase();
        if (!Object.hasOwn(NETWORK_PRESETS, key)) {
          throw new Error(
            `Unknown networkPreset '${opts.networkPreset}' (expected one of: ${Object.keys(NETWORK_PRESETS).join(", ")})`
          );
        }
        cond = { ...NETWORK_PRESETS[key] };
      } else {
        cond = { ...NETWORK_PRESETS.none };
      }
      if (typeof opts.offline === "boolean") {
        cond.offline = opts.offline;
      }
      await send("Network.emulateNetworkConditions", cond);
      if (cond.offline || cond.latency > 0 || cond.downloadThroughput >= 0) {
        state.network = cond;
      } else {
        delete state.network;
      }
      applied.push("network");
    }

    if (Array.isArray(opts.blockedUrls)) {
      const urls = opts.blockedUrls.map((u) => String(u)).filter(Boolean);
      await send("Network.setBlockedURLs", { urls });
      if (urls.length > 0) state.blockedUrls = urls;
      else delete state.blockedUrls;
      applied.push("blockedUrls");
    }

    if (opts.extraHeaders && typeof opts.extraHeaders === "object" && !Array.isArray(opts.extraHeaders)) {
      const headers = {};
      for (const [k, v] of Object.entries(opts.extraHeaders)) {
        if (k && v !== undefined && v !== null) {
          headers[String(k)] = String(v);
        }
      }
      await send("Network.setExtraHTTPHeaders", { headers });
      if (Object.keys(headers).length > 0) state.extraHeaders = headers;
      else delete state.extraHeaders;
      applied.push("extraHeaders");
    }

    if (Object.keys(state).length > 0) {
      this.emulationStateByTab.set(tabId, state);
    } else {
      this.emulationStateByTab.delete(tabId);
    }

    return {
      tabId,
      reset: Boolean(opts.reset),
      applied,
      active: { ...state },
    };
  }

  async restoreOrphanedMutes() {
    await this.mutedReady;
    if (this.mutedByUsTabs.size === 0) return [];
    const attachedIds = new Set(await this.getAllAttachedTabIds());
    const restored = [];
    for (const tabId of [...this.mutedByUsTabs]) {
      if (!attachedIds.has(tabId) && !this.focusEmulationInFlight.has(tabId)) {
        this.mutedByUsTabs.delete(tabId);
        await Promise.resolve(this.chromeApi?.tabs?.update?.(tabId, { muted: false })).catch(
          () => {}
        );
        restored.push(tabId);
      }
    }
    if (restored.length > 0) {
      await this.#saveMutedSession();
    }
    return restored;
  }

  // Input delegation
  async clickAt(tabId, x, y, opts) {
    return await this.input.clickAt(tabId, x, y, opts);
  }
  async hoverAt(tabId, x, y, opts) {
    return await this.input.hoverAt(tabId, x, y, opts);
  }
  async scrollWheel(tabId, x, y, deltaX = 0, deltaY = 500, opts = {}) {
    return await this.input.scrollWheel(tabId, x, y, deltaX, deltaY, opts);
  }
  async insertText(tabId, text, opts = {}) {
    return await this.input.insertText(tabId, text, opts);
  }
  async dispatchKey(tabId, keyName, modifiers = [], opts = {}) {
    return await this.input.dispatchKey(tabId, keyName, modifiers, opts);
  }
  async clearFocusedInput(tabId, opts = {}) {
    return await this.input.clearFocusedInput(tabId, opts);
  }

  // Screenshot delegation
  async pulseCompositor(tabId) {
    return await this.screenshot.pulseCompositor(tabId);
  }
  async captureScreencastFrame(tabId, opts) {
    return await this.screenshot.captureScreencastFrame(tabId, opts);
  }
  async captureScreenshot(tabId, opts, offscreenResizeFn) {
    return await this.screenshot.captureScreenshot(tabId, opts, offscreenResizeFn);
  }

  // Diagnostics delegation
  getDialogStatus(tabId) {
    return this.diagnostics.getDialogStatus(tabId);
  }
  async handleDialog(tabId, accept = true, promptText = undefined, { signal = null } = {}) {
    throwIfAborted(signal);
    await this.attach(tabId, { signal });
    throwIfAborted(signal);
    await this.sendOnce(
      tabId,
      "Page.handleJavaScriptDialog",
      {
        accept: Boolean(accept),
        ...(promptText !== undefined ? { promptText: String(promptText) } : {}),
      },
      15000,
      { signal }
    );
    this.diagnostics.clearDialog(tabId);
    return { handled: true, accept: Boolean(accept) };
  }
  getConsoleLogs(tabId, opts) {
    return this.diagnostics.getConsoleLogs(tabId, opts);
  }
  getNetworkLogs(tabId, opts) {
    return this.diagnostics.getNetworkLogs(tabId, opts);
  }
  getStatusSummary() {
    return {
      attachedTabIds: [...this.attachedTabs],
      focusEmulatedTabIds: [...this.focusEmulatedTabs],
      nonDiscardableTabIds: [...this.nonDiscardableByUsTabs],
      emulatedTabIds: [...this.emulationStateByTab.keys()],
      controlledTabIds: this.foreignFrameGuard.getControlledTabIds(),
      openDialogs: this.diagnostics.getOpenDialogsObject(),
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.idleDetachTimers.values()) {
      this.timers.clearTimeout(timer);
    }
    this.idleDetachTimers.clear();

    const disposeErr = new Error("CdpManager disposed");
    for (const tabId of [...this.inputAbortersByTab.keys()]) {
      this.#abortInputWaiters(tabId, disposeErr);
    }

    if (this.#onDebuggerEventListener) {
      this.chromeApi?.debugger?.onEvent?.removeListener?.(this.#onDebuggerEventListener);
      this.#onDebuggerEventListener = null;
    }
    if (this.#onDebuggerDetachListener) {
      this.chromeApi?.debugger?.onDetach?.removeListener?.(this.#onDebuggerDetachListener);
      this.#onDebuggerDetachListener = null;
    }
    if (this.#onTabRemovedListener) {
      this.chromeApi?.tabs?.onRemoved?.removeListener?.(this.#onTabRemovedListener);
      this.#onTabRemovedListener = null;
    }
    if (this.#onTabUpdatedListener) {
      this.chromeApi?.tabs?.onUpdated?.removeListener?.(this.#onTabUpdatedListener);
      this.#onTabUpdatedListener = null;
    }

    if (this.#ownsGuard) this.foreignFrameGuard.dispose();
    if (this.#ownsOverlay) this.overlayClient.dispose();
    if (this.#ownsSettings) this.settings.dispose();
    this.initializedTabs.clear();
    this.mutedEpochByTab.clear();
    this.nonDiscardableEpochByTab.clear();
    this.nonDiscardableCheckedTabs.clear();
    this.nonDiscardableInFlight.clear();
    this.emulationStateByTab.clear();

    this.eventListeners.clear();
    this.detachListeners.clear();
    this.tabLocks.clear();
  }
}
