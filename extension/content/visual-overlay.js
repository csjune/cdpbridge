(() => {
  if (globalThis.__cdpbridgeVisualOverlayLoaded) return;
  globalThis.__cdpbridgeVisualOverlayLoaded = true;

  const OVERLAY_TIMINGS = {
    IDLE_DIM_MS: 4_000,
    KEEP_ALIVE_MS: 120_000,
    IDLE_HIDE_MS: 25_000,
    CURSOR_FADE_MS: 2_400,
    PILL_UNINERT_MS: 900,
    RING_CLEANUP_MS: 480,
    TOAST_MS: 2_200,
    HIDE_SAFETY_MS: 15_000,
    REINSERT_WINDOW_MS: 2_000,
    REINSERT_MAX: 5,
    HIDE_RAF_FALLBACK_MS: 60,
  };

  const CURSOR_ANIM = {
    minDurationMs: 110,
    maxDurationMs: 280,
    waitCapMs: 200,
    sampleCount: 12,
    curveRatio: 0.08,
    maxCurvePx: 22,
    maxTiltDeg: 6,
  };

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function easeOutCubic(t) {
    const inv = 1 - clamp(t, 0, 1);
    return 1 - inv * inv * inv;
  }

  function buildCursorPath(origin, dest) {
    const dx = dest.x - origin.x;
    const dy = dest.y - origin.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 0.5) {
      return {
        durationMs: 0,
        releaseMs: 0,
        points: [{ x: dest.x, y: dest.y }],
        keyframes: [{ transform: `translate3d(${dest.x.toFixed(2)}px, ${dest.y.toFixed(2)}px, 0)` }],
        leanKeyframes: [{ transform: "rotate(0deg)" }],
      };
    }

    const durationMs = Math.round(
      clamp(70 + Math.sqrt(distance) * 8, CURSOR_ANIM.minDurationMs, CURSOR_ANIM.maxDurationMs)
    );
    const releaseMs = Math.min(durationMs, CURSOR_ANIM.waitCapMs);

    // Quadratic Bezier control point offset slightly perpendicular to the midpoint.
    const bendMag = Math.min(distance * CURSOR_ANIM.curveRatio, CURSOR_ANIM.maxCurvePx);
    const bendSign = dx >= 0 ? -1 : 1;
    const unitPerpX = -dy / distance;
    const unitPerpY = dx / distance;
    const ctrlX = (origin.x + dest.x) * 0.5 + unitPerpX * bendMag * bendSign;
    const ctrlY = (origin.y + dest.y) * 0.5 + unitPerpY * bendMag * bendSign;

    const peakTilt = clamp((dx / durationMs) * 3.5, -CURSOR_ANIM.maxTiltDeg, CURSOR_ANIM.maxTiltDeg);
    const points = [];
    const keyframes = [];
    const leanKeyframes = [];

    for (let step = 0; step <= CURSOR_ANIM.sampleCount; step += 1) {
      const linearT = step / CURSOR_ANIM.sampleCount;
      const u = easeOutCubic(linearT);
      const oneMinusU = 1 - u;
      const px = oneMinusU * oneMinusU * origin.x + 2 * oneMinusU * u * ctrlX + u * u * dest.x;
      const py = oneMinusU * oneMinusU * origin.y + 2 * oneMinusU * u * ctrlY + u * u * dest.y;
      points.push({ x: px, y: py });
      keyframes.push({ transform: `translate3d(${px.toFixed(2)}px, ${py.toFixed(2)}px, 0)` });

      const tiltDeg =
        step === 0 || step === CURSOR_ANIM.sampleCount ? 0 : peakTilt * Math.sin(Math.PI * linearT);
      leanKeyframes.push({ transform: `rotate(${tiltDeg.toFixed(2)}deg)` });
    }

    return { durationMs, releaseMs, points, keyframes, leanKeyframes };
  }

  let host = null;
  let shadow = null;
  let borderEl = null;
  let pillWrapEl = null;
  let pillLabelEl = null;
  let stopBtnEl = null;
  let cursorLayerEl = null;
  let cursorSvgWrapEl = null;
  let ringHostEl = null;
  let toastEl = null;

  let curX = 64;
  let curY = 64;
  let cursorVisible = false;
  let cursorMoveAnim = null;
  let cursorLeanAnim = null;
  let cursorFadeTimer = null;
  let idleDimTimer = null;
  let idleHideTimer = null;
  let pillUninertTimer = null;
  let toastTimer = null;
  let hideSafetyTimer = null;
  let overlayState = "hidden"; // "hidden" | "active" | "idle"
  let curKeepAlive = false;
  let cursorSeq = 0;
  let guardObserver = null;
  let reinsertTimes = [];

  function attachGuardObserver() {
    if (typeof MutationObserver !== "function" || typeof document === "undefined") return;
    const targetParent = document.documentElement || document.body;
    if (!targetParent) return;
    if (!guardObserver) {
      guardObserver = new MutationObserver(() => {
        if (overlayState === "hidden" || !host || host.isConnected) return;
        const now = Date.now();
        reinsertTimes = reinsertTimes.filter((t) => now - t <= OVERLAY_TIMINGS.REINSERT_WINDOW_MS);
        if (reinsertTimes.length >= OVERLAY_TIMINGS.REINSERT_MAX) {
          guardObserver.disconnect();
          return;
        }
        reinsertTimes.push(now);
        const parent = document.documentElement || document.body;
        if (parent) parent.appendChild(host);
      });
    }
    guardObserver.disconnect();
    guardObserver.observe(targetParent, { childList: true });
  }

  function ensureOverlay() {
    if (typeof document === "undefined") return false;
    const parent = document.documentElement || document.body;
    if (!parent) return false;
    if (host) {
      if (!host.isConnected) {
        parent.appendChild(host);
      }
      return true;
    }

    host = document.createElement("div");
    host.id = "cdpbridge-overlay-host";
    host.style.cssText =
      "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483646;display:block;";
    shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = globalThis.__cdpbridgeOverlayCss || "";

    borderEl = document.createElement("div");
    borderEl.id = "cdpbridge-border";
    borderEl.dataset.state = "hidden";
    borderEl.dataset.paused = document.hidden ? "true" : "false";
    const rimEl = document.createElement("div");
    rimEl.id = "cdpbridge-border-rim";
    const auroraEl = document.createElement("div");
    auroraEl.id = "cdpbridge-border-aurora";
    borderEl.append(auroraEl, rimEl);

    pillWrapEl = document.createElement("div");
    pillWrapEl.id = "cdpbridge-pill-wrap";
    const pillEl = document.createElement("div");
    pillEl.id = "cdpbridge-pill";
    const pillDot = document.createElement("span");
    pillDot.id = "cdpbridge-pill-dot";
    pillLabelEl = document.createElement("span");
    pillLabelEl.textContent = "CdpBridge active";
    stopBtnEl = document.createElement("button");
    stopBtnEl.id = "cdpbridge-stop-btn";
    stopBtnEl.type = "button";
    stopBtnEl.textContent = "Stop";
    stopBtnEl.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void handleUserStop();
    });
    pillEl.append(pillDot, pillLabelEl, stopBtnEl);
    pillWrapEl.appendChild(pillEl);

    cursorLayerEl = document.createElement("div");
    cursorLayerEl.id = "cdpbridge-cursor-layer";
    cursorSvgWrapEl = document.createElement("div");
    cursorSvgWrapEl.id = "cdpbridge-cursor-svg-wrap";
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("width", "24");
    svg.setAttribute("height", "24");
    svg.setAttribute("viewBox", "0 0 24 24");
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", "M3 2 L3 19.5 L8.2 14.8 L12.4 22 L15 20.6 L10.8 13.4 L17.6 13.4 Z");
    path.setAttribute("fill", "#0b1120");
    path.setAttribute("stroke", "#38f2d6");
    path.setAttribute("stroke-width", "1.9");
    path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    cursorSvgWrapEl.appendChild(svg);
    const cursorTag = document.createElement("div");
    cursorTag.id = "cdpbridge-cursor-tag";
    cursorTag.textContent = "CdpBridge";
    cursorLayerEl.append(cursorSvgWrapEl, cursorTag);

    ringHostEl = document.createElement("div");
    ringHostEl.id = "cdpbridge-ring-host";

    toastEl = document.createElement("div");
    toastEl.id = "cdpbridge-toast";

    shadow.append(style, borderEl, pillWrapEl, cursorLayerEl, ringHostEl, toastEl);
    parent.appendChild(host);
    attachGuardObserver();

    return true;
  }

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (borderEl) {
        borderEl.dataset.paused = document.hidden ? "true" : "false";
      }
    });
  }

  function showToast(text) {
    if (!ensureOverlay() || !toastEl) return;
    toastEl.textContent = text;
    toastEl.dataset.show = "true";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      if (toastEl) toastEl.dataset.show = "false";
    }, OVERLAY_TIMINGS.TOAST_MS);
  }

  async function handleUserStop() {
    if (stopBtnEl) {
      stopBtnEl.disabled = true;
      stopBtnEl.textContent = "Stopping...";
    }
    try {
      const resp = await globalThis.chrome?.runtime?.sendMessage?.({ type: "CDPBRIDGE_USER_STOP" });
      if (resp && resp.ok === false) {
        if (stopBtnEl) {
          stopBtnEl.disabled = false;
          stopBtnEl.textContent = "Stop";
        }
        showToast(resp.error ? `Stop failed: ${resp.error}` : "Failed to stop CdpBridge control");
        return;
      }
      setOverlayState({ active: false });
      showToast("Stopped CdpBridge control");
    } catch {
      showToast("Failed to send stop request");
    } finally {
      if (stopBtnEl) {
        stopBtnEl.disabled = false;
        stopBtnEl.textContent = "Stop";
      }
    }
  }

  function resetIdleTimers() {
    if (idleDimTimer) clearTimeout(idleDimTimer);
    if (idleHideTimer) clearTimeout(idleHideTimer);
    idleDimTimer = null;
    idleHideTimer = null;
  }

  function clearHideSafetyTimer() {
    if (hideSafetyTimer) {
      clearTimeout(hideSafetyTimer);
      hideSafetyTimer = null;
    }
  }

  function cancelCursorAnimations() {
    if (cursorMoveAnim) {
      try {
        cursorMoveAnim.cancel();
      } catch {
        // Ignore
      }
      cursorMoveAnim = null;
    }
    if (cursorLeanAnim) {
      try {
        cursorLeanAnim.cancel();
      } catch {
        // Ignore
      }
      cursorLeanAnim = null;
    }
    if (cursorSvgWrapEl) {
      cursorSvgWrapEl.style.transform = "";
    }
  }

  function setOverlayState({ active, idle = false, label, keepAlive = false }) {
    resetIdleTimers();

    if (!active) {
      cursorSeq += 1;
      curKeepAlive = false;
      if (cursorFadeTimer) {
        clearTimeout(cursorFadeTimer);
        cursorFadeTimer = null;
      }
      if (pillUninertTimer) {
        clearTimeout(pillUninertTimer);
        pillUninertTimer = null;
      }
      clearHideSafetyTimer();
      overlayState = "hidden";
      cursorVisible = false;
      if (!host) return;
      cancelCursorAnimations();
      if (guardObserver) {
        guardObserver.disconnect();
      }
      host.style.display = "block";
      borderEl.dataset.state = "hidden";
      pillWrapEl.dataset.visible = "false";
      delete pillWrapEl.dataset.inert;
      if (cursorLayerEl) cursorLayerEl.dataset.on = "false";
      return;
    }

    if (!ensureOverlay()) return;
    clearHideSafetyTimer();
    host.style.display = "block";
    attachGuardObserver();

    curKeepAlive = Boolean(keepAlive);
    overlayState = idle ? "idle" : "active";
    borderEl.dataset.state = overlayState;
    pillWrapEl.dataset.visible = "true";
    if (label && pillLabelEl) {
      pillLabelEl.textContent = label;
    }

    if (idle) {
      // After 25s of complete inactivity, gently fade out border & pill.
      idleHideTimer = setTimeout(() => {
        setOverlayState({ active: false });
      }, OVERLAY_TIMINGS.IDLE_HIDE_MS);
    } else {
      // While keepAlive is set (active long-running tool), defer auto-dimming to 120s safety cap.
      idleDimTimer = setTimeout(() => {
        setOverlayState({ active: true, idle: true, label: "CdpBridge idle" });
      }, curKeepAlive ? OVERLAY_TIMINGS.KEEP_ALIVE_MS : OVERLAY_TIMINGS.IDLE_DIM_MS);
    }
  }

  function dodgePillIfNeeded(point) {
    if (!pillWrapEl || !point) return;
    const rect = pillWrapEl.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const margin = 28;
    const near =
      point.x >= rect.left - margin &&
      point.x <= rect.right + margin &&
      point.y >= rect.top - margin &&
      point.y <= rect.bottom + margin;
    if (near) {
      pillWrapEl.dataset.inert = "true";
      if (pillUninertTimer) clearTimeout(pillUninertTimer);
      pillUninertTimer = setTimeout(() => {
        pillUninertTimer = null;
        if (pillWrapEl) delete pillWrapEl.dataset.inert;
      }, OVERLAY_TIMINGS.PILL_UNINERT_MS);
    }
  }

  function spawnClickRings(x, y) {
    if (!ringHostEl || document.hidden) return;
    const r1 = document.createElement("div");
    r1.className = "cdpbridge-ring";
    r1.style.left = `${x}px`;
    r1.style.top = `${y}px`;
    const r2 = document.createElement("div");
    r2.className = "cdpbridge-ring secondary";
    r2.style.left = `${x}px`;
    r2.style.top = `${y}px`;
    ringHostEl.append(r1, r2);
    setTimeout(() => {
      r1.remove();
      r2.remove();
    }, OVERLAY_TIMINGS.RING_CLEANUP_MS);
  }

  async function moveCursorTo(x, y, click, label, keepAlive) {
    const seq = ++cursorSeq;
    if (!ensureOverlay()) return { ok: true, arrivedMs: 0 };

    const effectiveLabel =
      label !== undefined
        ? label
        : overlayState === "active" && pillLabelEl?.textContent
          ? pillLabelEl.textContent
          : click
            ? "CdpBridge clicking"
            : "CdpBridge moving";
    const effectiveKeepAlive =
      keepAlive !== undefined ? Boolean(keepAlive) : overlayState === "active" ? curKeepAlive : false;

    setOverlayState({
      active: true,
      idle: false,
      label: effectiveLabel,
      keepAlive: effectiveKeepAlive,
    });
    dodgePillIfNeeded({ x, y });

    if (cursorFadeTimer) {
      clearTimeout(cursorFadeTimer);
      cursorFadeTimer = null;
    }
    cursorLayerEl.dataset.on = "true";

    const reducedMotion =
      typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const maxW = Math.max(12, window.innerWidth - 12);
    const maxH = Math.max(12, window.innerHeight - 12);
    const from = cursorVisible
      ? { x: curX, y: curY }
      : { x: clamp(x - 80, 12, maxW), y: clamp(y - 60, 12, maxH) };
    cursorVisible = true;
    curX = x;
    curY = y;

    cancelCursorAnimations();

    const finalTransform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
    if (reducedMotion || document.hidden) {
      cursorLayerEl.style.transform = finalTransform;
      if (click) spawnClickRings(x, y);
      cursorFadeTimer = setTimeout(() => {
        if (cursorLayerEl) cursorLayerEl.dataset.on = "false";
        cursorVisible = false;
        cursorFadeTimer = null;
      }, OVERLAY_TIMINGS.CURSOR_FADE_MS);
      return { ok: true, arrivedMs: 0 };
    }

    const trip = buildCursorPath(from, { x, y });
    cursorLayerEl.style.transform = finalTransform;
    if (trip.durationMs > 0 && typeof cursorLayerEl.animate === "function") {
      const moveAnim = cursorLayerEl.animate(trip.keyframes, {
        duration: trip.durationMs,
        fill: "forwards",
      });
      const leanAnim = cursorSvgWrapEl.animate(trip.leanKeyframes, {
        duration: trip.durationMs,
        fill: "forwards",
      });
      cursorMoveAnim = moveAnim;
      cursorLeanAnim = leanAnim;

      const cleanupMove = () => {
        if (cursorMoveAnim === moveAnim) {
          if (cursorLayerEl) cursorLayerEl.style.transform = finalTransform;
          try {
            moveAnim.cancel();
          } catch {
            // Ignore
          }
          cursorMoveAnim = null;
        }
      };
      const cleanupLean = () => {
        if (cursorLeanAnim === leanAnim) {
          if (cursorSvgWrapEl) cursorSvgWrapEl.style.transform = "rotate(0deg)";
          try {
            leanAnim.cancel();
          } catch {
            // Ignore
          }
          cursorLeanAnim = null;
        }
      };
      if (moveAnim && typeof moveAnim.finished?.then === "function") {
        moveAnim.finished.then(cleanupMove, () => {
          if (cursorMoveAnim === moveAnim) cursorMoveAnim = null;
        });
      }
      if (leanAnim && typeof leanAnim.finished?.then === "function") {
        leanAnim.finished.then(cleanupLean, () => {
          if (cursorLeanAnim === leanAnim) cursorLeanAnim = null;
        });
      }

      await new Promise((resolve) => setTimeout(resolve, trip.releaseMs));
      if (seq !== cursorSeq || overlayState === "hidden") {
        return { ok: true, arrivedMs: trip.releaseMs, cancelled: true };
      }
    }

    if (click) spawnClickRings(x, y);
    cursorFadeTimer = setTimeout(() => {
      if (cursorLayerEl) cursorLayerEl.dataset.on = "false";
      cursorVisible = false;
      cursorFadeTimer = null;
    }, OVERLAY_TIMINGS.CURSOR_FADE_MS);

    return { ok: true, arrivedMs: trip.releaseMs };
  }

  if (typeof chrome !== "undefined") {
    chrome.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== "object") return false;
      if (msg.type === "CDPBRIDGE_OVERLAY_PING") {
        sendResponse({ ok: true });
        return false;
      }
      if (msg.type === "CDPBRIDGE_OVERLAY_STATE") {
        setOverlayState({
          active: msg.active !== false,
          idle: Boolean(msg.idle),
          label: msg.label,
          keepAlive: Boolean(msg.keepAlive),
        });
        sendResponse({ ok: true });
        return false;
      }
      if (msg.type === "CDPBRIDGE_OVERLAY_CURSOR") {
        (async () => {
          try {
            const res = await moveCursorTo(
              Number(msg.x) || 0,
              Number(msg.y) || 0,
              Boolean(msg.click),
              msg.label,
              msg.keepAlive
            );
            sendResponse(res);
          } catch (err) {
            sendResponse({ ok: false, error: err?.message || String(err) });
          }
        })();
        return true;
      }
      if (msg.type === "CDPBRIDGE_OVERLAY_HIDE") {
        if (msg.pillsOnly) {
          dodgePillIfNeeded(msg.at);
          sendResponse({ ok: true });
          return false;
        }
        clearHideSafetyTimer();
        if (host) {
          host.style.display = "none";
          hideSafetyTimer = setTimeout(() => {
            hideSafetyTimer = null;
            if (host) host.style.display = "block";
          }, OVERLAY_TIMINGS.HIDE_SAFETY_MS);
        }
        if (!host || overlayState === "hidden" || document.hidden === true) {
          sendResponse({ ok: true });
          return false;
        }
        let responded = false;
        const done = () => {
          if (responded) return;
          responded = true;
          sendResponse({ ok: true });
        };
        const timer = setTimeout(done, OVERLAY_TIMINGS.HIDE_RAF_FALLBACK_MS);
        const raf =
          typeof requestAnimationFrame === "function"
            ? requestAnimationFrame
            : (cb) => setTimeout(cb, 16);
        raf(() => {
          raf(() => {
            clearTimeout(timer);
            done();
          });
        });
        return true;
      }
      if (msg.type === "CDPBRIDGE_OVERLAY_SHOW") {
        clearHideSafetyTimer();
        if (host) host.style.display = "block";
        sendResponse({ ok: true });
        return false;
      }
      return false;
    });

    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (
        area === "local" &&
        "visualOverlayEnabled" in changes &&
        changes.visualOverlayEnabled.newValue === false
      ) {
        setOverlayState({ active: false });
      }
    });
  }

  globalThis.__cdpbridgeOverlayTest = {
    buildCursorPath,
    setOverlayState,
    moveCursorTo,
    getDebugState: () => ({
      hasHost: Boolean(host),
      overlayState,
      curKeepAlive,
      curLabel: pillLabelEl?.textContent || null,
    }),
  };
})();
