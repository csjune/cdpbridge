/**
 * Offscreen document & sandboxed REPL bridge with scoped tab tracking and offline RPC buffering.
 */

import {
  awaitWithSignalAndTimeout,
  throwIfAborted,
  toAbortError,
} from "./shared/async-utils.js";

const MAX_QUEUED_RPC_RESULTS = 100;

export class KernelBridge {
  #onConnectListener = null;
  #onTabRemovedListener = null;

  constructor({ chromeApi = globalThis.chrome, timers = globalThis } = {}) {
    this.chromeApi = chromeApi;
    this.timers = timers;

    this.port = null;
    this.portWaiters = []; // Array<{ resolve, reject, timer }>
    this.offscreenCreating = null;
    this.portRecovering = null;
    this.pendingReqs = new Map();
    this.activeExecMeta = new Map();
    this.toolExecutor = null;
    this.scopeTabs = new Map(); // scopeId -> Set<tabId>
    this.rpcResultQueue = [];
    this.disposed = false;

    this.#onConnectListener = (port) => {
      if (this.disposed || port?.name !== "kernel-bridge") return;
      this.port = port;

      port.onMessage.addListener((msg) => {
        void this.#onOffscreenMessage(msg);
      });

      port.onDisconnect.addListener(() => {
        if (this.port === port) this.port = null;
        for (const [reqId, entry] of this.pendingReqs.entries()) {
          if (entry.port === port) {
            this.timers.clearTimeout(entry.timer);
            this.pendingReqs.delete(reqId);
            this.#abortExecMeta(reqId, "Offscreen kernel bridge disconnected");
            entry.cleanupAbort?.();
            entry.reject(new Error("Offscreen kernel bridge disconnected"));
          }
        }
        if (this.port === null) {
          for (const reqId of [...this.activeExecMeta.keys()]) {
            this.#abortExecMeta(reqId, "Offscreen kernel bridge disconnected");
          }
        }
      });

      this.#flushRpcResultQueue(port);

      while (this.portWaiters.length > 0 && this.port === port) {
        const waiter = this.portWaiters.shift();
        this.timers.clearTimeout(waiter.timer);
        waiter.resolve(port);
      }
    };

    this.#onTabRemovedListener = (tabId) => {
      for (const [scopeId, set] of this.scopeTabs.entries()) {
        set.delete(tabId);
        if (set.size === 0) {
          this.scopeTabs.delete(scopeId);
        }
      }
    };

    this.chromeApi?.runtime?.onConnect?.addListener?.(this.#onConnectListener);
    this.chromeApi?.tabs?.onRemoved?.addListener?.(this.#onTabRemovedListener);
  }

  setToolExecutor(executor) {
    this.toolExecutor = executor;
  }

  #abortExecMeta(reqId, reason = "Parent cdpbridge_js_eval execution ended") {
    const meta = this.activeExecMeta.get(reqId);
    if (!meta) return;
    meta.aborted = true;
    this.activeExecMeta.delete(reqId);
    if (meta.execController && !meta.execController.signal.aborted) {
      meta.execController.abort(toAbortError(reason));
    }
  }

  #abortActiveExecsForScope(scopeId, reason = "Kernel scope reset") {
    for (const [reqId, meta] of [...this.activeExecMeta.entries()]) {
      if (scopeId == null || meta.scopeId === scopeId) {
        this.#abortExecMeta(reqId, reason);
      }
    }
  }

  #recordScopeTab(scopeId, tabId) {
    if (!scopeId || tabId == null) return;
    const numericId = Number(tabId);
    if (!Number.isFinite(numericId)) return;
    let set = this.scopeTabs.get(scopeId);
    if (!set) {
      set = new Set();
      this.scopeTabs.set(scopeId, set);
    }
    set.add(numericId);
  }

  #flushRpcResultQueue(port) {
    while (this.port === port && this.rpcResultQueue.length > 0) {
      const next = this.rpcResultQueue[0];
      try {
        port.postMessage(next);
        this.rpcResultQueue.shift();
      } catch {
        if (this.port === port) this.port = null;
        break;
      }
    }
  }

  #postRpcResult(payload) {
    if (this.port) {
      try {
        this.port.postMessage(payload);
        return;
      } catch {
        this.port = null;
      }
    }
    if (this.rpcResultQueue.length >= MAX_QUEUED_RPC_RESULTS) {
      this.rpcResultQueue.shift();
    }
    this.rpcResultQueue.push(payload);
  }

  async #hasOffscreenDocument() {
    const getContexts = this.chromeApi?.runtime?.getContexts;
    if (typeof getContexts !== "function") return false;
    const url = this.chromeApi.runtime?.getURL?.("offscreen.html");
    const contexts = await Promise.resolve(
      getContexts.call(this.chromeApi.runtime, {
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        ...(url ? { documentUrls: [url] } : {}),
      })
    ).catch(() => []);
    return Array.isArray(contexts) && contexts.length > 0;
  }

  async ensureOffscreen() {
    if (await this.#hasOffscreenDocument()) {
      return { existed: true };
    }

    if (!this.offscreenCreating) {
      this.offscreenCreating = Promise.resolve(
        this.chromeApi.offscreen.createDocument({
          url: "offscreen.html",
          reasons: ["IFRAME_SCRIPTING", "WORKERS"],
          justification: "Run isolated sandbox REPL and resize screenshots.",
        })
      ).finally(() => {
        this.offscreenCreating = null;
      });
    }
    await this.offscreenCreating;
    return { existed: false };
  }

  #waitForPort(timeoutMs = 5000) {
    if (this.port) return Promise.resolve(this.port);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = this.timers.setTimeout(() => {
        const idx = this.portWaiters.indexOf(waiter);
        if (idx !== -1) this.portWaiters.splice(idx, 1);
        reject(new Error("Timed out waiting for offscreen kernel-bridge port"));
      }, timeoutMs);
      this.portWaiters.push(waiter);
    });
  }

  async ensurePort() {
    if (this.port) return this.port;
    if (this.portRecovering) return await this.portRecovering;
    const { existed } = await this.ensureOffscreen();
    if (this.port) return this.port;
    if (this.portRecovering) return await this.portRecovering;
    try {
      return await this.#waitForPort(5000);
    } catch (err) {
      if (this.port) return this.port;
      if (this.portRecovering) return await this.portRecovering;
      const hasDoc = existed || (await this.#hasOffscreenDocument());
      if (this.port) return this.port;
      if (
        this.disposed ||
        !hasDoc ||
        typeof this.chromeApi?.offscreen?.closeDocument !== "function"
      ) {
        throw err;
      }
      if (!this.portRecovering) {
        this.portRecovering = (async () => {
          if (this.port) return this.port;
          await Promise.resolve(this.chromeApi.offscreen.closeDocument()).catch(() => {});
          if (this.disposed) throw new Error("KernelBridge disposed");
          await this.ensureOffscreen();
          if (this.port) return this.port;
          return await this.#waitForPort(5000);
        })().finally(() => {
          this.portRecovering = null;
        });
      }
      return await this.portRecovering;
    }
  }

  async #onOffscreenMessage(msg) {
    if (!msg || typeof msg !== "object" || this.disposed) return;
    if (msg.type === "kernel:rpc") {
      const meta = msg.execReqId ? this.activeExecMeta.get(msg.execReqId) : null;
      if (
        !msg.execReqId ||
        !meta ||
        meta.aborted ||
        meta.signal?.aborted ||
        (meta.deadlineAt != null && Date.now() >= meta.deadlineAt)
      ) {
        const reason = !msg.execReqId
          ? "Detached background timer RPC outside active cdpbridge_js_eval execution is blocked"
          : meta?.signal?.reason instanceof Error
            ? meta.signal.reason.message
            : typeof meta?.signal?.reason === "string" && meta.signal.reason
              ? meta.signal.reason
              : "Parent cdpbridge_js_eval execution timed out or was aborted";
        this.#postRpcResult({
          type: "kernel:rpc-result",
          scopeId: msg.scopeId,
          sessionId: msg.sessionId,
          rpcId: msg.rpcId,
          ok: false,
          error: reason,
        });
        return;
      }

      const execSignal = meta.execController?.signal || meta.signal || null;
      let rpcParams = msg.params && typeof msg.params === "object" ? msg.params : {};
      if (msg.method === "cdpbridge_file_upload" && "__filesValidated" in rpcParams) {
        const { __filesValidated: _stripped, ...rest } = rpcParams;
        rpcParams = rest;
      }
      // Implicit browser.* calls resolve their target inside the tool. Track it before
      // waiting for any side effects so a tab stop can also invalidate the parent exec.
      const recordTab = (tabId) => this.#recordScopeTab(meta.scopeId, tabId);
      recordTab(rpcParams.tabId);
      try {
        if (msg.method === "cdpbridge_js_eval") {
          throw new Error(
            "Recursive cdpbridge_js_eval inside sandbox REPL is blocked to prevent deadlock."
          );
        }
        const res = await this.toolExecutor.call(msg.method, rpcParams, {
          signal: execSignal,
          fromKernel: true,
          onTabBound: recordTab,
        });
        if (meta.aborted || execSignal?.aborted) return;
        recordTab(res?.tab?.id);
        recordTab(res?.tabId);
        this.#postRpcResult({
          type: "kernel:rpc-result",
          scopeId: msg.scopeId,
          sessionId: msg.sessionId,
          rpcId: msg.rpcId,
          ok: true,
          result: res,
        });
      } catch (err) {
        if (meta.aborted || execSignal?.aborted) {
          return;
        }
        this.#postRpcResult({
          type: "kernel:rpc-result",
          scopeId: msg.scopeId,
          sessionId: msg.sessionId,
          rpcId: msg.rpcId,
          ok: false,
          error: err?.message || String(err),
        });
      }
      return;
    }

    if (
      msg.type === "kernel:exec-done" ||
      msg.type === "kernel:reset-done" ||
      msg.type === "offscreen:resize-done"
    ) {
      const entry = this.pendingReqs.get(msg.reqId);
      if (!entry) return;
      this.pendingReqs.delete(msg.reqId);
      this.#abortExecMeta(
        msg.reqId,
        msg.ok ? "Parent cdpbridge_js_eval execution completed" : msg.error || "Parent cdpbridge_js_eval execution failed"
      );
      this.timers.clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.resolve(msg);
    }
  }

  async #request(payload, timeoutMs = 35000, { signal = null, execMeta = null } = {}) {
    throwIfAborted(signal);
    const port = await awaitWithSignalAndTimeout(this.ensurePort(), {
      signal,
      timeoutMs,
      timeoutMessage: `Offscreen request '${payload.type}' timed out waiting for port`,
      timers: this.timers,
    });
    throwIfAborted(signal);
    if (execMeta?.deadlineAt != null && Date.now() >= execMeta.deadlineAt) {
      throw new Error(`sandbox REPL execution timed out after ${payload.timeoutMs ?? timeoutMs}ms`);
    }

    const reqId = crypto.randomUUID();
    const effectiveWaitMs =
      execMeta?.deadlineAt != null
        ? Math.max(1, execMeta.deadlineAt - Date.now()) + 5000
        : timeoutMs;

    if (execMeta) {
      if (!execMeta.execController) {
        execMeta.execController = new AbortController();
      }
      this.activeExecMeta.set(reqId, execMeta);
    }

    return await new Promise((resolve, reject) => {
      let onAbort = null;
      const cleanupAbort = () => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = null;
        }
      };

      const notifyOffscreenAbort = () => {
        if (payload.type !== "kernel:exec") return;
        try {
          port.postMessage({
            type: "kernel:abort",
            reqId,
            scopeId: payload.scopeId || "default",
          });
        } catch {
          // Ignore closed port
        }
      };

      const timer = this.timers.setTimeout(() => {
        this.pendingReqs.delete(reqId);
        const timeoutMsg = `Offscreen request '${payload.type}' timed out after ${effectiveWaitMs}ms`;
        this.#abortExecMeta(reqId, timeoutMsg);
        cleanupAbort();
        notifyOffscreenAbort();
        reject(new Error(timeoutMsg));
      }, effectiveWaitMs);

      if (signal) {
        onAbort = () => {
          this.pendingReqs.delete(reqId);
          this.timers.clearTimeout(timer);
          const err = toAbortError(signal.reason);
          this.#abortExecMeta(reqId, err);
          cleanupAbort();
          notifyOffscreenAbort();
          reject(err);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pendingReqs.set(reqId, { resolve, reject, timer, port, cleanupAbort });
      try {
        port.postMessage({ ...payload, reqId });
      } catch (err) {
        this.timers.clearTimeout(timer);
        this.pendingReqs.delete(reqId);
        this.#abortExecMeta(reqId, err);
        cleanupAbort();
        if (this.port === port) this.port = null;
        reject(err);
      }
    });
  }

  async execute({
    scopeId = "default",
    code,
    defaultTabId,
    recordDefaultTab = true,
    timeoutMs = 30000,
    signal = null,
  }) {
    throwIfAborted(signal);
    const parsedTimeout = Number(timeoutMs);
    const safeTimeoutMs = Number.isFinite(parsedTimeout) ? Math.max(1, parsedTimeout) : 30000;
    const deadlineAt = Date.now() + safeTimeoutMs;
    if (recordDefaultTab) {
      this.#recordScopeTab(scopeId, defaultTabId);
    }
    return await this.#request(
      { type: "kernel:exec", scopeId, code, defaultTabId, timeoutMs: safeTimeoutMs, deadlineAt },
      safeTimeoutMs + 5000,
      {
        signal,
        execMeta: { deadlineAt, signal, scopeId, aborted: false },
      }
    );
  }

  async reset(scopeId = "default") {
    this.#abortActiveExecsForScope(scopeId, `Kernel scope '${scopeId}' reset`);
    this.scopeTabs.delete(scopeId);
    return await this.#request({ type: "kernel:reset", scopeId }, 5000);
  }

  async resetForTab(tabId) {
    if (tabId == null) {
      return await this.resetAll();
    }
    const numericId = Number(tabId);
    const targetScopes = [];
    for (const [scopeId, tabSet] of this.scopeTabs.entries()) {
      if (tabSet.has(tabId) || (Number.isFinite(numericId) && tabSet.has(numericId))) {
        targetScopes.push(scopeId);
      }
    }
    if (targetScopes.length === 0) {
      return { ok: true, resetScopes: [], failedScopes: [] };
    }
    for (const scopeId of targetScopes) {
      this.#abortActiveExecsForScope(scopeId, `Kernel reset for tab ${tabId}`);
    }
    const outcomes = await Promise.allSettled(targetScopes.map((id) => this.reset(id)));
    const resetScopes = [];
    const failedScopes = [];
    for (let i = 0; i < targetScopes.length; i += 1) {
      const outcome = outcomes[i];
      if (outcome.status === "fulfilled" && outcome.value?.ok !== false) {
        resetScopes.push(targetScopes[i]);
      } else {
        failedScopes.push({
          scopeId: targetScopes[i],
          error:
            outcome.status === "rejected"
              ? outcome.reason?.message || String(outcome.reason)
              : outcome.value?.error || "Kernel reset failed",
        });
      }
    }
    return {
      ok: failedScopes.length === 0,
      resetScopes,
      ...(failedScopes.length > 0 ? { failedScopes } : {}),
    };
  }

  async resetAll() {
    this.#abortActiveExecsForScope(null, "All kernels reset");
    this.scopeTabs.clear();
    const res = await this.#request({ type: "kernel:reset-all" }, 5000);
    return { ok: res?.ok !== false, ...(res || {}) };
  }

  async resizeImage(params, { signal = null } = {}) {
    const resp = await this.#request({ type: "offscreen:resize", params }, 15000, { signal });
    if (!resp?.ok) throw new Error(resp?.error || "Image resize failed");
    return resp.result;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.#onConnectListener) {
      this.chromeApi?.runtime?.onConnect?.removeListener?.(this.#onConnectListener);
      this.#onConnectListener = null;
    }
    if (this.#onTabRemovedListener) {
      this.chromeApi?.tabs?.onRemoved?.removeListener?.(this.#onTabRemovedListener);
      this.#onTabRemovedListener = null;
    }
    for (const waiter of this.portWaiters.splice(0)) {
      this.timers.clearTimeout(waiter.timer);
      waiter.reject(new Error("KernelBridge disposed"));
    }
    for (const [reqId, entry] of this.pendingReqs.entries()) {
      this.timers.clearTimeout(entry.timer);
      this.pendingReqs.delete(reqId);
      this.#abortExecMeta(reqId, "KernelBridge disposed");
      entry.cleanupAbort?.();
      entry.reject(new Error("KernelBridge disposed"));
    }
    for (const reqId of [...this.activeExecMeta.keys()]) {
      this.#abortExecMeta(reqId, "KernelBridge disposed");
    }
    this.rpcResultQueue.length = 0;
    this.scopeTabs.clear();
    this.portRecovering = null;
    this.port = null;
  }
}
