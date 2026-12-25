/**
 * Shared async, timeout, clamping, and retry helpers.
 */

export function sleep(ms, timers = globalThis) {
  return new Promise((resolve) => timers.setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export function withTimeout(promise, ms, message = "Operation timed out", timers = globalThis) {
  let timer = null;
  const timeoutMs = Math.max(0, Number(ms) || 0);
  const timeoutPromise = new Promise((_, reject) => {
    timer = timers.setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer != null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  });
}

export function makeAbortError(message = "Operation aborted") {
  const err = new Error(message || "Operation aborted");
  err.name = "AbortError";
  return err;
}

export function toAbortError(reason, fallback = "Operation aborted") {
  if (reason instanceof Error) {
    if (reason.name !== "AbortError") reason.name = "AbortError";
    return reason;
  }
  const msg = typeof reason === "string" && reason ? reason : fallback;
  return makeAbortError(msg);
}

export function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw toAbortError(signal.reason);
}

export function raceWithTimeout(promise, ms, timers = globalThis) {
  let timer = null;
  const timeoutMs = Math.max(0, Number(ms) || 0);
  const target = Promise.resolve(promise);
  target.catch(() => {});
  const timeoutPromise = new Promise((resolve) => {
    timer = timers.setTimeout(resolve, timeoutMs);
  });
  return Promise.race([target, timeoutPromise]).finally(() => {
    if (timer != null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  });
}

export function raceWithTimeoutResult(promise, ms, timers = globalThis) {
  let timer = null;
  const timeoutMs = Math.max(0, Number(ms) || 0);
  const target = Promise.resolve(promise).then((value) => ({ timedOut: false, value }));
  const timeoutPromise = new Promise((resolve) => {
    timer = timers.setTimeout(() => resolve({ timedOut: true, value: undefined }), timeoutMs);
  });
  const raced = Promise.race([target, timeoutPromise]).finally(() => {
    if (timer != null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  });
  target.catch(() => {});
  return raced;
}

export const FROZEN_TAB_CHECK_MS = 2000;

export async function checkTabFrozenOrDiscarded(
  chromeApi,
  tabId,
  { timers = globalThis, label = "Operation" } = {}
) {
  if (tabId == null || typeof chromeApi?.tabs?.get !== "function") return null;
  const tab = await Promise.resolve(chromeApi.tabs.get(tabId)).catch(() => null);
  if (!tab || (tab.frozen !== true && tab.discarded !== true)) return null;
  const collapsedGroupId = await getCollapsedGroupId(chromeApi, tabId, { timers, tab });
  const groupHint =
    collapsedGroupId != null
      ? ` (inside collapsed group ${collapsedGroupId} — expand it with cdpbridge_tabs(action='group', groupId=${collapsedGroupId}, collapsed=false))`
      : "";
  const stateLabel = tab.discarded === true ? "discarded" : "frozen";
  const err = new Error(`${label} aborted early: tab ${tabId} is ${stateLabel}${groupHint}`);
  err.nonRetryable = true;
  err.frozenOrDiscarded = true;
  err.tabState = stateLabel;
  return err;
}

export function makeDialogBlockedError(dialog) {
  const type = dialog?.type || "alert";
  const message = dialog?.message || "";
  const err = new Error(
    `Blocked by open JavaScript ${type} dialog ("${message}"). Handle it with cdpbridge_diagnostics(action="dialog_handle", accept=true/false).`
  );
  err.nonRetryable = true;
  err.blockedByDialog = true;
  err.dialog = {
    open: true,
    type,
    message,
    ...(dialog?.defaultPrompt ? { defaultPrompt: dialog.defaultPrompt } : {}),
    ...(dialog?.url ? { url: dialog.url } : {}),
  };
  return err;
}

export function awaitWithSignalAndTimeout(
  promiseOrFactory,
  {
    signal = null,
    timeoutMs = null,
    timeoutMessage = "Operation timed out",
    timers = globalThis,
    frozenTab = null,
    dialogGuard = null,
  } = {}
) {
  throwIfAborted(signal);
  if (dialogGuard?.cdp && dialogGuard.tabId != null) {
    const existingDialog = dialogGuard.cdp.getDialogStatus?.(dialogGuard.tabId);
    if (existingDialog?.open) {
      return Promise.reject(makeDialogBlockedError(existingDialog));
    }
  }
  const target =
    typeof promiseOrFactory === "function"
      ? Promise.resolve().then(() => promiseOrFactory())
      : Promise.resolve(promiseOrFactory);
  const racers = [target];
  let settled = false;
  let timer = null;
  let frozenTimer = null;
  let onAbort = null;
  let unsubDialog = null;

  if (timeoutMs != null) {
    const clampedMs = Math.max(0, Number(timeoutMs) || 0);
    racers.push(
      new Promise((_, reject) => {
        timer = timers.setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(timeoutMessage));
        }, clampedMs);
      })
    );
  }

  if (
    frozenTab &&
    frozenTab.tabId != null &&
    typeof frozenTab.chromeApi?.tabs?.get === "function"
  ) {
    const checkDelayMs = Math.max(1, Number(frozenTab.delayMs) || FROZEN_TAB_CHECK_MS);
    if (timeoutMs == null || Number(timeoutMs) > checkDelayMs) {
      racers.push(
        new Promise((_, reject) => {
          frozenTimer = timers.setTimeout(async () => {
            frozenTimer = null;
            if (settled) return;
            const earlyErr = await checkTabFrozenOrDiscarded(
              frozenTab.chromeApi,
              frozenTab.tabId,
              {
                timers,
                label: frozenTab.label || "Operation",
              }
            );
            if (settled || !earlyErr) return;
            settled = true;
            reject(earlyErr);
          }, checkDelayMs);
        })
      );
    }
  }

  if (
    dialogGuard?.cdp &&
    dialogGuard.tabId != null &&
    typeof dialogGuard.cdp.onEvent === "function"
  ) {
    racers.push(
      new Promise((_, reject) => {
        unsubDialog = dialogGuard.cdp.onEvent((evTabId, method, params) => {
          if (settled || evTabId !== dialogGuard.tabId || method !== "Page.javascriptDialogOpening") {
            return;
          }
          settled = true;
          reject(
            makeDialogBlockedError({
              open: true,
              type: params?.type || "alert",
              message: params?.message || "",
              defaultPrompt: params?.defaultPrompt || "",
              url: params?.url || "",
            })
          );
        });
      })
    );
  }

  if (signal) {
    racers.push(
      new Promise((_, reject) => {
        onAbort = () => {
          if (settled) return;
          settled = true;
          reject(toAbortError(signal.reason));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      })
    );
  }

  const raced = Promise.race(racers).finally(() => {
    settled = true;
    if (timer != null) {
      timers.clearTimeout(timer);
      timer = null;
    }
    if (frozenTimer != null) {
      timers.clearTimeout(frozenTimer);
      frozenTimer = null;
    }
    if (unsubDialog) {
      unsubDialog();
      unsubDialog = null;
    }
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
      onAbort = null;
    }
  });
  target.catch(() => {});
  return raced;
}

export function clampFiniteInt(value, fallback, min = -Infinity, max = Infinity) {
  if (value === null || value === undefined || typeof value === "boolean") {
    return fallback;
  }
  if (typeof value === "string" && value.trim() === "") {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  const truncated = Math.trunc(num);
  return Math.min(max, Math.max(min, truncated));
}

export async function retryOnTabDrag(
  fn,
  delays = [0, 100, 200, 400, 800],
  timers = globalThis
) {
  if (!Array.isArray(delays) || delays.length === 0) {
    return await fn();
  }
  let lastErr;
  for (const d of delays) {
    if (d > 0) await sleep(d, timers);
    try {
      return await fn();
    } catch (err) {
      if (!String(err?.message || err).includes("user may be dragging a tab")) {
        throw err;
      }
      lastErr = err;
    }
  }
  throw lastErr;
}

export async function getCollapsedGroupId(
  chromeApi,
  tabId,
  { timers = globalThis, timeoutMs = 500, tab = null } = {}
) {
  try {
    const resolvedTab =
      tab ??
      (await raceWithTimeout(
        Promise.resolve(chromeApi?.tabs?.get?.(tabId)).catch(() => null),
        timeoutMs,
        timers
      ));
    if (resolvedTab?.groupId != null && resolvedTab.groupId !== -1) {
      const group = await raceWithTimeout(
        Promise.resolve(chromeApi?.tabGroups?.get?.(resolvedTab.groupId)).catch(() => null),
        timeoutMs,
        timers
      );
      if (group?.collapsed === true) {
        return resolvedTab.groupId;
      }
    }
  } catch {
    // Ignore diagnostic lookup errors
  }
  return null;
}
