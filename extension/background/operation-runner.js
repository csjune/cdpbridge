/**
 * Per-tab operation orchestration: CDP holds, foreign-frame guard, busy tab-group labels,
 * visual overlay state stack, and AbortController cancellation.
 */

import { makeAbortError, toAbortError } from "./shared/async-utils.js";

export class OperationRunner {
  constructor({
    cdp = null,
    foreignFrameGuard = null,
    tabGroupManager = null,
    overlayClient = null,
    settings = null,
  } = {}) {
    this.cdp = cdp;
    this.foreignFrameGuard = foreignFrameGuard;
    this.tabGroupManager = tabGroupManager;
    this.overlayClient = overlayClient;
    this.settings = settings;

    this.activeOps = new Set();
    this.activeRequests = new Set();
    this.activeVisualEntries = new Map(); // tabId -> Array<{ op, label }>
    this.visualSeqByTab = new Map();
    this.globalStopSeq = 0;
    this.lastStopAllSeq = 0;
    this.lastStopSeqByTab = new Map();
    this.stoppingAllCount = 0;
    this.stoppingTabs = new Map();
  }

  isStopping(tabId = null) {
    if (this.stoppingAllCount > 0) return true;
    if (tabId != null && (this.stoppingTabs.get(tabId) || 0) > 0) return true;
    return false;
  }

  #abortActive(tabId, reason) {
    for (const op of [...this.activeOps]) {
      if (tabId == null || op.tabId === tabId) {
        op.rejectStop?.(reason, { byBrowser: true });
      }
    }
    for (const req of [...this.activeRequests]) {
      if (tabId == null || req.tabId === tabId) {
        req.abort(reason);
      }
    }
  }

  beginStop(tabId = null, reason = "Control stopped by user in browser") {
    this.globalStopSeq += 1;
    if (tabId == null) {
      this.stoppingAllCount += 1;
      this.lastStopAllSeq = this.globalStopSeq;
    } else {
      this.stoppingTabs.set(tabId, (this.stoppingTabs.get(tabId) || 0) + 1);
      this.lastStopSeqByTab.set(tabId, this.globalStopSeq);
    }

    this.#abortActive(tabId, reason);
  }

  endStop(tabId = null) {
    if (tabId == null) {
      this.stoppingAllCount = Math.max(0, this.stoppingAllCount - 1);
      return;
    }
    const next = (this.stoppingTabs.get(tabId) || 0) - 1;
    if (next <= 0) {
      this.stoppingTabs.delete(tabId);
    } else {
      this.stoppingTabs.set(tabId, next);
    }
  }

  beginRequest({
    tabId = null,
    signal: externalSignal = null,
    onTabBound = null,
    reason = "Control stopped by user in browser",
  } = {}) {
    if (externalSignal?.aborted) {
      throw toAbortError(externalSignal.reason, reason);
    }
    if (this.isStopping(tabId)) {
      throw makeAbortError(reason);
    }

    const controller = new AbortController();
    const entrySeq = this.globalStopSeq;
    const req = {
      tabId,
      entrySeq,
      signal: controller.signal,
      abort: (abortReason = reason) => {
        if (controller.signal.aborted) return;
        controller.abort(toAbortError(abortReason, reason));
      },
      bindTab: (nextTabId) => {
        if (controller.signal.aborted) {
          throw toAbortError(controller.signal.reason, reason);
        }
        req.tabId = nextTabId;
        const stoppedSinceEntry =
          this.lastStopAllSeq > entrySeq ||
          (nextTabId != null && (this.lastStopSeqByTab.get(nextTabId) || 0) > entrySeq);
        if (stoppedSinceEntry || this.isStopping(nextTabId)) {
          req.abort(reason);
          throw toAbortError(controller.signal.reason, reason);
        }
        if (nextTabId != null) onTabBound?.(nextTabId);
      },
      finish: () => {},
    };

    let onExternalAbort = null;
    if (externalSignal) {
      onExternalAbort = () => {
        req.abort(externalSignal.reason || reason);
      };
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    req.finish = () => {
      this.activeRequests.delete(req);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener("abort", onExternalAbort);
        onExternalAbort = null;
      }
    };

    this.activeRequests.add(req);
    return req;
  }

  async withTabVisuals(
    tabId,
    label,
    fn,
    { signal: externalSignal = null, tab = null, deferOverlay = false } = {}
  ) {
    if (externalSignal?.aborted) {
      throw toAbortError(externalSignal.reason);
    }
    if (this.isStopping(tabId)) {
      throw makeAbortError("Control stopped by user in browser");
    }

    const controller = new AbortController();
    let rejectStop;
    const stopPromise = new Promise((_, reject) => {
      rejectStop = (reason, { byBrowser = false } = {}) => {
        if (byBrowser) {
          op.stoppedByBrowser = true;
        } else {
          op.abortedBySignal = true;
        }
        if (op.stopped) return;
        op.stopped = true;
        const err = toAbortError(reason);
        controller.abort(err);
        reject(err);
      };
    });
    stopPromise.catch(() => {});

    let onExternalAbort = null;
    if (externalSignal) {
      onExternalAbort = () => {
        rejectStop?.(externalSignal.reason || "Operation aborted", { byBrowser: false });
      };
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const op = {
      tabId,
      stopped: false,
      stoppedByBrowser: false,
      abortedBySignal: false,
      controller,
      rejectStop,
    };
    this.activeOps.add(op);

    let heldTab = false;
    let visualEntry = null;
    let releaseBusy = null;
    let finished = false;

    try {
      if (tabId != null) {
        this.cdp?.beginTabHold?.(tabId);
        heldTab = true;
        if (!op.stopped && !this.isStopping(tabId)) {
          void this.foreignFrameGuard?.ensureForTab?.(tabId)?.catch?.(() => {});
        }

        if (!deferOverlay) {
          visualEntry = { op, label };
          let entries = this.activeVisualEntries.get(tabId);
          if (!entries) {
            entries = [];
            this.activeVisualEntries.set(tabId, entries);
          }
          entries.push(visualEntry);
          this.visualSeqByTab.set(tabId, (this.visualSeqByTab.get(tabId) || 0) + 1);
        }

        const groupSetup =
          !op.stopped && !this.isStopping(tabId) && this.tabGroupManager
            ? (async () => {
                const busyHint =
                  tab && tab.id === tabId && typeof tab.groupId === "number"
                    ? { groupId: tab.groupId, windowId: tab.windowId }
                    : undefined;
                const rel = await this.tabGroupManager
                  .beginBusy(tabId, busyHint)
                  .catch(() => null);
                if (typeof rel === "function") {
                  if (finished) {
                    void rel().catch(() => {});
                  } else {
                    releaseBusy = rel;
                  }
                }
              })()
            : Promise.resolve();

        const overlaySetup =
          !deferOverlay && !op.stopped && !this.isStopping(tabId) && this.overlayClient
            ? (async () => {
                await this.settings?.ensureReady?.();
                if (
                  !op.stopped &&
                  !this.isStopping(tabId) &&
                  this.settings?.get("visualOverlayEnabled") !== false
                ) {
                  await this.overlayClient.setState(tabId, {
                    active: true,
                    idle: false,
                    label,
                    keepAlive: true,
                  }).catch(() => {});
                }
              })()
            : Promise.resolve();

        const setupAll = Promise.all([groupSetup, overlaySetup]);
        setupAll.catch(() => {});
        await Promise.race([setupAll, stopPromise]);
      }

      if (op.stopped || this.isStopping(tabId)) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : makeAbortError("Operation aborted");
      }

      const fnPromise = Promise.resolve().then(() => fn(controller.signal));
      fnPromise.catch(() => {});
      return await Promise.race([fnPromise, stopPromise]);
    } finally {
      finished = true;
      this.activeOps.delete(op);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener("abort", onExternalAbort);
        onExternalAbort = null;
      }
      if (tabId != null) {
        if (heldTab) {
          this.cdp?.endTabHold?.(tabId);
        }

        let remaining = 0;
        let prevLabel = null;
        let teardownSeq = null;
        if (!deferOverlay) {
          const entries = this.activeVisualEntries.get(tabId);
          if (entries && visualEntry) {
            const idx = entries.indexOf(visualEntry);
            if (idx !== -1) entries.splice(idx, 1);
            remaining = entries.length;
            if (remaining === 0) {
              this.activeVisualEntries.delete(tabId);
            } else {
              prevLabel = entries[entries.length - 1].label;
            }
          }
          teardownSeq = (this.visualSeqByTab.get(tabId) || 0) + 1;
          this.visualSeqByTab.set(tabId, teardownSeq);
        }

        const releaseTask = releaseBusy ? releaseBusy().catch(() => {}) : Promise.resolve();
        const overlayTeardown =
          !deferOverlay && !op.stoppedByBrowser && !this.isStopping(tabId) && this.overlayClient
            ? (async () => {
                await this.settings?.ensureReady?.();
                if (
                  !op.stoppedByBrowser &&
                  !this.isStopping(tabId) &&
                  this.visualSeqByTab.get(tabId) === teardownSeq &&
                  this.settings?.get("visualOverlayEnabled") !== false
                ) {
                  if (remaining > 0 && prevLabel) {
                    await this.overlayClient
                      .setState(tabId, {
                        active: true,
                        idle: false,
                        label: prevLabel,
                        keepAlive: true,
                      })
                      .catch(() => {});
                  } else {
                    // Only OverlayClient knows about activations still waiting for a reply.
                    const hide = this.overlayClient.setState(tabId, { active: false }).catch(() => {});
                    if (!op.abortedBySignal) await hide;
                  }
                }
              })()
            : Promise.resolve();

        await Promise.all([releaseTask, overlayTeardown]);
      }
    }
  }

  abortInFlight(tabId = null, reason = "Control stopped by user in browser") {
    this.globalStopSeq += 1;
    if (tabId == null) {
      this.lastStopAllSeq = this.globalStopSeq;
    } else {
      this.lastStopSeqByTab.set(tabId, this.globalStopSeq);
    }

    this.#abortActive(tabId, reason);
  }
}
