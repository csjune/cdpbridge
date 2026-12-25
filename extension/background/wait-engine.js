/**
 * Post-action navigation classification wait engine and condition polling engine.
 */

import {
  awaitWithSignalAndTimeout,
  clampFiniteInt,
  getCollapsedGroupId,
  toAbortError,
} from "./shared/async-utils.js";
import { parseFrameTarget } from "./dom-bridge.js";

const WAIT_EXEC_TIMEOUT_SENTINEL = "__CDPBRIDGE_WAIT_EXEC_TIMEOUT__";

function sleepWithSignal(ms, signal, timers = globalThis) {
  if (signal?.aborted) {
    return Promise.reject(toAbortError(signal.reason, "Aborted"));
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer != null) {
        timers.clearTimeout(timer);
        timer = null;
      }
      reject(toAbortError(signal.reason, "Aborted"));
    };
    timer = timers.setTimeout(() => {
      timer = null;
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, Math.max(0, Number(ms) || 0));
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export function matchesUrlPattern(url, pattern) {
  if (typeof url !== "string" || typeof pattern !== "string" || !pattern) {
    return false;
  }
  if (pattern.startsWith("regex:")) {
    try {
      return new RegExp(pattern.slice(6)).test(url);
    } catch {
      return false;
    }
  }
  const reMatch = /^\/([^/]+(?:\\\/[^/]+)*)\/([gimsu]*)$/.exec(pattern);
  if (reMatch) {
    const [, body, flags] = reMatch;
    if (new Set(flags).size === flags.length && /[\\^$*+?()[\]{}|]/.test(body)) {
      try {
        return new RegExp(body, flags).test(url);
      } catch {
        // Fallback to substring match on invalid regex
      }
    }
  }
  return url.includes(pattern);
}

export class WaitEngine {
  #onBeforeNavigate = null;
  #onDOMContentLoaded = null;
  #onCompleted = null;
  #onHistoryStateUpdated = null;
  #onReferenceFragmentUpdated = null;
  #onErrorOccurred = null;
  #onTabRemoved = null;
  #unsubCdpEvent = null;

  constructor(arg1 = {}, arg2 = {}) {
    let cdp;
    let ensureDomEngine = null;
    let chromeApi = globalThis.chrome;
    let timers = globalThis;

    if (
      arg1 &&
      typeof arg1 === "object" &&
      ("cdp" in arg1 || "ensureDomEngine" in arg1 || "chromeApi" in arg1 || "timers" in arg1) &&
      typeof arg1.onEvent !== "function"
    ) {
      ({
        cdp,
        ensureDomEngine = null,
        chromeApi = globalThis.chrome,
        timers = globalThis,
      } = arg1);
    } else {
      cdp = arg1;
      ({
        ensureDomEngine = null,
        chromeApi = globalThis.chrome,
        timers = globalThis,
      } = arg2 || {});
    }

    this.cdp = cdp;
    this.ensureDomEngine = ensureDomEngine;
    this.chromeApi = chromeApi;
    this.timers = timers;
    this.listeners = new Set();
    this.disposed = false;

    this.#onBeforeNavigate = (d) => {
      if (d?.frameId === 0) this.#emit(d.tabId, "nav_started", d);
    };
    this.#onDOMContentLoaded = (d) => {
      if (d?.frameId === 0) this.#emit(d.tabId, "dom_content_loaded", d);
    };
    this.#onCompleted = (d) => {
      if (d?.frameId === 0) this.#emit(d.tabId, "load_completed", d);
    };
    this.#onHistoryStateUpdated = (d) => {
      if (d?.frameId === 0) this.#emit(d.tabId, "spa_navigated", d);
    };
    this.#onReferenceFragmentUpdated = (d) => {
      if (d?.frameId === 0) this.#emit(d.tabId, "spa_navigated", d);
    };
    this.#onErrorOccurred = (d) => {
      if (d?.frameId === 0) this.#emit(d.tabId, "nav_errored", d);
    };
    this.#onTabRemoved = (tabId) => {
      this.#emit(tabId, "tab_removed", { tabId });
    };

    this.chromeApi?.webNavigation?.onBeforeNavigate?.addListener?.(this.#onBeforeNavigate);
    this.chromeApi?.webNavigation?.onDOMContentLoaded?.addListener?.(this.#onDOMContentLoaded);
    this.chromeApi?.webNavigation?.onCompleted?.addListener?.(this.#onCompleted);
    this.chromeApi?.webNavigation?.onHistoryStateUpdated?.addListener?.(this.#onHistoryStateUpdated);
    this.chromeApi?.webNavigation?.onReferenceFragmentUpdated?.addListener?.(
      this.#onReferenceFragmentUpdated
    );
    this.chromeApi?.webNavigation?.onErrorOccurred?.addListener?.(this.#onErrorOccurred);
    this.chromeApi?.tabs?.onRemoved?.addListener?.(this.#onTabRemoved);

    if (typeof this.cdp?.onEvent === "function") {
      this.#unsubCdpEvent = this.cdp.onEvent((tabId, method, params) => {
        if (method === "Page.frameStartedLoading") {
          const mainId = this.cdp.mainFrameIds?.get(tabId);
          if (!mainId || params?.frameId !== mainId) return;
          this.#emit(tabId, "nav_started", params);
        } else if (method === "Page.navigatedWithinDocument") {
          const mainId = this.cdp.mainFrameIds?.get(tabId);
          if (!mainId || params?.frameId !== mainId) return;
          this.#emit(tabId, "spa_navigated", params);
        } else if (method === "Page.domContentEventFired") {
          this.#emit(tabId, "dom_content_loaded", params);
        } else if (method === "Page.loadEventFired") {
          this.#emit(tabId, "load_completed", params);
        } else if (
          method === "Page.frameNavigated" &&
          params?.type === "BackForwardCacheRestore" &&
          !params?.frame?.parentId
        ) {
          this.#emit(tabId, "spa_navigated", params);
        }
      });
    }
  }

  #emit(tabId, kind, detail) {
    for (const fn of [...this.listeners]) {
      try {
        fn(tabId, kind, detail);
      } catch {
        // Ignore listener error
      }
    }
  }

  async runAndWait(tabId, actionFn, opts = {}) {
    const signal = opts.signal || null;
    if (signal?.aborted) {
      throw toAbortError(signal.reason, "Aborted");
    }

    const mode = opts.wait || "auto";
    if (mode === "none") {
      const result = await actionFn();
      if (signal?.aborted) {
        throw toAbortError(signal.reason, "Aborted");
      }
      return { actionResult: result, navigation: { navigated: false, mode: "none" } };
    }

    const classificationMs = opts.classificationMs ?? 250;
    const timeoutMs = opts.timeoutMs ?? 10000;

    let started = false;
    let spaDone = false;
    let domDone = false;
    let loadDone = false;
    let navErrored = false;
    let errorDetail = null;
    let tabRemoved = false;
    let notify = null;

    const handler = (evTabId, kind, detail) => {
      if (evTabId !== tabId) return;
      if (kind === "nav_started") started = true;
      else if (kind === "spa_navigated") spaDone = true;
      else if (kind === "dom_content_loaded") domDone = true;
      else if (kind === "load_completed") loadDone = true;
      else if (kind === "nav_errored") {
        navErrored = true;
        errorDetail = detail?.error || "Navigation error";
      } else if (kind === "tab_removed") {
        tabRemoved = true;
      }
      if (notify) notify();
    };
    this.listeners.add(handler);

    const waitUntilOrTimeout = (isDoneFn, ms) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(toAbortError(signal.reason, "Aborted"));
          return;
        }
        if (isDoneFn()) {
          resolve();
          return;
        }
        let timer = null;
        let onAbort = null;
        const cleanup = () => {
          if (timer != null) {
            this.timers.clearTimeout(timer);
            timer = null;
          }
          notify = null;
          if (signal && onAbort) {
            signal.removeEventListener("abort", onAbort);
            onAbort = null;
          }
        };
        if (signal) {
          onAbort = () => {
            cleanup();
            reject(toAbortError(signal.reason, "Aborted"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
        timer = this.timers.setTimeout(() => {
          cleanup();
          resolve();
        }, Math.max(0, Number(ms) || 0));
        notify = () => {
          if (isDoneFn()) {
            cleanup();
            resolve();
          }
        };
      });

    let actionResult;
    try {
      actionResult = await actionFn();
      if (signal?.aborted) {
        throw toAbortError(signal.reason, "Aborted");
      }

      if (spaDone) {
        return { actionResult, navigation: { navigated: true, kind: "spa" } };
      }

      // Phase 1: fast navigation classification window.
      const phase1Done = () => started || spaDone || domDone || loadDone || navErrored || tabRemoved;
      if (!phase1Done()) {
        await waitUntilOrTimeout(phase1Done, classificationMs);
      }

      if (spaDone) {
        return { actionResult, navigation: { navigated: true, kind: "spa" } };
      }
      if (!phase1Done()) {
        return { actionResult, navigation: { navigated: false } };
      }

      // Phase 2: Wait for DOMContentLoaded (or load if requested), or early error/removal.
      const isReady = () =>
        (mode === "load" ? loadDone : domDone || loadDone) || spaDone || navErrored || tabRemoved;
      if (!isReady()) {
        await waitUntilOrTimeout(isReady, timeoutMs);
      }

      const completed = (mode === "load" ? loadDone : domDone || loadDone) || spaDone;
      return {
        actionResult,
        navigation: {
          navigated: true,
          kind: mode === "load" ? "load" : "domcontentloaded",
          completed,
          ...(navErrored ? { errored: true, error: errorDetail } : {}),
          ...(tabRemoved ? { tabRemoved: true } : {}),
        },
      };
    } finally {
      notify = null;
      this.listeners.delete(handler);
    }
  }

  async #collapsedGroupSuffix(tabId) {
    const groupId = await getCollapsedGroupId(this.chromeApi, tabId, { timers: this.timers });
    if (groupId != null) {
      return ` (tab ${tabId} is inside collapsed group ${groupId} and may be frozen by Chrome — expand it with cdpbridge_tabs(action='group', groupId=${groupId}, collapsed=false))`;
    }
    return "";
  }

  async #assertTabExists(tabId, { signal = null, timeoutMs = null } = {}) {
    const getTab = this.chromeApi?.tabs?.get;
    if (typeof getTab !== "function") return null;
    const callPromise = Promise.resolve(getTab.call(this.chromeApi.tabs, tabId)).catch((err) => {
      if (err?.name === "AbortError") throw err;
      return null;
    });
    const tab = await awaitWithSignalAndTimeout(callPromise, {
      signal,
      timeoutMs: timeoutMs != null ? Math.max(1, timeoutMs) : null,
      timeoutMessage: WAIT_EXEC_TIMEOUT_SENTINEL,
      timers: this.timers,
    });
    if (!tab) {
      throw new Error(`Tab ${tabId} no longer exists`);
    }
    return tab;
  }

  async waitForDomQuiet(tabId, { quietMs = 80, maxMs = 750, signal } = {}) {
    if (signal?.aborted) {
      throw toAbortError(signal.reason, "Aborted");
    }
    const start = Date.now();
    const budgetMs = Math.max(0, Number(maxMs) || 0);
    const deadline = start + budgetMs;
    const safeQuietMs = Math.max(10, Number(quietMs) || 80);
    let lastCount = null;
    let quietStart = null;

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw toAbortError(signal.reason, "Aborted");
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      let failed = false;
      let res = null;
      try {
        res = await awaitWithSignalAndTimeout(
          () =>
            this.chromeApi?.scripting?.executeScript?.({
              target: { tabId },
              args: [safeQuietMs, remaining],
              func: (qMs, mMs) =>
                new Promise((resolve) => {
                  const countNodes = () =>
                    document.body ? document.body.getElementsByTagName("*").length : 0;
                  // Background tabs clamp renderer setTimeout to >=1000ms; fall back to SW polling.
                  if (
                    typeof MutationObserver !== "function" ||
                    !document.documentElement ||
                    document.hidden === true
                  ) {
                    resolve(countNodes());
                    return;
                  }
                  let finished = false;
                  let quietTimer = null;
                  let capTimer = null;
                  let observer = null;
                  const finish = (quiet) => {
                    if (finished) return;
                    finished = true;
                    if (quietTimer != null) clearTimeout(quietTimer);
                    if (capTimer != null) clearTimeout(capTimer);
                    try {
                      observer?.disconnect();
                    } catch {
                      // Ignore
                    }
                    resolve({ quiet, elementCount: countNodes() });
                  };
                  const bump = () => {
                    if (quietTimer != null) clearTimeout(quietTimer);
                    quietTimer = setTimeout(() => finish(true), qMs);
                  };
                  const isOverlayOnlyMutation = (rec) => {
                    if (rec.target?.id === "cdpbridge-overlay-host") return true;
                    if (rec.type === "childList") {
                      const total = rec.addedNodes.length + rec.removedNodes.length;
                      if (total > 0) {
                        for (const n of rec.addedNodes) {
                          if (n?.id !== "cdpbridge-overlay-host") return false;
                        }
                        for (const n of rec.removedNodes) {
                          if (n?.id !== "cdpbridge-overlay-host") return false;
                        }
                        return true;
                      }
                    }
                    return false;
                  };
                  try {
                    observer = new MutationObserver((records) => {
                      if (records.some((r) => !isOverlayOnlyMutation(r))) {
                        bump();
                      }
                    });
                    observer.observe(document.documentElement, {
                      childList: true,
                      subtree: true,
                      attributes: true,
                      characterData: true,
                    });
                  } catch {
                    resolve(countNodes());
                    return;
                  }
                  const innerCap = mMs > 50 ? mMs - 30 : Math.max(1, mMs);
                  capTimer = setTimeout(() => finish(false), innerCap);
                  bump();
                }),
            }),
          {
            signal,
            timeoutMs: Math.max(1, remaining),
            timeoutMessage: WAIT_EXEC_TIMEOUT_SENTINEL,
            timers: this.timers,
            ...(this.cdp ? { dialogGuard: { cdp: this.cdp, tabId } } : {}),
          }
        );
      } catch (err) {
        if (err?.name === "AbortError" || err?.nonRetryable) throw err;
        if (err?.message === WAIT_EXEC_TIMEOUT_SENTINEL) {
          return { quiet: false, elapsedMs: Date.now() - start, elementCount: lastCount };
        }
        failed = true;
      }

      if (signal?.aborted) {
        throw toAbortError(signal.reason, "Aborted");
      }

      const raw = res?.[0]?.result;
      if (!failed && !res?.[0]?.error && raw && typeof raw === "object" && typeof raw.quiet === "boolean") {
        return {
          quiet: raw.quiet,
          elapsedMs: Date.now() - start,
          elementCount: typeof raw.elementCount === "number" ? raw.elementCount : lastCount,
        };
      }

      if (failed || !res || res[0]?.error || typeof raw !== "number") {
        const left = deadline - Date.now();
        if (left <= 0) break;
        await this.#assertTabExists(tabId, { signal, timeoutMs: left }).catch((err) => {
          if (err?.message === WAIT_EXEC_TIMEOUT_SENTINEL) return null;
          throw err;
        });
        lastCount = null;
        quietStart = null;
      } else {
        const count = raw;
        if (count !== lastCount) {
          lastCount = count;
          quietStart = Date.now();
        } else if (quietStart !== null && Date.now() - quietStart >= safeQuietMs) {
          return { quiet: true, elapsedMs: Date.now() - start, elementCount: count };
        }
      }

      const sleepMs = Math.min(25, Math.max(0, deadline - Date.now()));
      if (sleepMs <= 0) break;
      await sleepWithSignal(sleepMs, signal, this.timers);
    }
    return { quiet: false, elapsedMs: Date.now() - start, elementCount: lastCount };
  }

  async #queryFrameWait(tabId, frameId, queryArgs, { signal = null, deadline = null } = {}) {
    const remainingMs = (fallbackMs = 20000) =>
      deadline != null ? Math.max(1, deadline - Date.now()) : fallbackMs;

    const runQuery = async () => {
      const attempt = () =>
        awaitWithSignalAndTimeout(
          () =>
            this.chromeApi.scripting.executeScript({
              target: { tabId, frameIds: [frameId] },
              args: [queryArgs],
              func: (args) => {
                if (!globalThis.__cdpbridgeDomEngine) {
                  return { __cdpbridgeMissingDomEngine: true };
                }
                return globalThis.__cdpbridgeDomEngine.queryWait(args);
              },
            }),
          {
            signal,
            timeoutMs: remainingMs(),
            timeoutMessage: WAIT_EXEC_TIMEOUT_SENTINEL,
            timers: this.timers,
            frozenTab: {
              chromeApi: this.chromeApi,
              tabId,
              label: "DOM wait",
            },
            ...(this.cdp ? { dialogGuard: { cdp: this.cdp, tabId } } : {}),
          }
        );

      try {
        return await attempt();
      } catch (err) {
        if (
          err?.frozenOrDiscarded &&
          err?.tabState === "frozen" &&
          !signal?.aborted &&
          typeof this.cdp?.ensureTabLive === "function" &&
          (deadline == null || deadline - Date.now() > 100)
        ) {
          let woke = false;
          try {
            await this.cdp.ensureTabLive(tabId, { signal, forceWake: true });
            woke = true;
          } catch (wakeErr) {
            if (wakeErr?.name === "AbortError" || signal?.aborted) throw wakeErr;
          }
          if (woke) {
            return await attempt();
          }
        }
        throw err;
      }
    };

    let res;
    try {
      res = await runQuery();
    } catch (err) {
      if (err?.name === "AbortError" || err?.nonRetryable) throw err;
      if (err?.message === WAIT_EXEC_TIMEOUT_SENTINEL) {
        return { matched: false, reason: "DOM wait script timed out", timedOut: true };
      }
      if (deadline == null || Date.now() < deadline) {
        await this.#assertTabExists(tabId, {
          signal,
          timeoutMs: remainingMs(1000),
        }).catch((e) => {
          if (e?.message === WAIT_EXEC_TIMEOUT_SENTINEL) return null;
          throw e;
        });
      }
      return { matched: false, reason: err?.message || String(err) };
    }

    if (res?.[0]?.result?.__cdpbridgeMissingDomEngine) {
      if (typeof this.ensureDomEngine === "function") {
        if (deadline != null && Date.now() >= deadline) {
          return { matched: false, reason: "DOM wait deadline exceeded before injection", timedOut: true };
        }
        try {
          await this.ensureDomEngine(tabId, [frameId], {
            signal,
            timeoutMs: remainingMs(),
          });
          if (deadline != null && Date.now() >= deadline) {
            return { matched: false, reason: "DOM wait deadline exceeded after injection", timedOut: true };
          }
          res = await awaitWithSignalAndTimeout(
            () =>
              this.chromeApi.scripting.executeScript({
                target: { tabId, frameIds: [frameId] },
                args: [queryArgs],
                func: (args) => {
                  if (!globalThis.__cdpbridgeDomEngine) {
                    return { matched: false, reason: "dom-engine not ready yet" };
                  }
                  return globalThis.__cdpbridgeDomEngine.queryWait(args);
                },
              }),
            {
              signal,
              timeoutMs: remainingMs(),
              timeoutMessage: WAIT_EXEC_TIMEOUT_SENTINEL,
              timers: this.timers,
              frozenTab: {
                chromeApi: this.chromeApi,
                tabId,
                label: "DOM wait",
              },
              ...(this.cdp ? { dialogGuard: { cdp: this.cdp, tabId } } : {}),
            }
          );
        } catch (err) {
          if (err?.name === "AbortError" || err?.nonRetryable) throw err;
          if (err?.message === WAIT_EXEC_TIMEOUT_SENTINEL || String(err?.message || "").includes("timed out")) {
            return { matched: false, reason: err?.message || "DOM wait timed out", timedOut: true };
          }
          if (deadline == null || Date.now() < deadline) {
            await this.#assertTabExists(tabId, {
              signal,
              timeoutMs: remainingMs(1000),
            }).catch((e) => {
              if (e?.message === WAIT_EXEC_TIMEOUT_SENTINEL) return null;
              throw e;
            });
          }
          return { matched: false, reason: err?.message || String(err) };
        }
      } else {
        return { matched: false, reason: "dom-engine not ready yet" };
      }
    }

    if (res?.[0]?.error) {
      return { matched: false, reason: res[0].error.message || String(res[0].error) };
    }
    const state = res?.[0]?.result;
    if (state?.fatalError) {
      throw new Error(state.fatalError);
    }
    return state || { matched: false, reason: "dom-engine returned empty state" };
  }

  async waitForCondition(tabId, opts = {}, { signal } = {}) {
    if (signal?.aborted) {
      throw toAbortError(signal.reason, "Aborted");
    }

    const hasText = Boolean(opts.text);
    const hasTextGone = Boolean(opts.textGone);
    const hasSelector = Boolean(opts.selector);
    const hasUrl = Boolean(opts.url);
    const hasQuiet = opts.quiet === true;
    const hasMs = opts.ms != null;

    if (!hasText && !hasTextGone && !hasSelector && !hasUrl && !hasQuiet && !hasMs) {
      throw new Error(
        "cdpbridge_wait requires at least one of: text, textGone, selector, url, quiet, or ms"
      );
    }

    let clampedMs = 0;
    if (hasMs) {
      const numMs = Number(opts.ms);
      if (typeof opts.ms === "boolean" || !Number.isFinite(numMs)) {
        throw new Error(`cdpbridge_wait 'ms' must be a finite number (got ${opts.ms})`);
      }
      clampedMs = Math.max(0, Math.min(30000, Math.trunc(numMs)));
    }

    if (hasMs && !hasText && !hasTextGone && !hasSelector && !hasUrl && !hasQuiet) {
      const start = Date.now();
      if (clampedMs > 0) {
        await sleepWithSignal(clampedMs, signal, this.timers);
      }
      return { ok: true, waitedMs: Date.now() - start };
    }

    const timeoutMs = clampFiniteInt(opts.timeoutMs, 10000, 1, 300000);
    if (hasQuiet && !hasText && !hasTextGone && !hasSelector && !hasUrl) {
      const start = Date.now();
      const quietRes = await this.waitForDomQuiet(tabId, {
        quietMs: 80,
        maxMs: Math.min(timeoutMs, 1500),
        signal,
      });
      if (hasMs && clampedMs > 0) {
        const remaining = Math.max(0, start + timeoutMs - Date.now());
        const settleMs = Math.min(clampedMs, remaining);
        if (settleMs > 0) {
          await sleepWithSignal(settleMs, signal, this.timers);
        }
      }
      return { ok: true, waitedMs: Date.now() - start, ...quietRes };
    }

    const parsedSelector = hasSelector ? parseFrameTarget(opts.selector) : { frameId: 0, target: null };
    const start = Date.now();
    const deadline = start + timeoutMs;
    let lastReason = "Condition not met";

    try {
      await this.#assertTabExists(tabId, { signal, timeoutMs });
    } catch (err) {
      if (err?.message === WAIT_EXEC_TIMEOUT_SENTINEL) {
        throw new Error(`cdpbridge_wait timed out after ${timeoutMs}ms: tab lookup timed out`);
      }
      throw err;
    }

    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw toAbortError(signal.reason, "Aborted");
      }

      let matchedUrl = null;
      if (hasUrl) {
        const leftForTab = deadline - Date.now();
        if (leftForTab <= 0) break;
        let tab;
        try {
          tab = await this.#assertTabExists(tabId, { signal, timeoutMs: leftForTab });
        } catch (err) {
          if (err?.message === WAIT_EXEC_TIMEOUT_SENTINEL) {
            lastReason = `Waiting for URL matching "${opts.url}" (tab check timed out)`;
            break;
          }
          throw err;
        }
        const currentUrl = tab?.url || "";
        if (!matchesUrlPattern(currentUrl, opts.url)) {
          lastReason = `Waiting for URL matching "${opts.url}" (current: ${currentUrl})`;
          const sleepMs = Math.min(80, Math.max(0, deadline - Date.now()));
          if (sleepMs <= 0) break;
          await sleepWithSignal(sleepMs, signal, this.timers);
          continue;
        }
        matchedUrl = currentUrl;
      }

      let domMatched = true;
      if (hasText || hasTextGone || hasSelector) {
        if (Date.now() >= deadline) {
          domMatched = false;
          break;
        }
        if (parsedSelector.frameId === 0) {
          const state = await this.#queryFrameWait(
            tabId,
            0,
            {
              text: opts.text,
              textGone: opts.textGone,
              selector: parsedSelector.target,
            },
            { signal, deadline }
          );
          if (!state?.matched) {
            domMatched = false;
            lastReason = state?.reason || lastReason;
            if (state?.timedOut) break;
          }
        } else {
          if (hasText || hasTextGone) {
            const textState = await this.#queryFrameWait(
              tabId,
              0,
              {
                text: opts.text,
                textGone: opts.textGone,
              },
              { signal, deadline }
            );
            if (!textState?.matched) {
              domMatched = false;
              lastReason = textState?.reason || lastReason;
              if (textState?.timedOut) break;
            }
          }
          if (domMatched && hasSelector) {
            if (Date.now() >= deadline) {
              domMatched = false;
              break;
            }
            const selState = await this.#queryFrameWait(
              tabId,
              parsedSelector.frameId,
              {
                selector: parsedSelector.target,
              },
              { signal, deadline }
            );
            if (!selState?.matched) {
              domMatched = false;
              lastReason = selState?.reason || lastReason;
              if (selState?.timedOut) break;
            }
          }
        }
      }

      if (domMatched) {
        let quietVal;
        if (hasQuiet) {
          const remaining = Math.max(0, deadline - Date.now());
          if (remaining <= 0) {
            quietVal = false;
          } else {
            const quietRes = await this.waitForDomQuiet(tabId, {
              quietMs: 80,
              maxMs: Math.min(remaining, 1500),
              signal,
            });
            quietVal = quietRes.quiet;
          }
        }
        if (hasMs && clampedMs > 0) {
          const remaining = Math.max(0, deadline - Date.now());
          const settleMs = Math.min(clampedMs, remaining);
          if (settleMs > 0) {
            await sleepWithSignal(settleMs, signal, this.timers);
          }
        }
        return {
          ok: true,
          ...(matchedUrl != null ? { url: matchedUrl } : {}),
          ...(hasQuiet ? { quiet: quietVal } : {}),
          waitedMs: Date.now() - start,
        };
      }

      const sleepMs = Math.min(80, Math.max(0, deadline - Date.now()));
      if (sleepMs <= 0) break;
      await sleepWithSignal(sleepMs, signal, this.timers);
    }

    const suffix = await this.#collapsedGroupSuffix(tabId);
    throw new Error(`cdpbridge_wait timed out after ${timeoutMs}ms: ${lastReason}${suffix}`);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.#onBeforeNavigate) {
      this.chromeApi?.webNavigation?.onBeforeNavigate?.removeListener?.(this.#onBeforeNavigate);
      this.#onBeforeNavigate = null;
    }
    if (this.#onDOMContentLoaded) {
      this.chromeApi?.webNavigation?.onDOMContentLoaded?.removeListener?.(this.#onDOMContentLoaded);
      this.#onDOMContentLoaded = null;
    }
    if (this.#onCompleted) {
      this.chromeApi?.webNavigation?.onCompleted?.removeListener?.(this.#onCompleted);
      this.#onCompleted = null;
    }
    if (this.#onHistoryStateUpdated) {
      this.chromeApi?.webNavigation?.onHistoryStateUpdated?.removeListener?.(
        this.#onHistoryStateUpdated
      );
      this.#onHistoryStateUpdated = null;
    }
    if (this.#onReferenceFragmentUpdated) {
      this.chromeApi?.webNavigation?.onReferenceFragmentUpdated?.removeListener?.(
        this.#onReferenceFragmentUpdated
      );
      this.#onReferenceFragmentUpdated = null;
    }
    if (this.#onErrorOccurred) {
      this.chromeApi?.webNavigation?.onErrorOccurred?.removeListener?.(this.#onErrorOccurred);
      this.#onErrorOccurred = null;
    }
    if (this.#onTabRemoved) {
      this.chromeApi?.tabs?.onRemoved?.removeListener?.(this.#onTabRemoved);
      this.#onTabRemoved = null;
    }
    this.#unsubCdpEvent?.();
    this.#unsubCdpEvent = null;
    this.listeners.clear();
  }
}
