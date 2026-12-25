/**
 * Chrome Native Messaging port manager with JSON-escaped chunking, OOM-capped reassembly,
 * host_ack handshake gating, and host-side RPC (upload path validation).
 */

import { throwIfAborted, toAbortError } from "./shared/async-utils.js";

export const NATIVE_HOST_NAME = "com.cdpbridge.host";
export const CHUNK_TRIGGER_BYTES = 700_000;
export const CHUNK_SLICE_BYTES = 400_000;
export const MAX_CHUNKS_PER_MESSAGE = 512;
export const MAX_PENDING_CHUNKS = 64;
export const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
export const CHUNK_TTL_MS = 60_000;

const utf8Encoder = new TextEncoder();

function jsonEscapedCodePointLen(cp) {
  if (
    cp === 0x22 ||
    cp === 0x5c ||
    cp === 0x08 ||
    cp === 0x0c ||
    cp === 0x0a ||
    cp === 0x0d ||
    cp === 0x09
  ) {
    return 2;
  }
  if (cp < 0x20) return 6;
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

export function splitJsonEscapedChunks(input, maxEncodedBytes) {
  const str = String(input ?? "");
  if (str.length === 0) return [""];
  const limit = Math.max(6, Number(maxEncodedBytes) || 6);
  const chunks = [];
  let start = 0;
  let acc = 0;
  let i = 0;

  while (i < str.length) {
    const cp = str.codePointAt(i);
    const codeUnits = cp > 0xffff ? 2 : 1;
    const len = jsonEscapedCodePointLen(cp);
    if (i > start && acc + len > limit) {
      chunks.push(str.slice(start, i));
      start = i;
      acc = len;
    } else {
      acc += len;
    }
    i += codeUnits;
  }
  if (start < str.length) {
    chunks.push(str.slice(start));
  }
  return chunks.length > 0 ? chunks : [""];
}

export class ChunkAssembler {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.pending = new Map();
  }

  push(msg) {
    if (!msg || typeof msg !== "object" || msg.__chunk !== true) {
      return msg;
    }

    const currentMs = this.now();
    for (const [k, v] of this.pending.entries()) {
      if (currentMs - v.ts > CHUNK_TTL_MS) {
        this.pending.delete(k);
      }
    }

    const { id, index, total, data } = msg;
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      !Number.isInteger(index) ||
      !Number.isInteger(total) ||
      total <= 0 ||
      total > MAX_CHUNKS_PER_MESSAGE ||
      index < 0 ||
      index >= total ||
      typeof data !== "string"
    ) {
      throw new Error(`Invalid native chunk header (id=${id}, index=${index}, total=${total})`);
    }

    let entry = this.pending.get(id);
    if (!entry) {
      if (this.pending.size >= MAX_PENDING_CHUNKS) {
        throw new Error("Too many concurrent pending native chunk streams");
      }
      entry = {
        total,
        parts: new Array(total),
        partBytes: new Array(total).fill(0),
        received: 0,
        totalBytes: 0,
        ts: currentMs,
      };
      this.pending.set(id, entry);
    } else if (entry.total !== total) {
      this.pending.delete(id);
      throw new Error(`Mismatched chunk total for id=${id}`);
    }

    const incomingBytes = utf8Encoder.encode(data).byteLength;
    const nextTotalBytes = entry.totalBytes - entry.partBytes[index] + incomingBytes;
    if (nextTotalBytes > MAX_REASSEMBLED_BYTES) {
      this.pending.delete(id);
      throw new Error(
        `Reassembled native chunk stream '${id}' exceeds ${MAX_REASSEMBLED_BYTES} bytes`
      );
    }

    if (entry.parts[index] === undefined) {
      entry.received += 1;
    }
    entry.parts[index] = data;
    entry.partBytes[index] = incomingBytes;
    entry.totalBytes = nextTotalBytes;

    if (entry.received < entry.total) {
      return null;
    }
    this.pending.delete(id);
    return JSON.parse(entry.parts.join(""));
  }
}

export class NativeClient {
  #unsubSettings = null;

  constructor({
    onRequest = null,
    codeVersion = "0.0.0",
    settings = null,
    chromeApi = globalThis.chrome,
    timers = globalThis,
  } = {}) {
    this.onRequest = onRequest;
    this.codeVersion = codeVersion;
    this.settings = settings;
    this.chromeApi = chromeApi;
    this.timers = timers;

    this.nativePort = null;
    this.handshakeComplete = false;
    this.hostInfo = null;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.reconnectAttempt = 0;
    this.lastNativeError = null;
    this.lastConnectedAt = null;
    this.disposed = false;
    this.assembler = new ChunkAssembler();
    this.pendingHostReqs = new Map();

    if (typeof this.settings?.subscribe === "function") {
      this.#unsubSettings = this.settings.subscribe(({ changed }) => {
        if (
          this.disposed ||
          !this.nativePort ||
          (!("profileName" in (changed || {})) && !("profileId" in (changed || {})))
        ) {
          return;
        }
        try {
          this.nativePort.postMessage(this.#buildHelloPayload());
        } catch (err) {
          const port = this.nativePort;
          this.#handleDisconnect(port, err?.message || String(err));
        }
      });
    }
  }

  #buildHelloPayload() {
    const profileId = this.settings?.get?.("profileId") || "";
    const profileName = this.settings?.get?.("profileName") || "";
    const uaDataBrands = globalThis.navigator?.userAgentData?.brands;
    const brands = Array.isArray(uaDataBrands)
      ? uaDataBrands.map((b) => b?.brand).filter(Boolean)
      : [];
    return {
      type: "extension_hello",
      version: this.chromeApi.runtime?.getManifest?.()?.version || "0.0.0",
      codeVersion: this.codeVersion,
      extensionId: this.chromeApi.runtime?.id,
      ...(profileId ? { profileId } : {}),
      ...(profileName ? { profileName } : {}),
      ...(globalThis.navigator?.userAgent ? { userAgent: globalThis.navigator.userAgent } : {}),
      ...(brands.length > 0 ? { brands } : {}),
    };
  }

  #updateBadge(connected) {
    Promise.resolve(
      this.chromeApi?.action?.setBadgeText?.({ text: connected ? "ON" : "OFF" })
    ).catch(() => {});
    Promise.resolve(
      this.chromeApi?.action?.setBadgeBackgroundColor?.({
        color: connected ? "#10b981" : "#ef4444",
      })
    ).catch(() => {});
  }

  #clearTimers() {
    if (this.reconnectTimer != null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer != null) {
      this.timers.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  #scheduleReconnect() {
    if (this.disposed || this.reconnectTimer != null) return;
    const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(this.reconnectAttempt, 4)));
    this.reconnectAttempt += 1;
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) {
        this.connect();
      }
    }, delay);
  }

  #abortAllInFlight(reason = "Native host disconnected") {
    if (!this.inFlightControllers) return;
    for (const [reqId, controller] of [...this.inFlightControllers.entries()]) {
      this.inFlightControllers.delete(reqId);
      const err = new Error(reason);
      err.name = "AbortError";
      controller.abort(err);
    }
  }

  #rejectAllHostReqs(reason = "Native host disconnected") {
    for (const [hostReqId, entry] of [...this.pendingHostReqs.entries()]) {
      this.pendingHostReqs.delete(hostReqId);
      if (entry.timer != null) {
        this.timers.clearTimeout(entry.timer);
      }
      entry.cleanupAbort?.();
      entry.reject(new Error(reason));
    }
  }

  #cancelRequest(reqId, reason = "Request cancelled by bridge host") {
    const controller = this.inFlightControllers?.get(reqId);
    if (!controller) return false;
    this.inFlightControllers.delete(reqId);
    const err = new Error(reason);
    err.name = "AbortError";
    controller.abort(err);
    return true;
  }

  async #handleRequest(req, port) {
    if (typeof this.onRequest !== "function") return;
    if (!this.inFlightControllers) {
      this.inFlightControllers = new Map();
    }
    const controller = new AbortController();
    this.inFlightControllers.set(req.id, controller);
    try {
      const result = await this.onRequest(req.method, req.params || {}, {
        signal: controller.signal,
      });
      if (!controller.signal.aborted && this.nativePort === port) {
        this.send({ id: req.id, ok: true, result });
      }
    } catch (err) {
      if (!controller.signal.aborted && this.nativePort === port) {
        this.send({
          id: req.id,
          ok: false,
          error: err?.message || String(err),
        });
      }
    } finally {
      if (this.inFlightControllers.get(req.id) === controller) {
        this.inFlightControllers.delete(req.id);
      }
    }
  }

  #handleDisconnect(port, fallbackError = null) {
    if (this.nativePort !== port) return;
    this.nativePort = null;
    this.handshakeComplete = false;
    this.hostInfo = null;
    this.assembler.pending.clear();
    this.#abortAllInFlight("Native host disconnected");
    this.#rejectAllHostReqs("Native host disconnected");
    try {
      port?.disconnect?.();
    } catch {
      // Ignore already-closed port
    }
    if (this.pingTimer != null) {
      this.timers.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.lastNativeError =
      this.chromeApi?.runtime?.lastError?.message ||
      fallbackError ||
      "Native host disconnected";
    this.#updateBadge(false);
    this.#scheduleReconnect();
  }

  send(msg) {
    if (!this.nativePort || this.disposed) return false;
    const serialized = JSON.stringify(msg);
    const byteLength =
      serialized.length * 3 <= CHUNK_TRIGGER_BYTES
        ? serialized.length * 3
        : utf8Encoder.encode(serialized).byteLength;

    if (byteLength > MAX_REASSEMBLED_BYTES) {
      const errMsg = `Message exceeds max reassembled size (${byteLength} > ${MAX_REASSEMBLED_BYTES} bytes)`;
      if (msg && typeof msg === "object" && msg.id && msg.ok !== false) {
        return this.send({ id: msg.id, ok: false, error: errMsg });
      }
      return false;
    }

    if (byteLength <= CHUNK_TRIGGER_BYTES) {
      try {
        this.nativePort.postMessage(msg);
        return true;
      } catch (err) {
        const port = this.nativePort;
        this.#handleDisconnect(port, err?.message || String(err));
        return false;
      }
    }

    const parts = splitJsonEscapedChunks(serialized, CHUNK_SLICE_BYTES);
    const total = parts.length;
    if (total > MAX_CHUNKS_PER_MESSAGE) {
      const errMsg = `Message exceeds max chunk count (${total} > ${MAX_CHUNKS_PER_MESSAGE})`;
      if (msg && typeof msg === "object" && msg.id && msg.ok !== false) {
        return this.send({ id: msg.id, ok: false, error: errMsg });
      }
      return false;
    }

    try {
      const id = crypto.randomUUID();
      for (let i = 0; i < total; i += 1) {
        this.nativePort.postMessage({
          __chunk: true,
          id,
          index: i,
          total,
          data: parts[i],
        });
      }
      return true;
    } catch (err) {
      const port = this.nativePort;
      this.#handleDisconnect(port, err?.message || String(err));
      return false;
    }
  }

  async validateUploadPaths(files, { signal = null, timeoutMs = 10000 } = {}) {
    throwIfAborted(signal);
    if (
      !Array.isArray(files) ||
      files.length === 0 ||
      !files.every((f) => typeof f === "string" && f.length > 0)
    ) {
      throw new Error("cdpbridge_file_upload requires non-empty string array 'files'");
    }
    const port = this.nativePort;
    if (!port || this.disposed) {
      throw new Error("Native host is not connected; cannot validate upload file paths");
    }

    const hostReqId = crypto.randomUUID();
    const safeTimeoutMs = Math.max(1, Number(timeoutMs) || 10000);

    const resp = await new Promise((resolve, reject) => {
      let settled = false;
      let onAbort = null;
      const cleanupAbort = () => {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
          onAbort = null;
        }
      };

      const timer = this.timers.setTimeout(() => {
        if (settled) return;
        settled = true;
        this.pendingHostReqs.delete(hostReqId);
        cleanupAbort();
        reject(new Error(`Native host file validation timed out after ${safeTimeoutMs}ms`));
      }, safeTimeoutMs);

      if (signal) {
        onAbort = () => {
          if (settled) return;
          settled = true;
          this.pendingHostReqs.delete(hostReqId);
          this.timers.clearTimeout(timer);
          cleanupAbort();
          reject(toAbortError(signal.reason, "Upload file validation aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pendingHostReqs.set(hostReqId, {
        resolve: (val) => {
          if (settled) return;
          settled = true;
          resolve(val);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        },
        timer,
        port,
        cleanupAbort,
      });

      try {
        port.postMessage({
          type: "validate_upload_paths",
          hostReqId,
          files,
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          this.pendingHostReqs.delete(hostReqId);
          this.timers.clearTimeout(timer);
          cleanupAbort();
          this.#handleDisconnect(port, err?.message || String(err));
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });

    throwIfAborted(signal);
    if (!resp?.ok) {
      throw new Error(resp?.error || "Upload file path validation failed");
    }
    if (
      !Array.isArray(resp.files) ||
      resp.files.length === 0 ||
      !resp.files.every((f) => typeof f === "string" && f.length > 0)
    ) {
      throw new Error("Native host returned invalid validated upload file list");
    }
    return resp.files;
  }

  connect() {
    if (this.disposed) return false;
    if (this.nativePort) return true;
    try {
      const port = this.chromeApi.runtime.connectNative(NATIVE_HOST_NAME);
      this.nativePort = port;
      this.handshakeComplete = false;

      if (this.pingTimer != null) {
        this.timers.clearInterval(this.pingTimer);
      }
      this.pingTimer = this.timers.setInterval(() => {
        if (this.nativePort === port && !this.disposed) {
          try {
            port.postMessage({ type: "ping", ts: Date.now() });
          } catch (err) {
            this.#handleDisconnect(port, err?.message || String(err));
          }
        }
      }, 20000);

      port.onMessage.addListener((raw) => {
        if (this.nativePort !== port || this.disposed) return;
        let msg;
        try {
          msg = this.assembler.push(raw);
        } catch (err) {
          console.error("[cdpbridge] chunk error:", err);
          return;
        }
        if (!msg) return;
        if (msg.type === "host_ack") {
          this.handshakeComplete = true;
          this.reconnectAttempt = 0;
          this.lastNativeError = null;
          this.lastConnectedAt = Date.now();
          this.hostInfo = {
            hostVersion: msg.hostVersion || null,
            instanceId: msg.instanceId || null,
            browser: msg.browser || null,
            browserName: msg.browserName || null,
            hostPid: msg.hostPid ?? null,
            socketPath: msg.socketPath || null,
          };
          this.#updateBadge(true);
          return;
        }
        if (msg.type === "pong") return;
        if (msg.type === "host_response" && msg.hostReqId) {
          const pending = this.pendingHostReqs.get(msg.hostReqId);
          if (pending && pending.port === port) {
            this.pendingHostReqs.delete(msg.hostReqId);
            if (pending.timer != null) {
              this.timers.clearTimeout(pending.timer);
            }
            pending.cleanupAbort?.();
            pending.resolve(msg);
          }
          return;
        }
        if (msg.type === "cancel" && msg.id) {
          this.#cancelRequest(msg.id, msg.reason || "Request cancelled by bridge host");
          return;
        }
        if (msg.id && msg.method) {
          void this.#handleRequest(msg, port);
        }
      });

      port.onDisconnect.addListener(() => {
        this.#handleDisconnect(port);
      });

      const sendHello = () => {
        if (this.nativePort !== port || this.disposed) return;
        try {
          port.postMessage(this.#buildHelloPayload());
        } catch (err) {
          this.#handleDisconnect(port, err?.message || String(err));
        }
      };

      if (typeof this.settings?.ensureReady === "function") {
        void Promise.resolve(this.settings.ensureReady())
          .catch(() => {})
          .then(sendHello);
      } else {
        sendHello();
        if (this.nativePort !== port) {
          return false;
        }
      }

      return true;
    } catch (err) {
      this.nativePort = null;
      this.handshakeComplete = false;
      this.assembler.pending.clear();
      this.lastNativeError = err?.message || String(err);
      this.#updateBadge(false);
      this.#scheduleReconnect();
      return false;
    }
  }

  ensureConnected() {
    if (!this.nativePort && !this.disposed) {
      this.connect();
    }
  }

  reconnect() {
    this.#clearTimers();
    this.#abortAllInFlight("Native host reconnecting");
    this.#rejectAllHostReqs("Native host reconnecting");
    if (this.nativePort) {
      const oldPort = this.nativePort;
      this.nativePort = null;
      this.handshakeComplete = false;
      this.hostInfo = null;
      this.assembler.pending.clear();
      try {
        oldPort.disconnect();
      } catch {
        // Ignore
      }
    }
    this.reconnectAttempt = 0;
    return this.connect();
  }

  getStatus() {
    return {
      connected: Boolean(this.nativePort && this.handshakeComplete),
      handshakeComplete: this.handshakeComplete,
      hostInfo: this.hostInfo,
      lastNativeError: this.lastNativeError,
      lastConnectedAt: this.lastConnectedAt,
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.#unsubSettings?.();
    this.#unsubSettings = null;
    this.#clearTimers();
    this.assembler.pending.clear();
    this.#abortAllInFlight("NativeClient disposed");
    this.#rejectAllHostReqs("NativeClient disposed");
    if (this.nativePort) {
      const port = this.nativePort;
      this.nativePort = null;
      this.handshakeComplete = false;
      this.hostInfo = null;
      try {
        port.disconnect();
      } catch {
        // Ignore
      }
    }
  }
}
