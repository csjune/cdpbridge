(() => {
  const KEEP_ALIVE_MS = 25_000;
  const MAX_OUTBOUND_QUEUE = 200;
  const MAX_KERNEL_SCOPES = 12;
  const kernels = new Map();
  const outboundQueue = [];
  let swPort = null;
  let reconnectTimer = null;
  let workerCodePromise = null;

  // Keep MV3 Service Worker awake while offscreen document is alive.
  setInterval(() => {
    chrome.runtime.sendMessage({ type: "CDPBRIDGE_SW_HEARTBEAT", ts: Date.now() }).catch(() => {});
  }, KEEP_ALIVE_MS);

  function loadWorkerCode() {
    if (!workerCodePromise) {
      workerCodePromise = fetch(chrome.runtime.getURL("sandbox-worker.js"))
        .then((res) => {
          if (!res.ok) {
            throw new Error(`Failed to fetch sandbox-worker.js (${res.status})`);
          }
          return res.text();
        })
        .catch((err) => {
          workerCodePromise = null;
          throw err;
        });
    }
    return workerCodePromise;
  }

  function flushOutboundQueue() {
    while (swPort && outboundQueue.length > 0) {
      const next = outboundQueue[0];
      try {
        swPort.postMessage(next);
        outboundQueue.shift();
      } catch {
        swPort = null;
        break;
      }
    }
  }

  function connectToServiceWorker() {
    if (swPort) return;
    try {
      const port = chrome.runtime.connect({ name: "kernel-bridge" });
      swPort = port;
      port.onMessage.addListener((msg) => {
        void handleServiceWorkerMessage(msg);
      });
      port.onDisconnect.addListener(() => {
        if (swPort === port) swPort = null;
        for (let i = outboundQueue.length - 1; i >= 0; i -= 1) {
          if (outboundQueue[i]?.type === "kernel:rpc") {
            outboundQueue.splice(i, 1);
          }
        }
        for (const session of kernels.values()) {
          if (!session.disposed) {
            try {
              session.port.postMessage({
                type: "cdpbridge-repl:rpc-abort",
                reason: "Service Worker disconnected during RPC",
              });
            } catch {
              // Ignore closed port
            }
          }
        }
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectToServiceWorker();
          }, 300);
        }
      });
      flushOutboundQueue();
    } catch {
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connectToServiceWorker();
        }, 500);
      }
    }
  }

  function postToSw(msg) {
    if (!swPort) connectToServiceWorker();
    if (swPort) {
      try {
        swPort.postMessage(msg);
        return;
      } catch {
        swPort = null;
      }
    }
    if (outboundQueue.length >= MAX_OUTBOUND_QUEUE) {
      outboundQueue.shift();
    }
    outboundQueue.push(msg);
    connectToServiceWorker();
  }

  function evictIdleKernelIfNeeded() {
    while (kernels.size >= MAX_KERNEL_SCOPES) {
      let lruScopeId = null;
      let lruTime = Infinity;
      for (const [id, session] of kernels.entries()) {
        if (
          session.inFlightCount === 0 &&
          session.pendingExecs.size === 0 &&
          session.lastUsedAt < lruTime
        ) {
          lruTime = session.lastUsedAt;
          lruScopeId = id;
        }
      }
      if (!lruScopeId) {
        throw new Error(`Maximum concurrent active sandbox REPL scopes (${MAX_KERNEL_SCOPES}) reached`);
      }
      disposeKernel(lruScopeId, "Evicted least-recently-used idle sandbox REPL scope");
    }
  }

  function createKernelSession(scopeId) {
    const sessionId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `sess_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const iframe = document.createElement("iframe");
    iframe.hidden = true;
    iframe.src = `${chrome.runtime.getURL("sandbox-repl.html")}?scopeId=${encodeURIComponent(scopeId)}`;

    let resolveReady;
    let rejectReady;
    const readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    // Prevent unhandled rejection if session is disposed before anyone awaits readyPromise.
    readyPromise.catch(() => {});

    const channel = new MessageChannel();
    const pendingExecs = new Map();
    const workerCodeReq = loadWorkerCode();

    let readyTimer = null;

    const onWindowMessage = async (event) => {
      if (event.source !== iframe.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== "object" || data.scopeId !== scopeId) return;

      if (data.type === "cdpbridge-repl:ready") {
        clearTimeout(readyTimer);
        try {
          const workerCode = await workerCodeReq;
          if (session.disposed || kernels.get(scopeId) !== session) return;
          iframe.contentWindow.postMessage(
            { type: "cdpbridge-repl:attach-port", scopeId, workerCode },
            "*",
            [channel.port2]
          );
          resolveReady();
        } catch (err) {
          disposeKernel(scopeId, err?.message || String(err));
        }
        return;
      }

      if (data.type === "cdpbridge-repl:worker-error") {
        disposeKernel(scopeId, `sandbox REPL worker error: ${data.error || "Unknown error"}`);
      }
    };

    const session = {
      scopeId,
      sessionId,
      iframe,
      port: channel.port1,
      readyPromise,
      pendingExecs,
      queuedReqIds: new Set(),
      abortedReqIds: new Set(),
      initAbortCallbacks: new Map(),
      inFlightCount: 0,
      queue: Promise.resolve(),
      lastUsedAt: Date.now(),
      disposed: false,
      dispose(reason = "Kernel reset") {
        if (session.disposed) return;
        session.disposed = true;
        clearTimeout(readyTimer);
        window.removeEventListener("message", onWindowMessage);
        rejectReady(new Error(reason));
        for (const cb of [...session.initAbortCallbacks.values()]) {
          try {
            cb(reason);
          } catch {
            // Ignore
          }
        }
        session.initAbortCallbacks.clear();
        session.queuedReqIds.clear();
        session.abortedReqIds.clear();
        for (const [, entry] of pendingExecs) {
          clearTimeout(entry.timer);
          entry.reject(new Error(reason));
        }
        pendingExecs.clear();
        try {
          iframe.contentWindow?.postMessage({ type: "cdpbridge-repl:terminate", scopeId }, "*");
        } catch {
          // Ignore
        }
        try {
          channel.port1.close();
        } catch {
          // Ignore
        }
        iframe.remove();
      },
    };

    readyTimer = setTimeout(() => {
      disposeKernel(scopeId, "Sandboxed REPL timed out initializing");
    }, 5000);

    window.addEventListener("message", onWindowMessage);

    channel.port1.onmessage = (event) => {
      if (session.disposed || kernels.get(scopeId) !== session) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "cdpbridge-repl:rpc") {
        session.lastUsedAt = Date.now();
        // Relay Worker browser/tab SDK call back to Service Worker
        postToSw({
          type: "kernel:rpc",
          scopeId,
          sessionId,
          rpcId: msg.rpcId,
          execReqId: msg.execReqId || null,
          method: msg.method,
          params: msg.params,
        });
        return;
      }

      if (msg.type === "cdpbridge-repl:done") {
        session.lastUsedAt = Date.now();
        const entry = pendingExecs.get(msg.reqId);
        if (entry) {
          pendingExecs.delete(msg.reqId);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      }
    };

    document.body.appendChild(iframe);
    kernels.set(scopeId, session);
    return session;
  }

  function disposeKernel(scopeId, reason = "Kernel reset") {
    const existing = kernels.get(scopeId);
    if (!existing) return;
    kernels.delete(scopeId);
    existing.dispose(reason);
  }

  async function executeKernel({
    reqId,
    scopeId = "default",
    code,
    defaultTabId,
    timeoutMs = 30000,
    deadlineAt = null,
  }) {
    const effectiveDeadline =
      typeof deadlineAt === "number" && Number.isFinite(deadlineAt)
        ? deadlineAt
        : Date.now() + timeoutMs;

    let session = kernels.get(scopeId);
    if (!session || session.disposed) {
      if (session) disposeKernel(scopeId, "Kernel session replaced");
      evictIdleKernelIfNeeded();
      session = createKernelSession(scopeId);
    }
    session.lastUsedAt = Date.now();

    const runExec = async () => {
      session.queuedReqIds.delete(reqId);
      if (session.abortedReqIds.delete(reqId)) {
        throw new Error("sandbox REPL execution aborted before start");
      }
      if (session.disposed || kernels.get(scopeId) !== session) {
        throw new Error("Kernel session was disposed before execution");
      }
      if (Date.now() >= effectiveDeadline) {
        throw new Error(`sandbox REPL execution timed out after ${timeoutMs}ms`);
      }

      const initRemainingMs = effectiveDeadline - Date.now();
      await new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, arg) => {
          if (settled) return;
          settled = true;
          clearTimeout(initTimer);
          session.initAbortCallbacks.delete(reqId);
          fn(arg);
        };
        const initTimer = setTimeout(() => {
          done(reject, new Error(`sandbox REPL execution timed out after ${timeoutMs}ms`));
        }, Math.max(1, initRemainingMs));
        session.initAbortCallbacks.set(
          reqId,
          (reason = "sandbox REPL execution aborted while initializing") => {
            done(reject, new Error(reason));
          }
        );
        session.readyPromise.then(
          (val) => done(resolve, val),
          (err) => done(reject, err)
        );
      });

      if (session.abortedReqIds.delete(reqId)) {
        throw new Error("sandbox REPL execution aborted while initializing");
      }
      if (session.disposed || kernels.get(scopeId) !== session) {
        throw new Error("Kernel session was disposed while initializing");
      }

      const remainingMs = effectiveDeadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`sandbox REPL execution timed out after ${timeoutMs}ms`);
      }
      session.lastUsedAt = Date.now();

      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          session.pendingExecs.delete(reqId);
          // Tear down wedged worker/sandbox on timeout so subsequent calls get a clean REPL.
          if (kernels.get(scopeId) === session) {
            disposeKernel(scopeId, `sandbox REPL timed out after ${timeoutMs}ms`);
          } else {
            session.dispose(`sandbox REPL timed out after ${timeoutMs}ms`);
          }
          reject(new Error(`sandbox REPL execution timed out after ${timeoutMs}ms`));
        }, remainingMs);

        session.pendingExecs.set(reqId, { resolve, reject, timer });
        try {
          session.port.postMessage({
            type: "cdpbridge-repl:exec",
            reqId,
            code,
            defaultTabId,
          });
        } catch (err) {
          clearTimeout(timer);
          session.pendingExecs.delete(reqId);
          reject(err);
        }
      }).finally(() => {
        session.lastUsedAt = Date.now();
      });
    };

    session.inFlightCount += 1;
    session.queuedReqIds.add(reqId);
    const task = session.queue.then(runExec, runExec);
    session.queue = task.catch(() => {});
    try {
      return await task;
    } finally {
      session.queuedReqIds.delete(reqId);
      session.abortedReqIds.delete(reqId);
      session.inFlightCount = Math.max(0, session.inFlightCount - 1);
    }
  }

  async function resizeImage({
    dataUrl,
    format = "jpeg",
    quality = 80,
    maxWidth = null,
    maxBase64Chars = 1_200_000,
  }) {
    if (!dataUrl || typeof dataUrl !== "string") {
      throw new Error("resizeImage requires string dataUrl");
    }
    const usedFormat = format === "png" ? "png" : format === "webp" ? "webp" : "jpeg";
    const mime = `image/${usedFormat}`;
    const parsedQuality = Number(quality);
    const safeQuality = Number.isFinite(parsedQuality) ? parsedQuality : 80;
    const parsedMaxWidth = maxWidth != null ? Number(maxWidth) : null;

    const resp = await fetch(dataUrl);
    const blob = await resp.blob();
    const bmp = await createImageBitmap(blob);

    let w = bmp.width;
    let h = bmp.height;
    if (
      parsedMaxWidth !== null &&
      Number.isFinite(parsedMaxWidth) &&
      parsedMaxWidth > 0 &&
      w > parsedMaxWidth
    ) {
      const scale = parsedMaxWidth / w;
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
    }

    let q = Math.min(1, Math.max(0.1, safeQuality / 100));
    let scalePass = 1.0;
    let canvas = null;
    let drawnW = 0;
    let drawnH = 0;

    try {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const cw = Math.max(1, Math.round(w * scalePass));
        const ch = Math.max(1, Math.round(h * scalePass));
        if (!canvas || cw !== drawnW || ch !== drawnH) {
          canvas = new OffscreenCanvas(cw, ch);
          const ctx = canvas.getContext("2d");
          ctx.drawImage(bmp, 0, 0, cw, ch);
          drawnW = cw;
          drawnH = ch;
        }
        const outBlob = await canvas.convertToBlob({ type: mime, quality: q });
        const estBase64Chars = Math.ceil(outBlob.size / 3) * 4;
        if (estBase64Chars <= maxBase64Chars) {
          const buf = new Uint8Array(await outBlob.arrayBuffer());
          let binary = "";
          for (let i = 0; i < buf.length; i += 32768) {
            binary += String.fromCharCode(...buf.subarray(i, i + 32768));
          }
          const b64 = btoa(binary);
          if (b64.length <= maxBase64Chars) {
            return { base64: b64, format: usedFormat, width: cw, height: ch };
          }
        }
        if (mime !== "image/png" && q > 0.25) {
          q = Math.max(0.15, q - 0.12);
        } else {
          scalePass *= 0.78;
        }
      }

      throw new Error("Unable to compress image below size threshold");
    } finally {
      bmp.close();
    }
  }

  async function handleServiceWorkerMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "kernel:rpc-result") {
      const session = kernels.get(msg.scopeId);
      if (session && !session.disposed && session.sessionId === msg.sessionId) {
        try {
          session.port.postMessage({
            type: "cdpbridge-repl:rpc-result",
            rpcId: msg.rpcId,
            ok: msg.ok,
            result: msg.result,
            error: msg.error,
          });
        } catch {
          // Ignore closed port
        }
      }
      return;
    }

    if (msg.type === "kernel:abort") {
      const scopeId = msg.scopeId || "default";
      const session = kernels.get(scopeId);
      if (session && !session.disposed && msg.reqId) {
        if (session.pendingExecs.has(msg.reqId)) {
          disposeKernel(scopeId, "sandbox REPL execution aborted");
        } else if (session.initAbortCallbacks.has(msg.reqId)) {
          session.initAbortCallbacks.get(msg.reqId)(
            "sandbox REPL execution aborted while initializing"
          );
        } else if (session.queuedReqIds.has(msg.reqId)) {
          session.abortedReqIds.add(msg.reqId);
        }
      }
      return;
    }

    if (msg.type === "kernel:reset") {
      disposeKernel(msg.scopeId || "default");
      postToSw({ type: "kernel:reset-done", reqId: msg.reqId, ok: true });
      return;
    }

    if (msg.type === "kernel:reset-all") {
      for (const scopeId of [...kernels.keys()]) {
        disposeKernel(scopeId, "All kernels reset");
      }
      postToSw({ type: "kernel:reset-done", reqId: msg.reqId, ok: true });
      return;
    }

    if (msg.type === "kernel:exec") {
      try {
        const out = await executeKernel(msg);
        postToSw({
          type: "kernel:exec-done",
          reqId: msg.reqId,
          ok: out.ok,
          result: out.result,
          logs: out.logs,
          images: out.images,
          elapsedMs: out.elapsedMs,
          error: out.error,
        });
      } catch (err) {
        postToSw({
          type: "kernel:exec-done",
          reqId: msg.reqId,
          ok: false,
          error: err?.message || String(err),
        });
      }
      return;
    }

    if (msg.type === "offscreen:resize") {
      try {
        const res = await resizeImage(msg.params || {});
        postToSw({ type: "offscreen:resize-done", reqId: msg.reqId, ok: true, result: res });
      } catch (err) {
        postToSw({
          type: "offscreen:resize-done",
          reqId: msg.reqId,
          ok: false,
          error: err?.message || String(err),
        });
      }
    }
  }

  connectToServiceWorker();
})();
