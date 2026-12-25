import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { createChromeMock, createFakeTimers } from "./helpers/chrome-mock.mjs";
import {
  NativeClient,
  ChunkAssembler,
  splitJsonEscapedChunks,
} from "../extension/background/native-client.js";
import { SettingsStore } from "../extension/background/shared/settings.js";
import { TabGroupManager } from "../extension/background/tab-group-manager.js";
import { ForeignFrameGuard } from "../extension/background/foreign-frame-guard.js";
import { OverlayClient } from "../extension/background/overlay-client.js";
import { normalizeNavigableUrl, isProtectedUrl } from "../extension/background/shared/url-utils.js";
import { createToolExecutor } from "../extension/background/tools.js";
import { CdpManager } from "../extension/background/cdp-manager.js";
import { KernelBridge } from "../extension/background/kernel-bridge.js";
import { createServiceWorker } from "../extension/background/service-worker.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadKernelWorkerHelpers() {
  const code = fs.readFileSync(path.join(ROOT, "extension/sandbox-worker.js"), "utf8");
  const sandbox = { globalThis: {}, console, URL, Map, Set, WeakSet, Date, Math, Object, Array, Promise, Error, BigInt, RegExp, Number, String, Boolean };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox.__cdpbridgeKernelWorkerTest;
}

test("C4: NativeClient resets reconnectAttempt and sets ON badge ONLY on host_ack", () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock();
  const client = new NativeClient({ chromeApi: chrome, timers, codeVersion: "0.2.5" });

  assert.equal(client.connect(), true);
  const p1 = chrome.createdPorts[0];
  assert.equal(client.getStatus().connected, false, "must not report connected before host_ack");
  assert.deepEqual(chrome.badgeTexts, [], "must not set ON badge before host_ack");

  // Immediate disconnect simulates broken native host binary.
  p1.simulateDisconnect("Specified native messaging host not found");
  assert.equal(client.reconnectAttempt, 1);
  assert.deepEqual(chrome.badgeTexts, ["OFF"]);

  // Backoff retry -> second failure increments attempt to 2 (not reset to 0!).
  timers.flushAllTimeouts();
  const p2 = chrome.createdPorts[1];
  p2.simulateDisconnect("Crash");
  assert.equal(client.reconnectAttempt, 2);

  // Third try receives host_ack -> now connected and reconnectAttempt resets to 0.
  timers.flushAllTimeouts();
  const p3 = chrome.createdPorts[2];
  p3.simulateMessage({ type: "host_ack", hostVersion: "0.1.4" });
  assert.equal(client.reconnectAttempt, 0);
  assert.equal(client.getStatus().connected, true);
  assert.equal(chrome.badgeTexts.at(-1), "ON");
  client.dispose();
});

test("ChunkAssembler enforces empty id, OOM byte cap, and roundtrips splitJsonEscapedChunks", () => {
  const asm = new ChunkAssembler();
  assert.throws(() => asm.push({ __chunk: true, id: "", index: 0, total: 1, data: "{}" }), /Invalid native chunk/);
  assert.throws(
    () =>
      asm.push({
        __chunk: true,
        id: "huge",
        index: 0,
        total: 2,
        data: "x".repeat(64 * 1024 * 1024 + 1),
      }),
    /exceeds/
  );

  const payload = { id: "1", text: '안녕"\\ \x01'.repeat(200) };
  const raw = JSON.stringify(payload);
  const parts = splitJsonEscapedChunks(raw, 100);
  let out = null;
  parts.forEach((p, idx) => {
    const res = asm.push({ __chunk: true, id: "ok", index: idx, total: parts.length, data: p });
    if (idx < parts.length - 1) assert.equal(res, null);
    else out = res;
  });
  assert.deepEqual(out, payload);
});

const cloneCrossRealm = (val) => JSON.parse(JSON.stringify(val));

test("sandbox-worker: DAG sanitizeForPost, URL serialization, data URL parsing, console methods, tab.eval opts", async () => {
  const { sanitizeForPost, parseDisplayImage, makeCapturedConsole, createKernelRuntime } =
    loadKernelWorkerHelpers();

  // Shared non-circular DAG reference must NOT turn into [Circular].
  const shared = { ok: true };
  assert.deepEqual(cloneCrossRealm(sanitizeForPost({ a: shared, b: shared })), {
    a: { ok: true },
    b: { ok: true },
  });

  // Real cycle still turns into [Circular].
  const cyc = { name: "root" };
  cyc.self = cyc;
  assert.deepEqual(cloneCrossRealm(sanitizeForPost(cyc)), { name: "root", self: "[Circular]" });

  // URL objects serialize to href instead of {}.
  assert.equal(sanitizeForPost(new URL("https://example.com/a?x=1")), "https://example.com/a?x=1");

  // displayImage strips data URL prefixes and extracts real mimeType.
  assert.deepEqual(cloneCrossRealm(parseDisplayImage("data:image/png;base64,iVBORw0KGgo=")), [
    { data: "iVBORw0KGgo=", mimeType: "image/png" },
  ]);

  const logs = [];
  const c = makeCapturedConsole((...a) => logs.push(a.join(" ")));
  c.debug("d");
  c.table([1, 2]);
  c.dir({ k: 1 });
  c.assert(false, "nope");
  c.time("t");
  c.timeEnd("t");
  assert.equal(logs[0], "[debug] d");
  assert.ok(logs.some((l) => l.includes("[assert] nope")));
  assert.ok(logs.some((l) => l.startsWith("t: ")));

  // tab.eval supports both string and { world } options, plus rpc-abort rejects pending RPC.
  const posted = [];
  const rt = createKernelRuntime({ postMessage: (m) => posted.push(m) });
  const evalP = rt.makeTabHandle(9).eval("1+1", { world: "MAIN" });
  const sentRpc = posted.find((m) => m.type === "cdpbridge-repl:rpc");
  assert.equal(sentRpc.method, "cdpbridge_page_eval");
  assert.equal(sentRpc.params.world, "MAIN");
  rt.abortPendingRpc("aborted");
  await assert.rejects(evalP, /aborted/);
});

test("SettingsStore awaits local storage before guard/overlay act; ForeignFrameGuard aborts stale ensureForTab", async () => {
  const chrome = createChromeMock({
    initialTabs: [{ id: 1, windowId: 1, url: "https://example.com", title: "Example" }],
    localStorage: { foreignFrameGuardEnabled: false, visualOverlayEnabled: false },
  });

  let resolveGet;
  chrome.storage.local.get = () =>
    new Promise((resolve) => {
      resolveGet = () => resolve({ ...chrome.localData });
    });

  const settings = new SettingsStore(chrome);
  const guard = new ForeignFrameGuard({ settings, chromeApi: chrome });
  const overlay = new OverlayClient({ settings, chromeApi: chrome });

  const ensureP = guard.ensureForTab(1);
  resolveGet();
  assert.equal(await ensureP, false, "guard must respect stored false even on cold boot");
  assert.equal(chrome.executeScriptCalls.length, 0);
  assert.equal(await overlay.ensureInjected(1), false, "overlay must respect stored false");

  // Turn guard back on, then disable while executeScript is mid-flight.
  await chrome.storage.local.set({ foreignFrameGuardEnabled: true });
  let finishInject;
  chrome.scripting.executeScript = () =>
    new Promise((resolve) => {
      finishInject = () => resolve([{ result: true }]);
    });
  const racingEnsure = guard.ensureForTab(1);
  await new Promise((r) => setTimeout(r, 10));
  await guard.disableForTab(1);
  finishInject();
  assert.equal(await racingEnsure, false);
  assert.equal(guard.isControlled(1), false);

  overlay.dispose();
  guard.dispose();
  settings.dispose();
});

test("H2: cdpbridge_page_eval uses Runtime.compileScript to avoid double side effects on runtime SyntaxError & blocks ISOLATED fallback", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 5, windowId: 1, url: "https://example.com" }],
  });
  const cdp = new CdpManager({ chromeApi: chrome, timers });
  const tools = createToolExecutor({ cdp, chromeApi: chrome });

  let evalCalls = 0;
  chrome.debugger.sendCommand = (_target, method, params, cb) => {
    chrome.cdpCalls.push({ method, params });
    if (method === "Page.getFrameTree") return cb?.({ frameTree: { frame: { id: "F1" } } });
    if (method === "Page.createIsolatedWorld") return cb?.({ executionContextId: 77 });
    if (method === "Runtime.compileScript") {
      if (params.expression.includes("document.title;")) {
        return cb?.({ exceptionDetails: { exception: { className: "SyntaxError" } } });
      }
      return cb?.({ scriptId: "s1" });
    }
    if (method === "Runtime.evaluate") {
      evalCalls += 1;
      if (params.expression.includes("badJson")) {
        return cb?.({
          exceptionDetails: {
            exception: { className: "SyntaxError", description: "SyntaxError: Unexpected token '<'" },
          },
        });
      }
      return cb?.({ result: { value: "My Title" } });
    }
    cb?.({});
  };

  // 1. Trailing semicolon returns value cleanly after stripping `;` before Runtime.evaluate.
  const semiRes = await tools.call("cdpbridge_page_eval", { tabId: 5, code: "document.title;" });
  assert.equal(semiRes.value, "My Title");
  assert.equal(evalCalls, 1);

  // 2. Runtime SyntaxError executes ONLY ONCE (no double POST side effect!).
  await assert.rejects(
    tools.call("cdpbridge_page_eval", { tabId: 5, code: "badJson()" }),
    /Unexpected token/
  );
  assert.equal(evalCalls, 2, "runtime SyntaxError must not trigger a second Runtime.evaluate");

  // 3. Failed ISOLATED context lookup throws explicitly instead of silently falling back to MAIN!
  chrome.debugger.sendCommand = (_target, method, _params, cb) => {
    if (method === "Page.getFrameTree") return cb?.({ frameTree: { frame: { id: "F1" } } });
    if (method === "Page.createIsolatedWorld") return cb?.({});
    cb?.({});
  };
  await assert.rejects(
    tools.call("cdpbridge_page_eval", { tabId: 5, code: "1+1", world: "ISOLATED" }),
    /Failed to create ISOLATED execution context/
  );

  // URL normalization sanity check.
  assert.equal(normalizeNavigableUrl("localhost:3000/app"), "http://localhost:3000/app");
  assert.throws(() => normalizeNavigableUrl("\u0001javascript:alert(1)"), /Blocked javascript:/);
  assert.equal(isProtectedUrl("about:blank", { allowAboutBlank: true }), false);
  assert.equal(isProtectedUrl("edge://settings"), true);

  cdp.dispose();
});

test("KernelBridge echoes sessionId on ok and error kernel:rpc-result messages", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock();
  const kb = new KernelBridge({ chromeApi: chrome, timers });
  kb.setToolExecutor({
    async call(method) {
      if (method === "cdpbridge_get_text") return { text: "hello" };
      throw new Error("boom");
    },
  });

  const posted = [];
  const onMsg = [];
  const port = {
    name: "kernel-bridge",
    onMessage: { addListener: (fn) => onMsg.push(fn) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m) => posted.push(m),
  };
  chrome.runtime.onConnect.emit(port);
  kb.activeExecMeta.set("exec-1", {
    deadlineAt: Date.now() + 5000,
    signal: null,
    scopeId: "s1",
    aborted: false,
  });

  onMsg[0]({
    type: "kernel:rpc",
    scopeId: "s1",
    sessionId: "sess-123",
    rpcId: "r1",
    execReqId: "exec-1",
    method: "cdpbridge_get_text",
    params: { tabId: 9 },
  });
  onMsg[0]({
    type: "kernel:rpc",
    scopeId: "s1",
    sessionId: "sess-456",
    rpcId: "r2",
    execReqId: "exec-1",
    method: "cdpbridge_click",
    params: {},
  });
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(posted[0], {
    type: "kernel:rpc-result",
    scopeId: "s1",
    sessionId: "sess-123",
    rpcId: "r1",
    ok: true,
    result: { text: "hello" },
  });
  assert.deepEqual(posted[1], {
    type: "kernel:rpc-result",
    scopeId: "s1",
    sessionId: "sess-456",
    rpcId: "r2",
    ok: false,
    error: "boom",
  });
  kb.dispose();
});

function buildOffscreenHarness(t) {
  const timers = [];
  const clearTimer = (id) => clearTimeout(id);
  const wrappedSetTimeout = (fn, ms) => {
    const id = setTimeout(fn, ms);
    id?.unref?.();
    timers.push({ type: "t", id });
    return id;
  };
  const wrappedSetInterval = (fn, ms) => {
    const id = setInterval(fn, ms);
    id?.unref?.();
    timers.push({ type: "i", id });
    return id;
  };
  t.after(() => {
    for (const item of timers) {
      if (item.type === "i") clearInterval(item.id);
      else clearTimer(item.id);
    }
  });

  const swOutbound = [];
  let onSwMsg = null;
  const swPort = {
    postMessage: (m) => swOutbound.push(m),
    onMessage: { addListener: (fn) => { onSwMsg = fn; } },
    onDisconnect: { addListener: () => {} },
  };

  let windowMsgHandler = null;
  const windowListeners = new Set();
  const iframes = [];
  const ports = [];

  class FakeMessagePort {
    constructor() {
      this.peer = null;
      this.onmessage = null;
      this.closed = false;
      this.sent = [];
    }
    postMessage(msg) {
      if (this.closed) throw new Error("port closed");
      this.sent.push(msg);
      if (this.peer && !this.peer.closed) {
        queueMicrotask(() => this.peer.onmessage?.({ data: msg }));
      }
    }
    close() {
      this.closed = true;
    }
  }
  class FakeMessageChannel {
    constructor() {
      this.port1 = new FakeMessagePort();
      this.port2 = new FakeMessagePort();
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
      ports.push({ port1: this.port1, port2: this.port2 });
    }
  }

  let uuidSeq = 0;
  const sandbox = {
    globalThis: null,
    console,
    Date,
    Math,
    Promise,
    Error,
    Map,
    Set,
    Number,
    String,
    Boolean,
    Array,
    Object,
    crypto: { randomUUID: () => `uuid-${++uuidSeq}` },
    setTimeout: wrappedSetTimeout,
    clearTimeout,
    setInterval: wrappedSetInterval,
    clearInterval,
    MessageChannel: FakeMessageChannel,
    fetch: async () => ({ ok: true, text: async () => "// worker code" }),
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://ext/${p}`,
        connect: () => swPort,
        sendMessage: async () => ({ ok: true }),
      },
    },
    window: {
      addEventListener: (ev, fn) => {
        if (ev === "message") {
          windowListeners.add(fn);
          windowMsgHandler = fn;
        }
      },
      removeEventListener: (ev, fn) => {
        if (ev === "message") windowListeners.delete(fn);
      },
    },
    document: {
      createElement: (tag) => {
        if (tag !== "iframe") return {};
        const frame = {
          hidden: false,
          src: "",
          postedToIframe: [],
          contentWindow: {
            postMessage: (msg) => frame.postedToIframe.push(msg),
          },
          remove() {
            frame.removed = true;
          },
        };
        return frame;
      },
      body: {
        appendChild: (el) => {
          iframes.push(el);
        },
      },
    },
  };
  sandbox.globalThis = sandbox;

  const code = fs.readFileSync(path.join(ROOT, "extension/offscreen.js"), "utf8");
  vm.runInNewContext(code, sandbox);

  const emitReadyForIframe = (frame) => {
    const scopeId = decodeURIComponent(frame.src.split("scopeId=")[1]);
    for (const fn of [...windowListeners]) {
      fn({
        source: frame.contentWindow,
        data: { type: "cdpbridge-repl:ready", scopeId },
      });
    }
  };

  return {
    sendFromSw: (msg) => onSwMsg(msg),
    swOutbound,
    iframes,
    ports,
    emitReadyForIframe,
  };
}

test("offscreen drops stale kernel:rpc-result from disposed session and does not evict initializing scopes", async (t) => {
  const h = buildOffscreenHarness(t);

  // 1. Stale RPC result collision check: start session #1 in scope 's1'
  const exec1 = h.sendFromSw({
    type: "kernel:exec",
    reqId: "req-1",
    scopeId: "s1",
    code: "1",
    timeoutMs: 5000,
  });
  h.emitReadyForIframe(h.iframes[0]);
  await new Promise((r) => setTimeout(r, 10));

  // Worker 1 sends rpc_1 to offscreen.
  const portPair1 = h.ports[0];
  portPair1.port2.onmessage = () => {};
  h.ports[0].port1.onmessage({ data: { type: "cdpbridge-repl:rpc", rpcId: "rpc_1", method: "cdpbridge_wait", params: {} } });
  const sentRpc1 = h.swOutbound.find((m) => m.type === "kernel:rpc" && m.rpcId === "rpc_1");
  assert.ok(sentRpc1.sessionId, "outbound kernel:rpc must carry sessionId");

  // Reset scope 's1' -> Session #1 disposed.
  await h.sendFromSw({ type: "kernel:reset", reqId: "rst-1", scopeId: "s1" });
  await exec1;

  // Start session #2 in same scope 's1'.
  const exec2 = h.sendFromSw({
    type: "kernel:exec",
    reqId: "req-2",
    scopeId: "s1",
    code: "2",
    timeoutMs: 5000,
  });
  h.emitReadyForIframe(h.iframes[1]);
  await new Promise((r) => setTimeout(r, 10));

  const receivedByWorker2 = [];
  h.ports[1].port2.onmessage = (ev) => {
    receivedByWorker2.push(ev.data);
  };
  await new Promise((r) => setTimeout(r, 10));
  receivedByWorker2.length = 0; // ignore cdpbridge-repl:exec

  // Stale result from Session #1 arrives with same rpcId="rpc_1" -> MUST be dropped!
  await h.sendFromSw({
    type: "kernel:rpc-result",
    scopeId: "s1",
    sessionId: sentRpc1.sessionId,
    rpcId: "rpc_1",
    ok: true,
    result: "STALE_RESULT",
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(receivedByWorker2.length, 0, "stale sessionId rpc-result must NOT reach restarted session");

  // Session #2 sends rpc_1 with its own sessionId -> MUST be delivered!
  h.ports[1].port1.onmessage({ data: { type: "cdpbridge-repl:rpc", rpcId: "rpc_1", method: "cdpbridge_get_text", params: {} } });
  const sentRpc2 = h.swOutbound.filter((m) => m.type === "kernel:rpc").at(-1);
  assert.notEqual(sentRpc2.sessionId, sentRpc1.sessionId);
  await h.sendFromSw({
    type: "kernel:rpc-result",
    scopeId: "s1",
    sessionId: sentRpc2.sessionId,
    rpcId: "rpc_1",
    ok: true,
    result: "FRESH_RESULT",
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(receivedByWorker2.length, 1);
  assert.equal(receivedByWorker2[0].result, "FRESH_RESULT");

  await h.sendFromSw({ type: "kernel:reset-all", reqId: "rst-all-1" });
  await exec2;

  // 2. Eviction protection while scopes are awaiting readyPromise:
  // Fill all 12 scopes with unready (still initializing) kernel:exec calls, then send 13th.
  h.swOutbound.length = 0;
  const pending12 = [];
  for (let i = 0; i < 12; i += 1) {
    pending12.push(
      h.sendFromSw({
        type: "kernel:exec",
        reqId: `init-${i}`,
        scopeId: `init-scope-${i}`,
        code: "1",
        timeoutMs: 5000,
      })
    );
  }
  await h.sendFromSw({
    type: "kernel:exec",
    reqId: "init-12",
    scopeId: "init-scope-12",
    code: "1",
    timeoutMs: 5000,
  });

  const rejected13 = h.swOutbound.find((m) => m.type === "kernel:exec-done" && m.reqId === "init-12");
  assert.equal(rejected13.ok, false);
  assert.match(rejected13.error, /Maximum concurrent active sandbox REPL scopes \(12\) reached/);
  assert.equal(
    h.swOutbound.some((m) => m.type === "kernel:exec-done" && m.reqId.startsWith("init-") && m.reqId !== "init-12"),
    false,
    "initializing in-flight sessions must NOT be evicted"
  );

  await h.sendFromSw({ type: "kernel:reset-all", reqId: "rst-all-2" });
  await Promise.all(pending12);
});

test("SettingsStore generates persistent profileId & preserves string profileName; NativeClient syncs hello & hostInfo", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    localStorage: { profileName: "  Work   Profile  " },
  });
  const settings = new SettingsStore(chrome);
  const loaded = await settings.ensureReady();

  assert.match(loaded.profileId, /^[a-z0-9]{8}$/);
  assert.equal(chrome.localData.profileId, loaded.profileId);
  assert.equal(loaded.profileName, "Work Profile");

  const client = new NativeClient({
    chromeApi: chrome,
    timers,
    settings,
    codeVersion: "0.2.7",
  });
  assert.equal(client.connect(), true);
  await new Promise((r) => setTimeout(r, 10));

  const port = chrome.createdPorts[0];
  assert.equal(port.posted[0].type, "extension_hello");
  assert.equal(port.posted[0].profileId, loaded.profileId);
  assert.equal(port.posted[0].profileName, "Work Profile");

  port.simulateMessage({
    type: "host_ack",
    hostVersion: "0.2.0",
    instanceId: `chrome-${loaded.profileId.slice(0, 4)}`,
    browser: "chrome",
    browserName: "Google Chrome",
    hostPid: 4321,
    socketPath: "/tmp/chrome-4321.sock",
  });
  assert.equal(client.getStatus().hostInfo.browserName, "Google Chrome");
  assert.equal(client.getStatus().hostInfo.instanceId, `chrome-${loaded.profileId.slice(0, 4)}`);

  // Updating profileName immediately sends a live extension_hello update.
  await chrome.storage.local.set({ profileName: "Personal" });
  await new Promise((r) => setTimeout(r, 10));
  const lastMsg = port.posted.at(-1);
  assert.equal(lastMsg.type, "extension_hello");
  assert.equal(lastMsg.profileName, "Personal");

  client.dispose();
  settings.dispose();
});

test("cdpbridge_tabs(create) defaults to background collapsed live group and supports expanded/active/toggle", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 1, windowId: 1, active: true, url: "https://user.example", title: "User" }],
  });
  const settings = new SettingsStore(chrome);
  const cdp = new CdpManager({ chromeApi: chrome, timers });
  const tabGroupManager = new TabGroupManager({ settings, chromeApi: chrome, timers });
  const tools = createToolExecutor({ cdp, tabGroupManager, settings, chromeApi: chrome });

  // 1. Default (active omitted, collapseTabGroupByDefault=true): opens background, collapsed, and CDP-live!
  const defRes = await tools.call("cdpbridge_tabs", {
    action: "create",
    url: "https://a.example",
    groupTitle: "Default task",
  });
  assert.equal(defRes.tab.active, false);
  assert.equal(defRes.tab.url, "https://a.example");
  assert.equal(defRes.groupCollapsed, true);
  assert.equal(chrome.groupsMap.get(defRes.groupId).collapsed, true);
  assert.equal(cdp.attachedTabs.has(defRes.tab.id), true);
  assert.equal(cdp.focusEmulatedTabs.has(defRes.tab.id), true);
  assert.equal(chrome.tabsMap.get(defRes.tab.id).autoDiscardable, false);

  // 2. Explicit collapsed: false -> opens background & expanded; action='group' can collapse it.
  const openRes = await tools.call("cdpbridge_tabs", {
    action: "create",
    url: "https://a2.example",
    groupTitle: "Explicit open",
    collapsed: false,
  });
  assert.equal(openRes.tab.active, false);
  assert.equal(openRes.groupCollapsed, false);
  assert.equal(chrome.groupsMap.get(openRes.groupId).collapsed, false);

  const colRes = await tools.call("cdpbridge_tabs", {
    action: "group",
    groupId: openRes.groupId,
    collapsed: true,
  });
  assert.equal(colRes.collapsed, true);
  assert.equal(chrome.groupsMap.get(openRes.groupId).collapsed, true);

  // 3. Explicit active: true -> opens foreground & expanded even if collapsed: true is passed.
  const actRes = await tools.call("cdpbridge_tabs", {
    action: "create",
    url: "https://b.example",
    groupTitle: "Foreground open",
    active: true,
    collapsed: true,
  });
  assert.equal(actRes.tab.active, true);
  assert.equal(actRes.groupCollapsed, false);
  assert.equal(chrome.groupsMap.get(actRes.groupId).collapsed, false);

  // 4. Toggle collapseTabGroupByDefault=false (active omitted) -> stays background & expanded.
  await chrome.storage.local.set({ collapseTabGroupByDefault: false });
  const offRes = await tools.call("cdpbridge_tabs", {
    action: "create",
    url: "https://c.example",
    groupTitle: "Toggle off",
  });
  assert.equal(offRes.tab.active, false);
  assert.equal(offRes.groupCollapsed, false);
  assert.equal(chrome.groupsMap.get(offRes.groupId).collapsed, false);

  // 5. sandbox-worker browser.newTab omits active by default and forwards explicit true.
  const { createKernelRuntime } = loadKernelWorkerHelpers();
  const posted = [];
  const rt = createKernelRuntime({ postMessage: (m) => posted.push(m) });
  const pDefault = rt.browser.newTab("https://d.example");
  const pExplicit = rt.browser.newTab("https://e.example", true);
  assert.equal("active" in posted[0].params, false);
  assert.equal(posted[1].params.active, true);
  rt.abortPendingRpc("done");
  await Promise.allSettled([pDefault, pExplicit]);

  tabGroupManager.dispose();
  cdp.dispose();
  settings.dispose();
});

test("cdpbridge_tabs(close) on frozen tab closes immediately without sending tab messages", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 99, windowId: 1, active: false, url: "https://threads.com/post/1", groupId: 10 },
    ],
    initialGroups: [{ id: 10, windowId: 1, title: "Threads", color: "blue", collapsed: true }],
  });

  const settings = new SettingsStore(chrome);
  const cdp = new CdpManager({ chromeApi: chrome, timers });
  const tabGroupManager = new TabGroupManager({ settings, chromeApi: chrome, timers });
  const tools = createToolExecutor({ cdp, tabGroupManager, settings, chromeApi: chrome });

  await cdp.foreignFrameGuard.ensureForTab(99);
  cdp.overlayClient.knownTabs.add(99);
  chrome.sentMessages.length = 0;

  // Simulate frozen tab where tabs.sendMessage never resolves after guard setup.
  chrome.tabs.sendMessage = () => new Promise(() => {});

  const res = await tools.call("cdpbridge_tabs", { action: "close", tabId: 99 });
  assert.equal(res.closedTabId, 99);
  assert.equal(chrome.tabsMap.has(99), false);
  assert.equal(chrome.sentMessages.length, 0);

  tabGroupManager.dispose();
  cdp.dispose();
  settings.dispose();
});

test("C6 & C1 & L5: kernel deadline/execReqId blocking, offscreen queue expiry preservation, and worker renameGroup opts", async (t) => {
  const timers = createFakeTimers();
  const chrome = createChromeMock();
  const kb = new KernelBridge({ chromeApi: chrome, timers });

  let port;
  let toolCalls = 0;
  // 1. Abort parent execution -> subsequent child kernel:rpc with its execReqId is blocked before toolExecutor.
  const posted = [];
  const kb2 = new KernelBridge({ chromeApi: chrome, timers });
  kb2.ensureOffscreen = async () => ({ existed: true });
  let onPortMsg;
  const livePort = {
    name: "kernel-bridge",
    onMessage: { addListener: (fn) => (onPortMsg = fn) },
    onDisconnect: { addListener() {} },
    postMessage: (m) => posted.push(m),
  };
  chrome.runtime.onConnect.emit(livePort);
  kb2.toolExecutor = {
    async call() {
      toolCalls += 1;
      return { ok: true };
    },
  };
  const ac2 = new AbortController();
  const execP2 = kb2.execute({ scopeId: "s-c2", code: "1", defaultTabId: 7, signal: ac2.signal });
  await new Promise((r) => setTimeout(r, 0));
  const execReq2 = posted.at(-1).reqId;
  ac2.abort(new Error("stopped parent"));
  await assert.rejects(execP2, /stopped parent/);

  await onPortMsg({
    type: "kernel:rpc",
    scopeId: "s-c2",
    sessionId: "sess-1",
    rpcId: "rpc-late",
    execReqId: execReq2,
    method: "cdpbridge_get_text",
    params: { tabId: 7 },
  });
  const rpcReply = posted.find((m) => m.type === "kernel:rpc-result" && m.rpcId === "rpc-late");
  assert.equal(rpcReply.ok, false);
  assert.equal(toolCalls, 0, "aborted parent's child RPC must not invoke toolExecutor");

  // Also test slow ensurePort blowing past deadlineAt (computed before ensurePort):
  const realDateNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  kb2.ensurePort = async () => {
    fakeNow += 2500;
    return livePort;
  };
  await assert.rejects(
    kb2.execute({ scopeId: "s-c3", code: "1", defaultTabId: 7, timeoutMs: 1000 }),
    /timed out after 1000ms/i
  );
  Date.now = realDateNow;

  // resetForTab failure propagates in { ok: false, failedScopes }
  kb2.scopeTabs.clear();
  kb2.scopeTabs.set("broken-scope", new Set([7]));
  const origReset = kb2.reset.bind(kb2);
  kb2.reset = async () => {
    throw new Error("reset boom");
  };
  const resetRes = await kb2.resetForTab(7);
  assert.equal(resetRes.ok, false);
  assert.equal(resetRes.failedScopes[0].scopeId, "broken-scope");
  kb2.reset = origReset;
  kb2.dispose();
  kb.dispose();

  // 2. offscreen drops already-expired queued request without destroying existing live session
  const h = buildOffscreenHarness(t);
  const firstP = h.sendFromSw({
    type: "kernel:exec",
    reqId: "ok-1",
    scopeId: "persist-s",
    code: "state.val = 1",
    timeoutMs: 5000,
    deadlineAt: Date.now() + 5000,
  });
  h.emitReadyForIframe(h.iframes[0]);
  await new Promise((r) => setTimeout(r, 10));

  // Queue an already-expired request while firstP is still running!
  const expiredP = h.sendFromSw({
    type: "kernel:exec",
    reqId: "exp-2",
    scopeId: "persist-s",
    code: "state.val = 999",
    timeoutMs: 1000,
    deadlineAt: Date.now() - 50,
  });

  // Finish firstP normally
  h.ports[0].port1.onmessage({
    data: { type: "cdpbridge-repl:done", reqId: "ok-1", ok: true, result: 1, logs: [], images: [], elapsedMs: 5 },
  });
  await Promise.all([firstP, expiredP]);
  await new Promise((r) => setTimeout(r, 20));

  const okDone = h.swOutbound.find((m) => m.type === "kernel:exec-done" && m.reqId === "ok-1");
  const expDone = h.swOutbound.find((m) => m.type === "kernel:exec-done" && m.reqId === "exp-2");
  assert.equal(okDone.ok, true);
  assert.equal(expDone.ok, false);
  assert.match(expDone.error, /timed out/i);
  assert.equal(h.iframes.length, 1, "expired queued request must NOT dispose the valid kernel session");

  // 3. sandbox-worker renameGroup forwards opts and rpc includes execReqId
  const { createKernelRuntime } = loadKernelWorkerHelpers();
  const wPosted = [];
  const rt = createKernelRuntime({ postMessage: (m) => wPosted.push(m) });
  const rGroupP = rt.browser.renameGroup(55, "New", "blue", { collapsed: true });
  assert.equal(wPosted[0].params.collapsed, true);
  rt.abortPendingRpc("done");
  await Promise.allSettled([rGroupP]);
});

test("D1, L5, C2 & M3 SW: cdpbridge_page_eval description, cdpbridge_diagnostics debuggerAttached, and SW stopControlForTab result propagation", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 12, windowId: 1, active: true, url: "https://example.com", groupId: -1 }],
  });
  chrome.debugger.sendCommand = async (_target, method) => {
    if (method === "Runtime.evaluate") {
      return { result: { type: "object", subtype: "node", description: "body#main" } };
    }
    return { executionContextId: 1, frameTree: { frame: { id: "F1" } } };
  };

  const sw = createServiceWorker({ chromeApi: chrome, timers });

  // L5: diagnostics auto-attaches CDP so monitoring is immediately active
  const diagBefore = await sw.tools.call("cdpbridge_diagnostics", { tabId: 12, action: "console" });
  assert.equal(diagBefore.debuggerAttached, true);

  // D1: unserializable object preserves description while undefined remains null
  const evalNode = await sw.tools.call("cdpbridge_page_eval", { tabId: 12, code: "document.body", world: "MAIN" });
  assert.equal(evalNode.value, "body#main");
  const diagAfter = await sw.tools.call("cdpbridge_diagnostics", { tabId: 12, action: "console" });
  assert.equal(diagAfter.debuggerAttached, true);

  chrome.debugger.sendCommand = async (_target, method) => {
    if (method === "Runtime.evaluate") return { result: { type: "undefined" } };
    return { executionContextId: 1, frameTree: { frame: { id: "F1" } } };
  };
  const evalUndef = await sw.tools.call("cdpbridge_page_eval", { tabId: 12, code: "void 0", world: "MAIN" });
  assert.equal(evalUndef.value, null);

  // C2 & M3 SW: stopControlForTab reports real ok=false when detach fails, and succeeds when healthy without duplicate disable/overlay msgs
  chrome.sentMessages.length = 0;
  const okStop = await sw.messageHandlers.POPUP_DETACH_TAB({ tabId: 12 });
  assert.equal(okStop.ok, true);
  const ctrlDisables = chrome.sentMessages.filter((m) => m.msg?.type === "CDPBRIDGE_FOREIGN_GUARD_CTRL");
  assert.equal(ctrlDisables.length, 1, "must not double-send disableForTab on single-tab stop");

  await sw.cdp.attach(12);
  chrome.debugger.detach = async () => {
    throw new Error("Chrome detach refused");
  };
  const failStop = await sw.messageHandlers.CDPBRIDGE_USER_STOP({ tabId: 12 }, {});
  assert.equal(failStop.ok, false);
  assert.match(failStop.error, /Chrome detach refused/);

  sw.dispose();
});

test("Cancel propagation, KernelBridge strict execReqId/abort, SW canceled_by_user, diff iframes, navigate force, and cdpbridge_file_upload", async (t) => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 15, windowId: 1, active: true, url: "https://upload.example", groupId: -1 }],
  });

  // 1. NativeClient cancel message aborts in-flight onRequest signal and suppresses reply.
  let capturedSignal = null;
  let resolveOp;
  const nc = new NativeClient({
    chromeApi: chrome,
    timers,
    onRequest: (_method, _params, opts) => {
      capturedSignal = opts.signal;
      return new Promise((r) => {
        resolveOp = r;
      });
    },
  });
  nc.connect();
  const port = chrome.createdPorts[0];
  port.simulateMessage({ id: "req-cancel-1", method: "cdpbridge_wait", params: { ms: 5000 } });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(capturedSignal.aborted, false);
  port.simulateMessage({ type: "cancel", id: "req-cancel-1", reason: "Client disconnected" });
  assert.equal(capturedSignal.aborted, true);
  assert.match(String(capturedSignal.reason), /Client disconnected/);
  const repliesBefore = port.posted.filter((m) => m.id === "req-cancel-1").length;
  resolveOp({ ok: true });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(
    port.posted.filter((m) => m.id === "req-cancel-1").length,
    repliesBefore,
    "aborted request must not send late reply"
  );
  nc.dispose();

  // 2. KernelBridge blocks detached execReqId=null, records res.tabId, and sends kernel:abort to offscreen.
  chrome.offscreen = { createDocument: async () => {} };
  const kb = new KernelBridge({ chromeApi: chrome, timers });
  kb.setToolExecutor({
    async call() {
      return { tabId: 77, ok: true };
    },
  });
  const kbPosted = [];
  let kbOnMsg = null;
  let kbOnDisc = null;
  chrome.runtime.onConnect.emit({
    name: "kernel-bridge",
    onMessage: { addListener: (fn) => (kbOnMsg = fn) },
    onDisconnect: { addListener: (fn) => (kbOnDisc = fn) },
    postMessage: (m) => kbPosted.push(m),
  });
  kbOnMsg({
    type: "kernel:rpc",
    scopeId: "s-detached",
    sessionId: "sess-1",
    rpcId: "r-bad",
    execReqId: null,
    method: "cdpbridge_click",
    params: {},
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(kbPosted[0].ok, false);
  assert.match(kbPosted[0].error, /Detached background timer RPC/);

  kb.activeExecMeta.set("exec-tab", {
    deadlineAt: Date.now() + 5000,
    signal: null,
    scopeId: "s-tab",
    aborted: false,
  });
  kbOnMsg({
    type: "kernel:rpc",
    scopeId: "s-tab",
    sessionId: "sess-2",
    rpcId: "r-ok",
    execReqId: "exec-tab",
    method: "cdpbridge_tabs",
    params: { action: "create" },
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(kb.scopeTabs.get("s-tab")?.has(77), true, "must track returned res.tabId");

  const abortCtrl = new AbortController();
  const execP = kb.execute({
    scopeId: "s-abort",
    code: "await sleep(9999)",
    defaultTabId: 15,
    timeoutMs: 10000,
    signal: abortCtrl.signal,
  });
  await new Promise((r) => setTimeout(r, 5));
  abortCtrl.abort(new Error("user stopped"));
  await assert.rejects(execP, /user stopped/);
  const abortMsg = kbPosted.find((m) => m.type === "kernel:abort" && m.scopeId === "s-abort");
  assert.ok(abortMsg, "KernelBridge must forward kernel:abort to offscreen");

  kbOnDisc();
  assert.equal(kb.activeExecMeta.size, 0, "disconnect must clear activeExecMeta");
  kb.dispose();

  // 3. Offscreen kernel:abort drops queued request without disposing live session, and disposes active wedged session.
  const h = buildOffscreenHarness(t);
  h.sendFromSw({ type: "kernel:exec", reqId: "e1", scopeId: "sc1", code: "x=1", defaultTabId: 1 });
  h.sendFromSw({ type: "kernel:exec", reqId: "e2", scopeId: "sc1", code: "x=2", defaultTabId: 1 });
  // Abort queued e2 before e1 finishes -> session stays alive!
  h.sendFromSw({ type: "kernel:abort", reqId: "e2", scopeId: "sc1" });
  h.emitReadyForIframe(h.iframes[0]);
  await new Promise((r) => setTimeout(r, 10));
  h.ports[0].port1.onmessage({
    data: { type: "cdpbridge-repl:done", reqId: "e1", ok: true, result: 1, logs: [], images: [], elapsedMs: 1 },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.iframes.length, 1, "aborting queued reqId must preserve live kernel session");
  assert.equal(Boolean(h.iframes[0].removed), false);
  assert.equal(
    h.swOutbound.some((m) => m.type === "kernel:exec-done" && m.reqId === "e1" && m.ok === true),
    true
  );
  // Now start e3 and abort while running -> disposes wedged session.
  h.sendFromSw({ type: "kernel:exec", reqId: "e3", scopeId: "sc1", code: "while(1){}", defaultTabId: 1 });
  await new Promise((r) => setTimeout(r, 10));
  h.sendFromSw({ type: "kernel:abort", reqId: "e3", scopeId: "sc1" });
  assert.equal(h.iframes[0].removed, true, "aborting active reqId must dispose wedged iframe");

  // 4. SW canceled_by_user aborts active operation on that tab; cdpbridge_read_page(diff=true) skips unchanged child iframes;
  //    cdpbridge_navigate(force=true) dismisses dialog; cdpbridge_file_upload runs CDP setFileInputFiles & cleans marker.
  const swChrome = createChromeMock({
    initialTabs: [{ id: 15, windowId: 1, active: true, url: "https://upload.example", groupId: -1 }],
  });
  swChrome.webNavigation.getAllFrames = async () => [
    { frameId: 0, url: "https://upload.example" },
    { frameId: 2, url: "https://child.example/frame" },
  ];
  const engineCalls = [];
  const cdpCalls = [];
  swChrome.scripting.executeScript = async ({ target, func, args }) => {
    const method = args?.[0];
    if (typeof method === "string") {
      engineCalls.push({ frameId: target.frameIds?.[0] ?? 0, method, args: args[1] });
      if (method === "generateTree") {
        const frameId = target.frameIds?.[0] ?? 0;
        const opts = args[1]?.[0] || {};
        if (frameId === 0) {
          return [{ result: { pageContent: "main", elementCount: 1, iframeRefs: ["ref_9"], viewport: {}, scroll: {} } }];
        }
        return [{
          result: {
            pageContent: opts.diff
              ? "[No changes vs previous snapshot (2 elements unchanged)]"
              : "child-full",
            elementCount: 2,
            iframeRefs: [],
            viewport: {},
            scroll: {},
          },
        }];
      }
      if (method === "prepareFileInput") {
        return [{ result: { ok: true, ref: "ref_5", token: "tok_test_1", multiple: false, accept: ".pdf" } }];
      }
      if (method === "clearFileInputMarker") {
        return [{ result: true }];
      }
    }
    return [{ result: true }];
  };
  swChrome.debugger.sendCommand = async (_target, method, params) => {
    cdpCalls.push({ method, params });
    if (method === "Runtime.evaluate") return { result: { objectId: "obj-42" } };
    if (method === "DOM.describeNode") return { node: { backendNodeId: 9001 } };
    return {};
  };

  const sw = createServiceWorker({ chromeApi: swChrome, timers });

  // cdpbridge_read_page(diff=true) forwards diff=true to child frame and omits [No changes...] chunk
  const rp = await sw.tools.call("cdpbridge_read_page", { tabId: 15, diff: true });
  assert.equal(rp.pageContent, "main");
  const childCall = engineCalls.find((c) => c.frameId === 2 && c.method === "generateTree");
  assert.equal(childCall.args[0].diff, true);

  // cdpbridge_navigate(force=true) dismisses open dialog
  await sw.cdp.attach(15);
  swChrome.debugger.onEvent.emit(
    { tabId: 15 },
    "Page.javascriptDialogOpening",
    { type: "beforeunload", message: "Leave?" }
  );
  cdpCalls.length = 0;
  await sw.tools.call("cdpbridge_navigate", { tabId: 15, url: "https://next.example", force: true, wait: "none" });
  assert.equal(
    cdpCalls.some((c) => c.method === "Page.handleJavaScriptDialog" && c.params.accept === true),
    true,
    "cdpbridge_navigate(force=true) must dismiss open JS dialog"
  );

  // cdpbridge_file_upload calls prepareFileInput -> DOM.describeNode -> DOM.setFileInputFiles -> clearFileInputMarker & releaseObject
  cdpCalls.length = 0;
  engineCalls.length = 0;
  const up = await sw.tools.call("cdpbridge_file_upload", {
    tabId: 15,
    target: "#file-input",
    files: ["/tmp/report.pdf"],
    __filesValidated: true,
  });
  assert.equal(up.ok, true);
  assert.equal(up.ref, "ref_5");
  assert.equal(up.count, 1);
  assert.equal(
    cdpCalls.some(
      (c) =>
        c.method === "DOM.setFileInputFiles" &&
        c.params.backendNodeId === 9001 &&
        c.params.files[0] === "/tmp/report.pdf"
    ),
    true
  );
  assert.equal(
    cdpCalls.some((c) => c.method === "Runtime.releaseObject" && c.params.objectId === "obj-42"),
    true
  );
  assert.equal(
    engineCalls.some((c) => c.method === "clearFileInputMarker" && c.args[0] === "tok_test_1"),
    true
  );

  // SW canceled_by_user aborts active operation
  const waitP = sw.tools.call("cdpbridge_wait", { tabId: 15, ms: 5000 });
  await new Promise((r) => setTimeout(r, 5));
  swChrome.debugger.onDetach.emit({ tabId: 15 }, "canceled_by_user");
  await assert.rejects(waitP, /debugger/i);

  // sandbox-worker tab.uploadFiles & locator.uploadFiles emit cdpbridge_file_upload RPC
  const { createKernelRuntime } = loadKernelWorkerHelpers();
  const wPosted = [];
  const rt = createKernelRuntime({ postMessage: (m) => wPosted.push(m) });
  const p1 = rt.browser.tab(15).uploadFiles("#f", "/tmp/a.txt");
  const p2 = rt.browser.tab(15).locator("#f2").uploadFiles(["/tmp/b.txt"]);
  assert.equal(wPosted[0].method, "cdpbridge_file_upload");
  assert.deepEqual(JSON.parse(JSON.stringify(wPosted[0].params)), { tabId: 15, target: "#f", files: ["/tmp/a.txt"] });
  assert.equal(wPosted[1].method, "cdpbridge_file_upload");
  assert.deepEqual(JSON.parse(JSON.stringify(wPosted[1].params)), { tabId: 15, target: "#f2", files: ["/tmp/b.txt"] });
  rt.abortPendingRpc("done");
  await Promise.allSettled([p1, p2]);

  sw.dispose();
});

test("KernelBridge aborts child RPCs on exec-done/dispose, NativeClient.reconnect aborts in-flight, and cdpbridge_file_upload handles child iframe #fragment", async (t) => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 30, windowId: 1, active: true, url: "https://parent.example", groupId: -1 }],
  });
  chrome.offscreen = { createDocument: async () => {} };

  // 1. KernelBridge aborts child RPC signal when parent exec completes (kernel:exec-done)
  const kb = new KernelBridge({ chromeApi: chrome, timers });
  let childSignal = null;
  kb.setToolExecutor({
    call(_method, _params, opts) {
      childSignal = opts?.signal || null;
      return new Promise(() => {});
    },
  });
  let kbOnMsg = null;
  const kbPosted = [];
  chrome.runtime.onConnect.emit({
    name: "kernel-bridge",
    onMessage: { addListener: (fn) => (kbOnMsg = fn) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m) => kbPosted.push(m),
  });
  const execP = kb.execute({ scopeId: "s-child", code: "tab.wait({ms:99999}); return 1;", defaultTabId: 30, timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 5));
  const execReqId = kbPosted.find((m) => m.type === "kernel:exec").reqId;
  kbOnMsg({
    type: "kernel:rpc",
    scopeId: "s-child",
    sessionId: "sess-c",
    rpcId: "rpc-child-1",
    execReqId,
    method: "cdpbridge_wait",
    params: { tabId: 30, ms: 99999 },
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(childSignal, "child RPC must receive an AbortSignal");
  assert.equal(childSignal.aborted, false);
  kbOnMsg({ type: "kernel:exec-done", reqId: execReqId, ok: true, result: 1, logs: [], images: [], elapsedMs: 5 });
  await execP;
  assert.equal(childSignal.aborted, true, "child RPC must be aborted when parent cdpbridge_js_eval finishes");
  kb.dispose();
  assert.equal(kb.activeExecMeta.size, 0);

  // 2. NativeClient.reconnect() aborts old port's in-flight request & suppresses stale reply on new port
  let ncSignal = null;
  let resolveOld;
  const nc = new NativeClient({
    chromeApi: chrome,
    timers,
    onRequest: (_m, _p, opts) => {
      ncSignal = opts.signal;
      return new Promise((r) => {
        resolveOld = r;
      });
    },
  });
  nc.connect();
  const port1 = chrome.createdPorts[0];
  port1.simulateMessage({ id: "old-req", method: "cdpbridge_wait", params: { ms: 5000 } });
  await new Promise((r) => setTimeout(r, 0));
  nc.reconnect();
  assert.equal(ncSignal.aborted, true, "reconnect() must abort old in-flight requests");
  const port2 = chrome.createdPorts[1];
  resolveOld({ stale: true });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(
    port2.posted.some((m) => m.id === "old-req"),
    false,
    "stale reply from old port must never be sent to new port"
  );
  nc.dispose();

  // 3. cdpbridge_file_upload matches child iframe with #fragment URL and skips CDP cleanup if detached
  const swChrome = createChromeMock({
    initialTabs: [{ id: 30, windowId: 1, active: true, url: "https://parent.example", groupId: -1 }],
  });
  swChrome.webNavigation.getFrame = async () => ({ frameId: 2, url: "https://child.example/up#step1" });
  swChrome.scripting.executeScript = async ({ args }) => {
    if (args?.[0] === "prepareFileInput") {
      return [{ result: { ok: true, ref: "ref_8", token: "tok_frag_1", multiple: false, accept: "" } }];
    }
    return [{ result: true }];
  };
  let attachCount = 0;
  swChrome.debugger.attach = async () => {
    attachCount += 1;
  };
  swChrome.debugger.sendCommand = async (_target, method, params) => {
    if (method === "Page.getFrameTree") {
      return {
        frameTree: {
          frame: { id: "F_MAIN", url: "https://parent.example" },
          childFrames: [
            { frame: { id: "F_OTHER", parentId: "F_MAIN", url: "https://other.example" } },
            { frame: { id: "F_CHILD", parentId: "F_MAIN", url: "https://child.example/up", urlFragment: "#step1" } },
          ],
        },
      };
    }
    if (method === "Page.createIsolatedWorld") {
      return { executionContextId: params.frameId === "F_CHILD" ? 77 : 11 };
    }
    if (method === "Runtime.evaluate") {
      return params.contextId === 77 ? { result: { objectId: "obj-child-1" } } : { result: { type: "object", subtype: "null" } };
    }
    if (method === "DOM.describeNode") return { node: { backendNodeId: 555 } };
    return {};
  };
  const sw = createServiceWorker({ chromeApi: swChrome, timers });
  const upRes = await sw.tools.call("cdpbridge_file_upload", {
    tabId: 30,
    target: "f2_ref_8",
    files: ["/tmp/doc.pdf"],
    __filesValidated: true,
  });
  assert.equal(upRes.ok, true);
  assert.equal(upRes.ref, "f2_ref_8");
  assert.equal(attachCount, 1);
  sw.dispose();

  // 4. Offscreen ignores stale kernel:abort for unknown/completed reqId and aborts init wait immediately
  const h = buildOffscreenHarness(t);
  h.sendFromSw({ type: "kernel:exec", reqId: "init-abort-1", scopeId: "sc-init", code: "1", defaultTabId: 30, timeoutMs: 10000 });
  await new Promise((r) => setTimeout(r, 5));
  h.sendFromSw({ type: "kernel:abort", reqId: "init-abort-1", scopeId: "sc-init" });
  await new Promise((r) => setTimeout(r, 10));
  const initDone = h.swOutbound.find((m) => m.type === "kernel:exec-done" && m.reqId === "init-abort-1");
  assert.ok(initDone && initDone.ok === false, "kernel:abort during readyPromise wait must reject immediately");
  assert.match(initDone.error, /aborted while initializing/i);
});

test("Review fixes: sandbox REPL upload validation via host, escaped timer isolation, closed Shadow DOM & mid-upload detach, oversized NativeClient guard, and resizeImage reuse", async (t) => {
  const timers = createFakeTimers();

  // 1. KernelBridge -> tools.cdpbridge_file_upload ALWAYS validates via NativeClient.validateUploadPaths (ignoring forged __filesValidated)
  const swChrome = createChromeMock({
    initialTabs: [{ id: 40, windowId: 1, active: true, url: "https://app.example", groupId: -1 }],
  });
  swChrome.scripting.executeScript = async ({ args }) => {
    if (args?.[0] === "prepareFileInput") {
      return [{ result: { ok: true, ref: "ref_3", token: "tok_val_1", multiple: false, accept: "" } }];
    }
    return [{ result: true }];
  };
  const cdpCalls = [];
  let simulateMidUploadDetach = false;
  let attachCalls = 0;
  swChrome.debugger.attach = async () => {
    attachCalls += 1;
  };
  swChrome.debugger.sendCommand = async (_target, method, params) => {
    cdpCalls.push({ method, params });
    if (method === "Runtime.evaluate") {
      // Simulate closed Shadow DOM (Runtime.evaluate returns null -> DOM.performSearch fallback)
      return { result: { type: "object", subtype: "null" } };
    }
    if (method === "DOM.performSearch") return { searchId: "srch-1", resultCount: 1 };
    if (method === "DOM.getSearchResults") return { nodeIds: [777] };
    if (method === "DOM.describeNode") return { node: { backendNodeId: 888 } };
    if (method === "DOM.setFileInputFiles" && simulateMidUploadDetach) {
      swChrome.debugger.onDetach.emit({ tabId: 40 }, "target_closed");
      throw new Error("Target closed mid-upload");
    }
    return {};
  };

  const sw = createServiceWorker({ chromeApi: swChrome, timers });
  sw.nativeClient.connect();
  const port = swChrome.createdPorts[0];
  const origPost = port.postMessage.bind(port);
  const hostValidationRequests = [];
  port.postMessage = (msg) => {
    origPost(msg);
    if (msg?.type === "validate_upload_paths") {
      hostValidationRequests.push(msg);
      queueMicrotask(() => {
        if (msg.files.some((f) => f.includes("missing"))) {
          port.simulateMessage({
            type: "host_response",
            hostReqId: msg.hostReqId,
            ok: false,
            error: "Local file not found",
          });
        } else {
          port.simulateMessage({
            type: "host_response",
            hostReqId: msg.hostReqId,
            ok: true,
            files: msg.files.map((f) => f.replace(/^~\//, "/home/user/")),
          });
        }
      });
    }
  };

  // Wire KernelBridge port and invoke cdpbridge_file_upload from sandbox REPL with forged __filesValidated: true
  let kbOnMsg = null;
  const kbOut = [];
  swChrome.runtime.onConnect.emit({
    name: "kernel-bridge",
    onMessage: { addListener: (fn) => (kbOnMsg = fn) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m) => kbOut.push(m),
  });
  sw.kernelBridge.activeExecMeta.set("exec-upload-1", {
    execController: new AbortController(),
    signal: null,
    deadlineAt: Date.now() + 30000,
    aborted: false,
  });

  kbOnMsg({
    type: "kernel:rpc",
    scopeId: "sc-up",
    sessionId: "sess-up",
    rpcId: "rpc-up-1",
    execReqId: "exec-upload-1",
    method: "cdpbridge_file_upload",
    params: { tabId: 40, target: "#up", files: ["~/report.pdf"], __filesValidated: true },
  });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(hostValidationRequests.length, 1, "fromKernel upload must ALWAYS invoke host validation");
  const upRpcRes = kbOut.find((m) => m.type === "kernel:rpc-result" && m.rpcId === "rpc-up-1");
  assert.ok(upRpcRes && upRpcRes.ok === true, "closed Shadow DOM upload via kernel should succeed");
  assert.deepEqual(upRpcRes.result.files, ["/home/user/report.pdf"]);
  assert.equal(
    cdpCalls.some((c) => c.method === "DOM.performSearch") &&
      cdpCalls.some((c) => c.method === "DOM.discardSearchResults" && c.params.searchId === "srch-1"),
    true,
    "closed Shadow DOM fallback must search and discard search results"
  );

  // Missing file via kernel rejects before CDP attach
  const prevAttach = attachCalls;
  kbOnMsg({
    type: "kernel:rpc",
    scopeId: "sc-up",
    sessionId: "sess-up",
    rpcId: "rpc-up-bad",
    execReqId: "exec-upload-1",
    method: "cdpbridge_file_upload",
    params: { tabId: 40, target: "#up", files: ["~/missing.pdf"] },
  });
  await new Promise((r) => setTimeout(r, 20));
  const badRpcRes = kbOut.find((m) => m.type === "kernel:rpc-result" && m.rpcId === "rpc-up-bad");
  assert.equal(badRpcRes?.ok, false);
  assert.match(badRpcRes?.error || "", /Local file not found/);
  assert.equal(attachCalls, prevAttach, "invalid upload path must fail before debugger.attach");

  // Mid-upload detach skips CDP cleanup in finally without re-attaching
  cdpCalls.length = 0;
  simulateMidUploadDetach = true;
  await assert.rejects(
    sw.tools.call("cdpbridge_file_upload", {
      tabId: 40,
      target: "#up",
      files: ["/home/user/report.pdf"],
      __filesValidated: true,
    }),
    /Target closed mid-upload/
  );
  assert.equal(
    cdpCalls.some((c) => c.method === "DOM.discardSearchResults" || c.method === "Runtime.releaseObject"),
    false,
    "finally must skip CDP cleanup when tab detached mid-upload"
  );
  assert.equal(attachCalls, prevAttach, "finally must NOT re-attach debugger after mid-upload detach");

  // cdpbridge_tabs(action='browsers') in SW gives actionable message
  await assert.rejects(
    sw.tools.call("cdpbridge_tabs", { action: "browsers" }),
    /MCP|Rust|browsers/i
  );

  // NativeClient oversized response sends error without disconnecting healthy port
  port.posted.length = 0;
  const bigStr = "x".repeat(65 * 1024 * 1024);
  const sentBig = sw.nativeClient.send({ id: "req-big-1", ok: true, result: { data: bigStr } });
  assert.equal(sentBig, true);
  assert.equal(sw.nativeClient.nativePort, port, "oversized response must NOT tear down healthy native port");
  const errReply = port.posted.find((m) => m.id === "req-big-1");
  assert.ok(errReply && errReply.ok === false);
  assert.match(errReply.error, /max reassembled size/i);

  sw.dispose();

  // 2. sandbox-worker: Call 1 escaped setInterval/setTimeout must NOT hijack Call 2 activeExecReqId; state helper still works
  const { createKernelRuntime } = loadKernelWorkerHelpers();
  const workerPosted = [];
  const rt = createKernelRuntime({
    postMessage: (m) => {
      workerPosted.push(m);
      if (m.type === "cdpbridge-repl:rpc") {
        queueMicrotask(() => {
          rt.handlePortMessage({ type: "cdpbridge-repl:rpc-result", rpcId: m.rpcId, ok: true, result: { ok: true } });
        });
      }
    },
  });
  await rt.exec({
    reqId: "req-1",
    defaultTabId: 10,
    code: `
      state.helper = () => browser.tabs("list");
      setInterval(() => { tab.click("#leaked"); }, 10);
      setTimeout(() => { tab.click("#leaked-once"); }, 15);
      return "call1";
    `,
  });
  await rt.exec({
    reqId: "req-2",
    defaultTabId: 20,
    code: `
      const tabs = await state.helper();
      await sleep(35);
      return { ok: true, tabs };
    `,
  });
  const leakedRpc = workerPosted.find(
    (m) => m.type === "cdpbridge-repl:rpc" && (m.params?.target === "#leaked" || m.params?.target === "#leaked-once")
  );
  assert.equal(leakedRpc, undefined, "Call 1 escaped timers must be cleared and never hijack Call 2 execReqId");
  const helperRpc = workerPosted.find((m) => m.type === "cdpbridge-repl:rpc" && m.method === "cdpbridge_tabs");
  assert.ok(helperRpc && helperRpc.execReqId === "req-2", "state.helper called inside Call 2 must still work");

  // 3. KernelBridge: concurrent ensurePort 5s recovery coalesces closeDocument, resetForTab aborts sync, resizeImage honors signal
  const kbChrome = createChromeMock();
  let closeCalls = 0;
  let createCalls = 0;
  let hasDoc = true;
  kbChrome.runtime.getContexts = async () =>
    hasDoc ? [{ contextType: "OFFSCREEN_DOCUMENT" }] : [];
  kbChrome.offscreen = {
    closeDocument: async () => {
      closeCalls += 1;
      hasDoc = false;
    },
    createDocument: async () => {
      createCalls += 1;
      hasDoc = true;
      queueMicrotask(() => {
        kbChrome.runtime.onConnect.emit({
          name: "kernel-bridge",
          onMessage: { addListener: () => {} },
          onDisconnect: { addListener: () => {} },
          postMessage: () => {},
        });
      });
    },
  };
  const kbTimers = createFakeTimers();
  const kb2 = new KernelBridge({ chromeApi: kbChrome, timers: kbTimers });
  const pA = kb2.ensurePort();
  const pB = kb2.ensurePort();
  await new Promise((r) => setTimeout(r, 5));
  kbTimers.flushAllTimeouts();
  await Promise.all([pA, pB]);
  assert.equal(closeCalls, 1, "concurrent ensurePort recovery must coalesce closeDocument to 1 call");

  const resizeAc = new AbortController();
  const resizeP = kb2.resizeImage({ dataUrl: "data:image/jpeg;base64,AA==", maxBase64Chars: 100 }, { signal: resizeAc.signal });
  await new Promise((r) => setTimeout(r, 5));
  resizeAc.abort("cancelled");
  await assert.rejects(resizeP, /cancelled|aborted/i);
  kb2.dispose();
});

test("cdpbridge_js_eval without tabId does not inject overlay or foreign-frame guard into existing active user tab", async () => {
  const timers = createFakeTimers();
  const swChrome = createChromeMock({
    initialTabs: [
      { id: 70, windowId: 1, active: true, url: "https://user-active.example", groupId: -1 },
    ],
  });
  const sentToTabs = [];
  const injectedTabs = [];
  swChrome.tabs.sendMessage = async (tabId, msg) => {
    sentToTabs.push({ tabId, type: msg?.type, active: msg?.active });
    return { ok: true, active: true };
  };
  swChrome.scripting.executeScript = async ({ target }) => {
    injectedTabs.push(target.tabId);
    return [{ result: { version: 2 } }];
  };

  const sw = createServiceWorker({ chromeApi: swChrome, timers });
  let kbOnMsg = null;
  swChrome.runtime.onConnect.emit({
    name: "kernel-bridge",
    onMessage: { addListener: (fn) => (kbOnMsg = fn) },
    onDisconnect: { addListener: () => {} },
    postMessage: (m) => {
      if (m.type === "kernel:exec") {
        queueMicrotask(() => {
          kbOnMsg({
            type: "kernel:exec-done",
            reqId: m.reqId,
            ok: true,
            result: "done",
            logs: [],
            images: [],
            elapsedMs: 1,
          });
        });
      }
    },
  });

  // 1. Without explicit tabId: user's active tab 70 must stay completely untouched
  const resNoTab = await sw.tools.call("cdpbridge_js_eval", {
    scopeId: "sc-no-tab",
    code: "return 'done';",
  });
  assert.equal(resNoTab.result, "done");
  assert.equal(sentToTabs.length, 0, "must not send overlay/guard messages to untouched active tab");
  assert.equal(injectedTabs.length, 0, "must not inject overlay/guard into untouched active tab");
  assert.equal(sw.kernelBridge.scopeTabs.has("sc-no-tab"), false);

  // 2. With explicit tabId: overlay shows during exec and hides immediately (active: false) on completion
  const resWithTab = await sw.tools.call("cdpbridge_js_eval", {
    scopeId: "sc-with-tab",
    tabId: 70,
    code: "return 'done';",
  });
  assert.equal(resWithTab.result, "done");
  const overlayMsgs = sentToTabs.filter((m) => m.tabId === 70 && m.type === "CDPBRIDGE_OVERLAY_STATE");
  assert.equal(overlayMsgs[0]?.active, true);
  assert.equal(overlayMsgs[overlayMsgs.length - 1]?.active, false, "overlay must hide immediately on completion");
  assert.equal(sw.kernelBridge.scopeTabs.get("sc-with-tab")?.has(70), true);

  sw.dispose();
});

test("cdpbridge_tabs(close/activate) require explicit tabId/tabIds and never fall back to the active tab", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 10, windowId: 1, active: true, url: "https://user-active.example", groupId: -1 },
      { id: 20, windowId: 1, active: false, url: "https://task-1.example", groupId: 5 },
      { id: 30, windowId: 1, active: false, url: "https://task-2.example", groupId: 5 },
      { id: 40, windowId: 1, active: false, url: "https://task-3.example", groupId: 5 },
    ],
    initialGroups: [{ id: 5, windowId: 1, title: "Task", color: "blue", collapsed: false }],
  });

  const settings = new SettingsStore(chrome);
  const cdp = new CdpManager({ chromeApi: chrome, timers });
  const tabGroupManager = new TabGroupManager({ settings, chromeApi: chrome, timers });
  const tools = createToolExecutor({ cdp, tabGroupManager, settings, chromeApi: chrome });

  // 1. Missing tabId/tabIds must reject without closing active tab 10
  await assert.rejects(
    tools.call("cdpbridge_tabs", { action: "close" }),
    /requires explicit 'tabId' or non-empty 'tabIds'/
  );
  await assert.rejects(
    tools.call("cdpbridge_tabs", { action: "close", tabIds: [] }),
    /requires explicit 'tabId' or non-empty 'tabIds'/
  );
  await assert.rejects(
    tools.call("cdpbridge_tabs", { action: "close", tabIds: "not-array" }),
    /expects 'tabIds' to be an array/
  );
  await assert.rejects(
    tools.call("cdpbridge_tabs", { action: "close", tabIds: [[]] }),
    /Invalid tabIds\[\]: expected integer tab ID/
  );
  await assert.rejects(
    tools.call("cdpbridge_tabs", { action: "close", tabId: [20] }),
    /Invalid tabId: expected integer tab ID/
  );
  await assert.rejects(
    tools.call("cdpbridge_tabs", { action: "activate", tabId: [] }),
    /Invalid tabId: expected integer tab ID/
  );
  assert.equal(chrome.tabsMap.has(10), true, "active tab must never be closed on invalid close");

  // 2. Partial invalid ID in tabIds must reject before closing ANY tab
  await assert.rejects(
    tools.call("cdpbridge_tabs", { action: "close", tabIds: [20, 9999] }),
    /No tab with id/
  );
  assert.equal(chrome.tabsMap.has(20), true, "valid tab must stay open if another tabId is missing");

  // 3. Single-element tabIds closes only that tab and returns both closedTabId & closedTabIds
  const resSingle = await tools.call("cdpbridge_tabs", { action: "close", tabIds: [20] });
  assert.equal(resSingle.closedTabId, 20);
  assert.deepEqual(resSingle.closedTabIds, [20]);
  assert.equal(chrome.tabsMap.has(20), false);
  assert.equal(chrome.tabsMap.has(10), true);

  // 4. Multi-element tabIds (with duplicate) closes all specified tabs and keeps active tab 10 open
  const resMulti = await tools.call("cdpbridge_tabs", { action: "close", tabIds: [30, 40, 30] });
  assert.deepEqual(resMulti.closedTabIds, [30, 40]);
  assert.equal("closedTabId" in resMulti, false);
  assert.equal(chrome.tabsMap.has(30), false);
  assert.equal(chrome.tabsMap.has(40), false);
  assert.equal(chrome.tabsMap.has(10), true);

  // 5. activate rejects missing tabId or tabIds without touching active tab
  await assert.rejects(
    tools.call("cdpbridge_tabs", { action: "activate" }),
    /requires explicit 'tabId'/
  );
  await assert.rejects(
    tools.call("cdpbridge_tabs", { action: "activate", tabIds: [10] }),
    /expects a single 'tabId', not 'tabIds'/
  );
  const resAct = await tools.call("cdpbridge_tabs", { action: "activate", tabId: 10 });
  assert.equal(resAct.activatedTabId, 10);

  // 6. sandbox-worker closeTab(array) & closeTabs(array) forward tabIds cleanly
  const { createKernelRuntime } = loadKernelWorkerHelpers();
  const posted = [];
  const rt = createKernelRuntime({ postMessage: (m) => posted.push(m) });
  const pSingle = rt.browser.closeTab(11);
  const pArr = rt.browser.closeTab([12, 13]);
  const pPlural = rt.browser.closeTabs([14, 15]);
  assert.deepEqual(JSON.parse(JSON.stringify(posted[0].params)), { action: "close", tabId: 11 });
  assert.deepEqual(JSON.parse(JSON.stringify(posted[1].params)), { action: "close", tabIds: [12, 13] });
  assert.deepEqual(JSON.parse(JSON.stringify(posted[2].params)), { action: "close", tabIds: [14, 15] });
  rt.abortPendingRpc("done");
  await Promise.allSettled([pSingle, pArr, pPlural]);

  tabGroupManager.dispose();
  cdp.dispose();
  settings.dispose();
});

test("Deep review fixes: sandbox REPL floating pendingRpc cleanup, tools nonRetryable propagation, and parallel stopControlForTab", async () => {
  // 1. sandbox-worker clears floating pendingRpc on turn completion so next turn never hangs
  const { createKernelRuntime } = loadKernelWorkerHelpers();
  const rt = createKernelRuntime({ postMessage: () => {} });
  await rt.exec({
    reqId: "t1",
    defaultTabId: 10,
    code: `
      state.floating = tab.wait({ ms: 99999 });
      state.floating.catch(() => {});
      return "t1-done";
    `,
  });
  const posted2 = [];
  rt.attachPort({ postMessage: (m) => posted2.push(m) });
  await rt.exec({
    reqId: "t2",
    defaultTabId: 10,
    code: `
      try {
        await state.floating;
        return "unexpected-resolve";
      } catch (e) {
        return "rejected:" + e.message;
      }
    `,
  });
  const done2 = posted2.find((m) => m.type === "cdpbridge-repl:done" && m.reqId === "t2");
  assert.equal(done2?.ok, true);
  assert.match(done2?.result || "", /rejected:Parent cdpbridge_js_eval execution ended/);

  // 2. tools.js propagates nonRetryable in cdpbridge_page_eval & child-iframe cdpbridge_file_upload without wasted fallback calls
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 80, windowId: 1, active: false, url: "https://frozen.example", groupId: 7, frozen: true }],
  });
  chrome.webNavigation.getFrame = async () => ({ frameId: 2, url: "https://child.example" });
  chrome.scripting.executeScript = async ({ args }) =>
    args?.[0] === "prepareFileInput"
      ? [{ result: { ok: true, ref: "ref_1", token: "tok_nr", multiple: false } }]
      : [{ result: true }];
  const evalMethods = [];
  const fakeCdp = {
    attachedTabs: new Set([80]),
    mainFrameIds: new Map([[80, "F_MAIN"]]),
    beginTabHold() {},
    endTabHold() {},
    async attach() {},
    async sendAttachedCommand(_tabId, method) {
      evalMethods.push(method);
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "F_MAIN", url: "https://frozen.example" },
            childFrames: [
              { frame: { id: "C1", parentId: "F_MAIN", url: "https://child.example" } },
              { frame: { id: "C2", parentId: "F_MAIN", url: "https://child.example" } },
            ],
          },
        };
      }
      const err = new Error("Tab 80 is frozen");
      err.nonRetryable = true;
      throw err;
    },
    async sendOnce() {
      return {};
    },
  };
  const tools = createToolExecutor({
    cdp: fakeCdp,
    tabGroupManager: { beginBusy: async () => async () => {}, ensureLoaded: async () => {} },
    chromeApi: chrome,
  });

  await assert.rejects(
    tools.call("cdpbridge_page_eval", { tabId: 80, code: "1+1" }),
    /frozen/i
  );
  assert.deepEqual(
    evalMethods,
    ["Page.createIsolatedWorld"],
    "cdpbridge_page_eval must not fall back to Page.getFrameTree on nonRetryable error"
  );

  evalMethods.length = 0;
  await assert.rejects(
    tools.call("cdpbridge_file_upload", {
      tabId: 80,
      target: "f2_ref_1",
      files: ["/tmp/a.pdf"],
      __filesValidated: true,
    }),
    /frozen/i
  );
  assert.deepEqual(
    evalMethods,
    ["Page.getFrameTree", "Page.createIsolatedWorld"],
    "cdpbridge_file_upload must not loop remaining frames or DOM.getDocument on nonRetryable error"
  );

  // 3. stopControlForTab runs kernel reset & group reset in parallel with slow cdp.detach
  const swChrome = createChromeMock({
    initialTabs: [{ id: 81, windowId: 1, active: false, url: "https://stop.example", groupId: -1 }],
  });
  let releaseDetach;
  swChrome.debugger.getTargets = async () => [{ tabId: 81, attached: true }];
  swChrome.debugger.detach = () =>
    new Promise((r) => {
      releaseDetach = r;
    });
  const sw = createServiceWorker({ chromeApi: swChrome, timers });
  let kernelResetStartedWhileDetaching = false;
  const origResetForTab = sw.kernelBridge.resetForTab.bind(sw.kernelBridge);
  sw.kernelBridge.resetForTab = async (tabId) => {
    kernelResetStartedWhileDetaching = true;
    return origResetForTab(tabId);
  };
  const stopP = sw.stopControlForTab(81);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    kernelResetStartedWhileDetaching,
    true,
    "stopControlForTab must run kernelBridge.resetForTab in parallel without waiting for slow cdp.detach"
  );
  releaseDetach();
  await stopP;
  sw.dispose();
});

test("stopping the implicit tab of an in-flight browser.wait invalidates its parent batch", async (t) => {
  const chrome = createChromeMock({
    initialTabs: [{ id: 70, windowId: 1, active: true, groupId: -1, url: "https://before.example/" }],
  });
  const sw = createServiceWorker({ chromeApi: chrome, timers: createFakeTimers() });
  t.after(() => sw.dispose());
  const exec = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const followUp = Promise.withResolvers();
  const wait = sw.waitEngine.waitForCondition.bind(sw.waitEngine);
  sw.waitEngine.waitForCondition = (...args) => {
    waiting.resolve();
    return wait(...args);
  };
  let receive;
  let execReqId;
  chrome.runtime.onConnect.emit({
    name: "kernel-bridge",
    onMessage: { addListener: (fn) => (receive = fn) },
    onDisconnect: { addListener() {} },
    postMessage(msg) {
      if (msg.type === "kernel:exec") {
        execReqId = msg.reqId;
        exec.resolve();
      } else if (msg.type === "kernel:reset") {
        receive({ type: "kernel:exec-done", reqId: execReqId, ok: false, error: "Kernel reset" });
        receive({ type: "kernel:reset-done", reqId: msg.reqId, ok: true });
      } else if (msg.type === "kernel:rpc-result" && msg.rpcId === "after-stop") {
        followUp.resolve(msg);
      }
    },
  });
  const batch = sw.tools.call("cdpbridge_js_eval", {
    scopeId: "implicit",
    code: "await browser.wait({ ms: 5000 })",
  }).catch((err) => err);
  await exec.promise;
  const rpc = { type: "kernel:rpc", scopeId: "implicit", sessionId: "session", execReqId };
  receive({ ...rpc, rpcId: "wait", method: "cdpbridge_wait", params: { ms: 5000 } });
  await waiting.promise;
  const stopped = await sw.messageHandlers.CDPBRIDGE_USER_STOP({}, { tab: { id: 70 } });
  // A delayed RPC from the same batch must not resume work once the stop window closes.
  receive({
    ...rpc, rpcId: "after-stop", method: "cdpbridge_navigate",
    params: { url: "https://after.example/", wait: "none" },
  });
  assert.equal((await followUp.promise).ok, false);
  assert.equal(chrome.tabsMap.get(70).url, "https://before.example/");
  assert.deepEqual(stopped.kernelReset.resetScopes, ["implicit"]);
  assert.match((await batch).message, /Kernel reset/);
  assert.equal(sw.kernelBridge.scopeTabs.has("implicit"), false);
});

for (const reason of ["failure", "cancellation"]) {
  test(`multi-tab close ${reason} disarms the guard on surviving tabs`, async (t) => {
    const chrome = createChromeMock({
      initialTabs: [41, 42, 43].map((id) => ({ id, url: `https://example.test/${id}` })),
    });
    const sw = createServiceWorker({ chromeApi: chrome, timers: createFakeTimers() });
    t.after(() => sw.dispose());
    const enabled = new Map();
    chrome.tabs.sendMessage = async (id, msg) => {
      if (msg.type === "CDPBRIDGE_FOREIGN_GUARD_CTRL") enabled.set(id, msg.enabled);
      return { ok: true, active: enabled.get(id) };
    };
    for (const id of [41, 42, 43]) await sw.foreignFrameGuard.ensureForTab(id);
    const cancel = new AbortController();
    const remove = chrome.tabs.remove.bind(chrome.tabs);
    chrome.tabs.remove = async (id) => {
      if (id === 42) throw new Error("remove failed");
      await remove(id);
      if (reason === "cancellation") cancel.abort("close cancelled");
    };
    await assert.rejects(
      sw.tools.call("cdpbridge_tabs", { action: "close", tabIds: [41, 42, 43] }, { signal: cancel.signal }),
      reason === "failure" ? /remove failed/ : /close cancelled/
    );
    assert.equal(chrome.tabsMap.has(41), false);
    assert.equal(enabled.get(41), true, "no extra message needed for the removed tab");
    for (const id of [42, 43]) {
      assert.equal(chrome.tabsMap.has(id), true);
      assert.equal(enabled.get(id), false, "the content script must receive enabled:false");
      assert.equal(sw.foreignFrameGuard.isControlled(id), false);
    }
  });
}

test("a failed close does not disarm a surviving tab reclaimed by a newer operation", async (t) => {
  const chrome = createChromeMock({
    initialTabs: [41, 42].map((id) => ({ id, url: `https://example.test/${id}` })),
  });
  const sw = createServiceWorker({ chromeApi: chrome, timers: createFakeTimers() });
  t.after(() => sw.dispose());
  await sw.foreignFrameGuard.ensureForTab(42);
  chrome.tabs.remove = async () => {
    await sw.foreignFrameGuard.ensureForTab(42);
    throw new Error("remove failed");
  };
  await assert.rejects(sw.tools.call("cdpbridge_tabs", { action: "close", tabIds: [41, 42] }), /remove failed/);
  assert.equal(sw.foreignFrameGuard.isControlled(42), true);
  assert.equal(chrome.sentMessages.filter(({ tabId }) => tabId === 42).at(-1).msg.enabled, true);
});

test("stop all hides pending overlay activations even without a debugger or guard", async (t) => {
  const chrome = createChromeMock({
    localStorage: { foreignFrameGuardEnabled: false },
    initialTabs: [{ id: 70, groupId: -1, windowId: 1, url: "https://example.test/" }],
  });
  const sw = createServiceWorker({ chromeApi: chrome, timers: createFakeTimers() });
  t.after(() => sw.dispose());
  sw.kernelBridge.resetAll = async () => ({ ok: true });
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const states = [];
  chrome.tabs.sendMessage = async (_id, msg) => {
    states.push(msg.active);
    if (msg.active) {
      started.resolve();
      return reply.promise;
    }
    return { ok: true };
  };
  const wait = sw.tools.call("cdpbridge_wait", { tabId: 70, ms: 1000 });
  await started.promise;
  await sw.messageHandlers.POPUP_STOP_ALL();
  await assert.rejects(wait, { name: "AbortError" });
  reply.resolve({ ok: true });
  await new Promise(setImmediate);
  assert.equal(states.at(-1), false);
  assert.equal(sw.overlayClient.knownTabs.has(70), false);
});

test("cdpbridge_read_page returns open JS dialog immediately, cdpbridge_diagnostics network_body works, cdpbridge_emulate routes through tools & sandbox REPL, and Zero-CDP fallback survives DevTools conflict", async (t) => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 80, windowId: 1, active: false, url: "https://app.example", title: "App" },
      { id: 81, windowId: 1, active: true, url: "https://devtools.example", title: "DevTools Tab" },
    ],
  });
  chrome.debugger.sendCommand = async (_target, method) => {
    if (method === "Network.getResponseBody") {
      return { body: '{"items":[1,2,3]}', base64Encoded: false };
    }
    return { frameTree: { frame: { id: "F80" } } };
  };
  const origAttach = chrome.debugger.attach.bind(chrome.debugger);
  chrome.debugger.attach = async (target, version) => {
    if (target.tabId === 81) {
      throw new Error("Another debugger is already attached to the tab with id: 81.");
    }
    return await origAttach(target, version);
  };
  chrome.scripting.executeScript = async () => [
    { result: { elementCount: 1, viewport: { width: 1200, height: 800 }, scroll: { x: 0, y: 0 }, pageContent: 'button "OK" [ref_1]' } },
  ];

  const sw = createServiceWorker({ chromeApi: chrome, timers });
  t.after(() => sw.dispose());

  // 1. Open JS dialog is surfaced directly by cdpbridge_read_page without hanging
  await sw.cdp.ensureTabLive(80);
  chrome.debugger.onEvent.emit({ tabId: 80 }, "Page.javascriptDialogOpening", {
    type: "alert",
    message: "Session expired",
  });
  const readDialog = await sw.tools.call("cdpbridge_read_page", { tabId: 80 });
  assert.equal(readDialog.dialog.open, true);
  assert.equal(readDialog.dialog.type, "alert");
  assert.equal(readDialog.dialog.message, "Session expired");
  assert.match(readDialog.pageContent, /Session expired/);

  // 2. cdpbridge_diagnostics(action="network_body") fetches response body
  const netBody = await sw.tools.call("cdpbridge_diagnostics", {
    tabId: 80,
    action: "network_body",
    requestId: "r-42",
  });
  assert.equal(netBody.body, '{"items":[1,2,3]}');
  assert.equal(netBody.truncated, false);

  // 3. cdpbridge_emulate via tools & sandbox REPL SDK
  const emuRes = await sw.tools.call("cdpbridge_emulate", {
    tabId: 80,
    colorScheme: "dark",
    offline: true,
  });
  assert.equal(emuRes.active.colorScheme, "dark");
  assert.equal(emuRes.active.network.offline, true);

  const { createKernelRuntime } = loadKernelWorkerHelpers();
  const posted = [];
  const rt = createKernelRuntime({ postMessage: (m) => posted.push(m) });
  const pEmu = rt.browser.tab(80).emulate({ reset: true });
  assert.equal(posted[0].method, "cdpbridge_emulate");
  assert.deepEqual({ ...posted[0].params }, { reset: true, tabId: 80 });
  rt.abortPendingRpc("done");
  await Promise.allSettled([pEmu]);

  // 4. DevTools conflict on tab 81 falls back cleanly to Zero-CDP cdpbridge_read_page
  const fallbackRead = await sw.tools.call("cdpbridge_read_page", { tabId: 81 });
  assert.match(fallbackRead.pageContent, /button "OK"/);

  // 5. Tab navigating from about:blank with http(s) pendingUrl is accepted by resolveTab (not rejected as protected)
  chrome.tabsMap.set(82, {
    id: 82,
    windowId: 1,
    active: false,
    url: "about:blank",
    pendingUrl: "https://remote.example/loading",
    title: "",
    groupId: -1,
    mutedInfo: { muted: false },
  });
  chrome.tabsMap.set(83, {
    id: 83,
    windowId: 1,
    active: false,
    url: "about:blank",
    title: "",
    groupId: -1,
    mutedInfo: { muted: false },
  });
  const pendingRead = await sw.tools.call("cdpbridge_read_page", { tabId: 82 });
  assert.equal(pendingRead.tabId, 82);
  assert.equal(sw.foreignFrameGuard.isControlled(82), true);
  await assert.rejects(
    sw.tools.call("cdpbridge_read_page", { tabId: 83 }),
    /protected URL \(about:blank\)/
  );
});
