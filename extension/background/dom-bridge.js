/**
 * Content-script DOM engine RPC bridge, lazy injection, and iframe coordinate translation.
 */

import {
  awaitWithSignalAndTimeout,
  getCollapsedGroupId,
  throwIfAborted,
} from "./shared/async-utils.js";

export const DOM_ENGINE_FILES = [
  "content/dom-shared.js",
  "content/dom-a11y.js",
  "content/dom-selectors.js",
  "content/dom-engine.js",
];

export const DOM_EXEC_TIMEOUT_MS = 20_000;
const DOM_EXEC_TIMEOUT_SENTINEL = "__CDPBRIDGE_DOM_EXEC_TIMEOUT__";

export function parseFrameTarget(target) {
  if (typeof target === "string") {
    const m = /^f(\d+)_(ref_\d+)$/.exec(target);
    if (m) {
      return { frameId: Number(m[1]), target: m[2], rawTarget: target };
    }
  }
  return { frameId: 0, target, rawTarget: target };
}

export function throwDomError(res, fallbackMsg = "DOM operation failed") {
  const diag = res?.diagnostics ? `\nDiagnostics: ${JSON.stringify(res.diagnostics)}` : "";
  throw new Error(`${res?.error || fallbackMsg}${diag}`);
}

export function createDomBridge({
  chromeApi = globalThis.chrome,
  timers = globalThis,
  cdp = null,
  execTimeoutMs = DOM_EXEC_TIMEOUT_MS,
} = {}) {
  async function formatExecTimeoutError(tabId, detail, usedTimeoutMs = execTimeoutMs) {
    const collapsedGroupId = await getCollapsedGroupId(chromeApi, tabId, { timers });
    if (collapsedGroupId != null) {
      return `DOM script execution timed out after ${usedTimeoutMs}ms on tab ${tabId} (${detail}; tab is inside collapsed group ${collapsedGroupId} and may be frozen by Chrome — expand it with cdpbridge_tabs(action='group', groupId=${collapsedGroupId}, collapsed=false))`;
    }
    return `DOM script execution timed out after ${usedTimeoutMs}ms on tab ${tabId} (${detail}; renderer may be frozen or unresponsive)`;
  }

  async function runExecWithTimeout(
    tabId,
    detail,
    promiseFn,
    { signal = null, timeoutMs = execTimeoutMs } = {}
  ) {
    throwIfAborted(signal);
    const effectiveTimeoutMs = Math.max(1, Number(timeoutMs) || execTimeoutMs);
    const deadline = Date.now() + effectiveTimeoutMs;
    const invoke = (budgetMs) =>
      awaitWithSignalAndTimeout(promiseFn, {
        signal,
        timeoutMs: budgetMs,
        timeoutMessage: DOM_EXEC_TIMEOUT_SENTINEL,
        timers,
        frozenTab: {
          chromeApi,
          tabId,
          label: `DOM "${detail}"`,
        },
        ...(cdp ? { dialogGuard: { cdp, tabId } } : {}),
      });
    try {
      try {
        return await invoke(effectiveTimeoutMs);
      } catch (err) {
        if (
          err?.frozenOrDiscarded &&
          err?.tabState === "frozen" &&
          !signal?.aborted &&
          typeof cdp?.ensureTabLive === "function"
        ) {
          const remaining = deadline - Date.now();
          if (remaining > 100) {
            let woke = false;
            try {
              await cdp.ensureTabLive(tabId, { signal, forceWake: true });
              woke = true;
            } catch (wakeErr) {
              if (wakeErr?.name === "AbortError" || signal?.aborted) throw wakeErr;
            }
            if (woke) {
              const retryBudget = Math.max(1, deadline - Date.now());
              return await invoke(retryBudget);
            }
          }
        }
        throw err;
      }
    } catch (err) {
      if (err?.message === DOM_EXEC_TIMEOUT_SENTINEL) {
        throw new Error(await formatExecTimeoutError(tabId, detail, effectiveTimeoutMs));
      }
      throw err;
    }
  }

  async function executeScriptBounded(
    tabId,
    scriptOptions,
    { detail = "executeScript", signal = null, timeoutMs = execTimeoutMs } = {}
  ) {
    return await runExecWithTimeout(
      tabId,
      detail,
      () => chromeApi.scripting.executeScript(scriptOptions),
      { signal, timeoutMs }
    );
  }

  async function ensureDomEngine(tabId, frameIds = [0], opts = {}) {
    const ids = Array.isArray(frameIds) ? frameIds.filter((id) => Number.isInteger(id)) : [0];
    if (ids.length === 0) return;
    await runExecWithTimeout(
      tabId,
      "ensureDomEngine",
      () =>
        chromeApi.scripting.executeScript({
          target: { tabId, frameIds: ids },
          files: DOM_ENGINE_FILES,
          injectImmediately: true,
        }),
      opts
    );
  }

  async function callDomEngine(tabId, method, args = [], frameId = 0, opts = {}) {
    const invokeOnce = () =>
      runExecWithTimeout(
        tabId,
        method,
        () =>
          chromeApi.scripting.executeScript({
            target: { tabId, frameIds: [frameId] },
            args: [method, args],
            func: async (m, a) => {
              const eng = globalThis.__cdpbridgeDomEngine;
              if (!eng) {
                return { __cdpbridgeMissingDomEngine: true };
              }
              if (typeof eng[m] !== "function") {
                throw new Error(`DOM engine method '${m}' unavailable`);
              }
              return await eng[m](...a);
            },
          }),
        opts
      );

    let res = await invokeOnce();
    if (!res || res.length === 0) {
      throw new Error(`No response from DOM engine '${method}' on tab ${tabId}`);
    }
    if (res[0].error) {
      throw new Error(res[0].error.message || String(res[0].error));
    }

    if (res[0].result?.__cdpbridgeMissingDomEngine) {
      await ensureDomEngine(tabId, [frameId], opts);
      res = await invokeOnce();
      if (!res || res.length === 0) {
        throw new Error(`No response from DOM engine '${method}' on tab ${tabId}`);
      }
      if (res[0].error) {
        throw new Error(res[0].error.message || String(res[0].error));
      }
      if (res[0].result?.__cdpbridgeMissingDomEngine) {
        throw new Error(`DOM engine failed to initialize in tab ${tabId} frame ${frameId}`);
      }
    }

    return res[0].result;
  }

  async function translateFramePoint(tabId, frameId, x, y, opts = {}) {
    if (!frameId || frameId === 0) return { x, y };
    const frames = await awaitWithSignalAndTimeout(
      Promise.resolve(chromeApi?.webNavigation?.getAllFrames?.({ tabId })).catch(() => null),
      { signal: opts.signal || null }
    );
    const frameInfo = frames?.find((f) => f.frameId === frameId);
    if (!frameInfo) {
      throw new Error(`Child frame ${frameId} no longer exists in tab ${tabId}`);
    }
    if (frameInfo.parentFrameId !== 0) {
      throw new Error(
        `Nested iframe (frameId=${frameId}, parent=${frameInfo.parentFrameId}) coordinate translation is not supported; pass explicit (x, y) coordinates.`
      );
    }
    // Ask the addressed child first: frameElement identifies the exact owner even
    // when siblings share a URL. Cross-origin children cannot expose their owner.
    let offset = await callDomEngine(tabId, "getIframeOffset", [], frameId, opts);
    if (offset === null) {
      // A redirect can make the committed URLs identical despite distinct iframe.src values.
      if (frames.some((f) => f.parentFrameId === 0 && f.frameId !== frameId && f.url === frameInfo.url)) {
        throw new Error(`Ambiguous iframe URL for frameId=${frameId}. Pass explicit (x, y) coordinates.`);
      }
      offset = await callDomEngine(tabId, "getIframeOffset", [frameInfo.url || ""], 0, opts);
    }
    if (!offset?.ok) {
      throw new Error(offset?.error || `Could not locate iframe bounds for frameId=${frameId}`);
    }
    return {
      x: Math.round((x + offset.left) * 100) / 100,
      y: Math.round((y + offset.top) * 100) / 100,
    };
  }

  async function resolveCoordinates(tabId, params, actionName, opts = {}) {
    throwIfAborted(opts.signal);
    if (Number.isFinite(params.x) && Number.isFinite(params.y)) {
      return { x: params.x, y: params.y, ref: null, frameId: 0 };
    }
    if (!params.target) {
      throw new Error(
        `${actionName} requires either 'target' or finite numeric ('x', 'y') coordinates.`
      );
    }
    const parsed = parseFrameTarget(params.target);
    const resolved = await callDomEngine(
      tabId,
      "resolveTarget",
      [
        parsed.target,
        {
          action: actionName,
          checkHitTarget: actionName === "click",
        },
      ],
      parsed.frameId,
      opts
    );
    if (!resolved?.ok) {
      throwDomError(resolved, "Target resolution failed");
    }
    const mapped = await translateFramePoint(
      tabId,
      parsed.frameId,
      resolved.x,
      resolved.y,
      opts
    );
    return {
      ...resolved,
      ref: parsed.frameId > 0 ? `f${parsed.frameId}_${resolved.ref}` : resolved.ref,
      x: mapped.x,
      y: mapped.y,
      frameId: parsed.frameId,
    };
  }

  return {
    ensureDomEngine,
    callDomEngine,
    executeScriptBounded,
    translateFramePoint,
    resolveCoordinates,
    throwDomError,
  };
}
