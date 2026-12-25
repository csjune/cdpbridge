/**
 * CDP screenshot & screencast capture controller with overlay coordination and compositor wake-up.
 */

import { throwIfAborted, toAbortError } from "../shared/async-utils.js";

export const MAX_SCREENSHOT_B64_CHARS = 1_200_000;
const COMPOSITOR_PROBE_QUALITY = 5;
const COMPOSITOR_PROBE_INTERVAL_MS = 1100;
const COMPOSITOR_PROBE_ATTEMPTS = 3;

export class ScreenshotController {
  #hiddenTabs = new Set();
  #hidePromises = new Map();

  constructor({
    cdp,
    overlayClient = null,
    settings = null,
    chromeApi = globalThis.chrome,
    timers = globalThis,
  }) {
    this.cdp = cdp;
    this.overlayClient = overlayClient;
    this.settings = settings;
    this.chromeApi = chromeApi;
    this.timers = timers;
    this.screenshotHideCount = new Map();
  }

  clearTab(tabId) {
    this.screenshotHideCount.delete(tabId);
    this.#hiddenTabs.delete(tabId);
    this.#hidePromises.delete(tabId);
  }

  async pulseCompositor(tabId) {
    try {
      const tab = await this.chromeApi.tabs.get(tabId);
      const win = await this.chromeApi.windows.get(tab.windowId);
      if (win?.state === "minimized") return false;
      await this.cdp.sendOnce(
        tabId,
        "Page.captureScreenshot",
        {
          format: "jpeg",
          quality: COMPOSITOR_PROBE_QUALITY,
          captureBeyondViewport: false,
          fromSurface: true,
        },
        1200
      );
      return true;
    } catch {
      return false;
    }
  }

  nudgeCompositor(tabId, isDone) {
    let cancelled = false;
    let activeTimer = null;
    let cancelResolve = null;

    const sleepCancellable = (ms) =>
      new Promise((resolve) => {
        if (cancelled || isDone()) {
          resolve();
          return;
        }
        cancelResolve = resolve;
        activeTimer = this.timers.setTimeout(() => {
          activeTimer = null;
          cancelResolve = null;
          resolve();
        }, ms);
      });

    const promise = (async () => {
      for (let i = 0; i < COMPOSITOR_PROBE_ATTEMPTS; i += 1) {
        await sleepCancellable(COMPOSITOR_PROBE_INTERVAL_MS);
        if (cancelled || isDone()) return;
        const tab = await Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null);
        if (cancelled || isDone() || !tab || (await this.cdp.isForegroundTab(tab))) return;
        await this.pulseCompositor(tabId);
      }
    })();

    return {
      promise,
      stop: () => {
        cancelled = true;
        if (activeTimer != null) {
          this.timers.clearTimeout(activeTimer);
          activeTimer = null;
        }
        cancelResolve?.();
        cancelResolve = null;
      },
    };
  }

  async captureScreencastFrame(tabId, { quality = 80, maxWidth, signal = null } = {}) {
    throwIfAborted(signal);
    await this.cdp.attach(tabId, { signal, wake: true });
    throwIfAborted(signal);
    await this.cdp.ensureFocusEmulation(tabId, { signal, skipFrozenProbe: true });
    throwIfAborted(signal);
    this.cdp.touchTabActivity(tabId);

    return await new Promise((resolve, reject) => {
      let settled = false;
      let unsubEvent = () => {};
      let unsubDetach = () => {};
      let onAbort = null;

      const cleanup = () => {
        this.timers.clearTimeout(timer);
        unsubEvent();
        unsubDetach();
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = null;
        }
      };

      const timer = this.timers.setTimeout(async () => {
        if (settled) return;
        settled = true;
        cleanup();
        await this.cdp.sendOnce(tabId, "Page.stopScreencast", {}, 2000).catch(() => {});
        reject(new Error("Timed out waiting for screencast frame"));
      }, 4000);

      if (signal) {
        onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          void this.cdp.sendOnce(tabId, "Page.stopScreencast", {}, 2000).catch(() => {});
          reject(toAbortError(signal.reason));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      unsubDetach = this.cdp.onDetachEvent
        ? this.cdp.onDetachEvent((evTabId, reason) => {
            if (settled || evTabId !== tabId) return;
            settled = true;
            cleanup();
            reject(
              new Error(`Debugger detached during screencast (${reason || "detached"})`)
            );
          })
        : () => {};

      unsubEvent = this.cdp.onEvent(async (evTabId, method, params) => {
        if (settled || evTabId !== tabId || method !== "Page.screencastFrame") return;
        settled = true;
        cleanup();
        const sessionId = params?.sessionId;
        const data = params?.data;
        await this.cdp.sendOnce(tabId, "Page.stopScreencast", {}, 2000).catch(() => {});
        if (typeof sessionId === "number") {
          await this.cdp
            .sendOnce(tabId, "Page.screencastFrameAck", { sessionId }, 2000)
            .catch(() => {});
        }
        if (data) {
          resolve(data);
        } else {
          reject(new Error("Empty screencast frame"));
        }
      });

      this.cdp
        .sendOnce(
          tabId,
          "Page.startScreencast",
          {
            format: "jpeg",
            quality,
            everyNthFrame: 1,
            ...(maxWidth ? { maxWidth, maxHeight: maxWidth * 2 } : {}),
          },
          4000,
          { signal }
        )
        .catch((err) => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        });
    });
  }

  async captureScreenshot(tabId, opts = {}, offscreenResizeFn = null) {
    const signal = opts.signal || null;
    throwIfAborted(signal);
    const format = opts.format || "jpeg";
    const qualityNum = Number(opts.quality);
    const quality = Number.isFinite(qualityNum)
      ? Math.max(0, Math.min(100, Math.round(qualityNum)))
      : 80;
    const fullPage = Boolean(opts.fullPage);
    const maxWidth = opts.maxWidth || null;
    const useScreencast = Boolean(opts.screencast) && !fullPage;

    const prevHide = this.screenshotHideCount.get(tabId) || 0;
    this.screenshotHideCount.set(tabId, prevHide + 1);

    let base64;
    let usedFormat = format;
    let done = false;
    let nudger = null;

    try {
      const hasKnownTabs = this.overlayClient?.knownTabs instanceof Set;
      const needsHide =
        Boolean(this.overlayClient) && (!hasKnownTabs || this.overlayClient.knownTabs.has(tabId));
      if (prevHide === 0 && needsHide) {
        const hidePromise = (async () => {
          const sent = await this.overlayClient.hideForScreenshot(tabId);
          if (sent) {
            this.#hiddenTabs.add(tabId);
          }
        })().finally(() => {
          if (this.#hidePromises.get(tabId) === hidePromise) {
            this.#hidePromises.delete(tabId);
          }
        });
        this.#hidePromises.set(tabId, hidePromise);
        await hidePromise;
      } else if (this.#hidePromises.has(tabId)) {
        await this.#hidePromises.get(tabId).catch(() => {});
      }

      throwIfAborted(signal);
      if (useScreencast) {
        base64 = await this.captureScreencastFrame(tabId, { quality, maxWidth, signal });
        usedFormat = "jpeg";
      } else {
        if (!fullPage) {
          nudger = this.nudgeCompositor(tabId, () => done);
        }
        const cdpParams = {
          format,
          fromSurface: true,
          optimizeForSpeed: true,
          captureBeyondViewport: fullPage,
          ...(format !== "png" ? { quality } : {}),
        };
        const res = await this.cdp.sendCommand(tabId, "Page.captureScreenshot", cdpParams, {
          timeoutMs: 12000,
          signal,
        });
        base64 = res?.data;
      }
    } finally {
      done = true;
      nudger?.stop();
      const nextHide = Math.max(0, (this.screenshotHideCount.get(tabId) || 1) - 1);
      if (nextHide === 0) {
        this.screenshotHideCount.delete(tabId);
        if (this.#hiddenTabs.delete(tabId) && this.overlayClient) {
          await this.overlayClient.showAfterScreenshot(tabId);
        }
      } else {
        this.screenshotHideCount.set(tabId, nextHide);
      }
    }

    throwIfAborted(signal);
    if (!base64) {
      throw new Error("Screenshot capture returned empty data");
    }

    const needsResizeForWidth = Boolean(maxWidth) && !useScreencast;
    if (offscreenResizeFn && (needsResizeForWidth || base64.length > MAX_SCREENSHOT_B64_CHARS)) {
      const resized = await offscreenResizeFn({
        dataUrl: `data:image/${usedFormat};base64,${base64}`,
        format:
          usedFormat === "png" && base64.length > MAX_SCREENSHOT_B64_CHARS ? "jpeg" : usedFormat,
        quality,
        maxWidth,
        maxBase64Chars: MAX_SCREENSHOT_B64_CHARS,
      });
      throwIfAborted(signal);
      if (resized?.base64) {
        return {
          data: resized.base64,
          mimeType: `image/${resized.format || usedFormat}`,
          width: resized.width,
          height: resized.height,
        };
      }
    }

    return {
      data: base64,
      mimeType: `image/${usedFormat}`,
    };
  }
}
