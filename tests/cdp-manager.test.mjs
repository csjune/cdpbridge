import test from "node:test";
import assert from "node:assert/strict";
import { createChromeMock, createFakeTimers } from "./helpers/chrome-mock.mjs";
import { CdpManager, IDLE_DETACH_MS } from "../extension/background/cdp-manager.js";
import { InputController } from "../extension/background/cdp/input-controller.js";
import { ScreenshotController } from "../extension/background/cdp/screenshot-controller.js";
import { resolveKeyDescriptor, modifierMask } from "../extension/background/cdp/key-map.js";
import { DiagnosticsStore } from "../extension/background/cdp/diagnostics-store.js";
import { OverlayClient } from "../extension/background/overlay-client.js";
import { ForeignFrameGuard } from "../extension/background/foreign-frame-guard.js";
import { createDomBridge } from "../extension/background/dom-bridge.js";
import { OperationRunner } from "../extension/background/operation-runner.js";
import { createToolExecutor } from "../extension/background/tools.js";
import { SettingsStore } from "../extension/background/shared/settings.js";
import { isProtectedUrl, normalizeNavigableUrl } from "../extension/background/shared/url-utils.js";

test("key-map resolves F1-F12, shifted symbols, and macOS ControlOrMeta", () => {
  const f5 = resolveKeyDescriptor("F5", []);
  assert.deepEqual({ code: f5.code, keyCode: f5.keyCode, text: f5.text }, { code: "F5", keyCode: 116, text: undefined });

  const bang = resolveKeyDescriptor("!", ["Shift"]);
  assert.equal(bang.code, "Digit1");
  assert.equal(bang.keyCode, 49);
  assert.equal(bang.text, "!");

  assert.equal(modifierMask(["ControlOrMeta"], { platform: "MacIntel" }), 4);
  assert.equal(modifierMask(["ControlOrMeta"], { platform: "Linux x86_64" }), 2);
});

test("C2: idle_timeout detach aborts if a new hold begins while detach awaits", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 10, windowId: 1, url: "https://example.com", title: "Example", groupId: -1 }],
  });
  let resolveDisableGuard;
  const cdp = new CdpManager({ chromeApi: chrome, timers });

  await cdp.attach(10);
  cdp.touchTabActivity(10);
  assert.equal(chrome.attachedTargets.has(10), true);

  // Slow down debugger.detach so a new hold begins while detach is in flight.
  chrome.debugger.detach = async ({ tabId }) => {
    await new Promise((r) => {
      resolveDisableGuard = () => {
        chrome.attachedTargets.delete(tabId);
        r();
      };
    });
  };

  // Advance activity timestamp past idle threshold cleanly.
  cdp.lastActivityAt.set(10, Date.now() - IDLE_DETACH_MS - 1000);
  const idleCheck = cdp.checkIdleDetaches(Date.now());

  // Meanwhile, a fresh hold + attach enters the per-tab lock queue!
  cdp.beginTabHold(10);
  const reattach = cdp.attach(10);

  // Finish the old detach step; because reattach waits on the same per-tab lock,
  // endState after both settle MUST be attached!
  await new Promise((r) => setTimeout(r, 15));
  resolveDisableGuard?.();
  await Promise.all([idleCheck, reattach]);

  assert.equal(chrome.attachedTargets.has(10), true, "tab must remain attached for the new active hold");
  assert.equal(cdp.activeHoldCounts.get(10), 1, "activeHoldCounts must survive concurrent idle detach cleanup");
  assert.equal(cdp.idleDetachTimers.has(10), false, "held tab must not schedule an idle detach timer");
  cdp.endTabHold(10);
  assert.equal(cdp.idleDetachTimers.has(10), true);

  // Also test zero-CDP hold overlapping with in-flight idle detach: guard & overlay must NOT be turned off.
  cdp.lastActivityAt.set(10, Date.now() - IDLE_DETACH_MS - 1000);
  const idleCheck2 = cdp.checkIdleDetaches(Date.now());
  cdp.beginTabHold(10);
  await cdp.foreignFrameGuard.ensureForTab(10);
  const msgCountBeforeResolve = chrome.sentMessages.length;

  await new Promise((r) => setTimeout(r, 15));
  resolveDisableGuard?.();
  await idleCheck2;

  assert.equal(cdp.foreignFrameGuard.isControlled(10), true, "active zero-CDP hold must keep foreignFrameGuard active");
  const overlayOffAfterHold = chrome.sentMessages
    .slice(msgCountBeforeResolve)
    .some((m) => m.msg?.type === "CDPBRIDGE_OVERLAY_STATE" && m.msg.active === false);
  assert.equal(overlayOffAfterHold, false, "idle detach must not hide overlay while a new hold is active");
  cdp.endTabHold(10);
  cdp.dispose();
});

test("C5: isAttached queries chrome.debugger.getTargets even when SW attachedTabs is cold", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 22, windowId: 1, url: "https://example.com", groupId: -1 }],
  });
  chrome.attachedTargets.add(22);

  const cdp = new CdpManager({ chromeApi: chrome, timers });
  assert.equal(cdp.attachedTabs.has(22), false);
  assert.equal(await cdp.isAttached(22), true);
  assert.deepEqual(await cdp.getAllAttachedTabIds(), [22]);
  cdp.dispose();
});

test("C5 & H6: restoreOrphanedMutes unmutes tabs persisted in session storage and removes closed-tab state", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 30, windowId: 1, url: "https://example.com", title: "Audio", mutedInfo: { muted: true } }],
    sessionStorage: { cdpbridgeMutedTabsV1: [30] },
  });

  const cdp = new CdpManager({ chromeApi: chrome, timers });
  const restored = await cdp.restoreOrphanedMutes();
  assert.deepEqual(restored, [30]);
  assert.equal(chrome.tabsMap.get(30).mutedInfo.muted, false);

  cdp.nonRetryableDetachTabs.add(30);
  chrome.tabs.onRemoved.emit(30);
  assert.equal(cdp.nonRetryableDetachTabs.has(30), false, "closed tab must not leak in nonRetryableDetachTabs");
  cdp.dispose();
});

test("H6: sendOnce aborts Input.* immediately on dialog event and cleans inputAbortersByTab", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 40, windowId: 1, url: "https://example.com" }],
  });
  chrome.debugger.sendCommand = () => {
    // Hang deliberately until dialog event aborts it.
  };

  const cdp = new CdpManager({ chromeApi: chrome, timers });
  const inputPromise = cdp.sendOnce(40, "Input.dispatchMouseEvent", { type: "mousePressed" }, 10_000);
  assert.equal(cdp.inputAbortersByTab.has(40), true);

  chrome.debugger.onEvent.emit({ tabId: 40 }, "Page.javascriptDialogOpening", {
    type: "alert",
    message: "Confirm?",
  });

  await assert.rejects(inputPromise, /Blocked by JavaScript alert: Confirm\?/);
  assert.equal(cdp.inputAbortersByTab.has(40), false, "inputAbortersByTab map entry must be cleaned");
  cdp.dispose();
});

test("DiagnosticsStore filters console & network logs and honors ring cap", () => {
  const store = new DiagnosticsStore({ maxLogsPerTab: 3 });
  for (let i = 1; i <= 5; i += 1) {
    store.onDebuggerEvent(1, "Runtime.consoleAPICalled", {
      type: i === 5 ? "error" : "log",
      args: [{ value: `msg-${i}` }],
    });
  }
  const all = store.getConsoleLogs(1);
  assert.equal(all.length, 3);
  assert.deepEqual(
    all.map((e) => e.text),
    ["msg-3", "msg-4", "msg-5"]
  );
  assert.equal(store.getConsoleLogs(1, { level: "error" }).length, 1);
});

test("InputController captures expectedOrigin for clickAt, hoverAt, dispatchKey and aborts retry on origin change", async () => {
  const chrome = createChromeMock({
    initialTabs: [{ id: 15, windowId: 1, url: "https://origin-a.example/page" }],
  });
  const cdp = new CdpManager({ chromeApi: chrome, timers: globalThis });
  const input = new InputController({
    cdp,
    timers: globalThis,
    navigatorObj: { platform: "Linux x86_64" },
  });

  const makeDetachOnceHandler = (triggerType, nextUrl) => {
    let detachedOnce = false;
    return ({ tabId }, method, params, cb) => {
      if (method.startsWith("Input.") && !detachedOnce && (!triggerType || params?.type === triggerType)) {
        detachedOnce = true;
        chrome.attachedTargets.delete(tabId);
        chrome.tabsMap.get(tabId).url = nextUrl;
        chrome.runtime.lastError = { message: "Debugger is not attached" };
        cb?.();
        chrome.runtime.lastError = null;
        return;
      }
      cb?.({});
    };
  };

  // clickAt: mousePressed triggers detach + cross-origin shift -> abort retry.
  chrome.debugger.sendCommand = makeDetachOnceHandler("mousePressed", "https://origin-b.example/other");
  await assert.rejects(
    input.clickAt(15, 20, 30),
    /Aborted retry after debugger detach: tab origin changed from https:\/\/origin-a\.example to https:\/\/origin-b\.example/
  );

  // hoverAt: cross-origin shift -> abort retry.
  chrome.tabsMap.get(15).url = "https://origin-a.example/page";
  chrome.debugger.sendCommand = makeDetachOnceHandler("mouseMoved", "https://origin-c.example/other");
  await assert.rejects(
    input.hoverAt(15, 40, 50),
    /Aborted retry after debugger detach: tab origin changed from https:\/\/origin-a\.example to https:\/\/origin-c\.example/
  );

  // dispatchKey: cross-origin shift -> abort retry.
  chrome.tabsMap.get(15).url = "https://origin-a.example/page";
  chrome.debugger.sendCommand = makeDetachOnceHandler(null, "https://origin-d.example/other");
  await assert.rejects(
    input.dispatchKey(15, "Enter"),
    /Aborted retry after debugger detach: tab origin changed from https:\/\/origin-a\.example to https:\/\/origin-d\.example/
  );

  cdp.dispose();
});

test("Cold-SW detach (canceled_by_user & idle_timeout) forces overlay shutdown even when knownTabs is empty", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 61, windowId: 1, url: "https://example.com/1" },
      { id: 62, windowId: 1, url: "https://example.com/2" },
    ],
  });
  chrome.attachedTargets.add(61);
  chrome.attachedTargets.add(62);

  const cdp = new CdpManager({ chromeApi: chrome, timers });
  assert.equal(cdp.overlayClient.knownTabs.size, 0);

  chrome.debugger.onDetach.emit({ tabId: 61 }, "canceled_by_user");
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    chrome.sentMessages.some(
      (m) => m.tabId === 61 && m.msg?.type === "CDPBRIDGE_OVERLAY_STATE" && m.msg.active === false && !("force" in m.msg)
    ),
    "canceled_by_user on cold SW must send active: false overlay state"
  );

  cdp.lastActivityAt.set(62, Date.now() - IDLE_DETACH_MS - 1000);
  await cdp.checkIdleDetaches(Date.now());
  assert.ok(
    chrome.sentMessages.some(
      (m) => m.tabId === 62 && m.msg?.type === "CDPBRIDGE_OVERLAY_STATE" && m.msg.active === false && !("force" in m.msg)
    ),
    "idle_timeout on cold SW must force active: false overlay state"
  );

  cdp.dispose();
});

test("OverlayClient bounds hanging sendMessage/executeScript and hides all tabs concurrently", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 71, windowId: 1, url: "https://frozen.example" },
      { id: 72, windowId: 1, url: "https://live.example" },
    ],
  });
  chrome.tabs.sendMessage = (tabId, msg) => {
    if (tabId === 71) return new Promise(() => {});
    chrome.sentMessages.push({ tabId, msg });
    return Promise.resolve({ ok: true });
  };

  const settings = new SettingsStore(chrome);
  const overlay = new OverlayClient({ settings, chromeApi: chrome, timers });

  const statePromise = overlay.setState(71, { active: true, label: "Task" });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(timers.timeouts.size >= 1, "ensureInjected ping timeout should be scheduled");
  timers.flushAllTimeouts();
  assert.equal(await statePromise, false);
  assert.equal(chrome.executeScriptCalls.length, 0, "ping timeout should skip executeScript on frozen tab");

  overlay.knownTabs.add(71);
  overlay.knownTabs.add(72);
  const hidePromise = overlay.hideAll();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(
    chrome.sentMessages.some((m) => m.tabId === 72 && m.msg?.type === "CDPBRIDGE_OVERLAY_STATE" && m.msg.active === false),
    "live tab must still receive hide message even when another tab hangs"
  );
  timers.flushAllTimeouts();
  await hidePromise;
  assert.equal(overlay.knownTabs.size, 0);

  overlay.dispose();
  settings.dispose();
});

test("ForeignFrameGuard & CdpManager.detach do not hang or deadlock tabLocks on frozen tabs", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 81, windowId: 1, url: "https://frozen.example" }],
  });
  chrome.scripting.executeScript = () => new Promise(() => {});
  chrome.tabs.sendMessage = () => new Promise(() => {});

  const settings = new SettingsStore(chrome);
  const guard = new ForeignFrameGuard({ settings, chromeApi: chrome, timers });
  const cdp = new CdpManager({ settings, foreignFrameGuard: guard, chromeApi: chrome, timers });

  const ensurePromise = guard.ensureForTab(81);
  await new Promise((r) => setTimeout(r, 0));
  timers.flushAllTimeouts();
  assert.equal(await ensurePromise, false);
  assert.equal(guard.isControlled(81), true);

  // Regular detach bounds hanging sendMessage and releases tabLocks.
  const detachPromise = cdp.detach(81);
  await new Promise((r) => setTimeout(r, 0));
  timers.flushAllTimeouts();
  assert.equal(await detachPromise, true);
  assert.equal(cdp.tabLocks.has(81), false, "tabLocks must be cleared after bounded detach");

  // Re-running detach with skipTabMessaging=true resolves immediately with no timeouts needed.
  const skipDetach = await cdp.detach(81, { skipTabMessaging: true });
  assert.equal(skipDetach, true);

  cdp.dispose();
  guard.dispose();
  settings.dispose();
});

test("createDomBridge bounds hanging executeScript and reports collapsed tab group hint", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 91, windowId: 1, url: "https://threads.com/post/1", groupId: 55 }],
    initialGroups: [{ id: 55, windowId: 1, title: "Threads", color: "blue", collapsed: true }],
  });
  chrome.scripting.executeScript = () => new Promise(() => {});

  const dom = createDomBridge({ chromeApi: chrome, timers, execTimeoutMs: 1234 });
  const callPromise = dom.callDomEngine(91, "extractText", []);
  await new Promise((r) => setTimeout(r, 0));
  timers.flushAllTimeouts();

  await assert.rejects(
    callPromise,
    /DOM script execution timed out after 1234ms on tab 91 \(extractText; tab is inside collapsed group 55 and may be frozen by Chrome — expand it with cdpbridge_tabs\(action='group', groupId=55, collapsed=false\)\)/
  );
});

test("C1: stop during resolveTab aborts before side effects and fresh calls resume after stop ends", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 101, windowId: 1, active: true, url: "https://example.com", groupId: -1 }],
  });
  let releaseGet;
  const origGet = chrome.tabs.get;
  let blockFirstGet = true;
  chrome.tabs.get = async (id) => {
    if (blockFirstGet) {
      blockFirstGet = false;
      return await new Promise((r) => {
        releaseGet = () => r(origGet(id));
      });
    }
    return await origGet(id);
  };

  let attachCalls = 0;
  let execCalls = 0;
  const origAttach = chrome.debugger.attach;
  chrome.debugger.attach = async (...a) => {
    attachCalls += 1;
    return await origAttach(...a);
  };
  chrome.scripting.executeScript = async (inj) => {
    execCalls += 1;
    if (inj.files) return [{ frameId: 0, result: { version: 2 } }];
    return [{ frameId: 0, result: { ok: true, title: "Example", url: "https://example.com", text: "hello" } }];
  };

  const settings = new SettingsStore(chrome);
  const cdp = new CdpManager({ settings, chromeApi: chrome, timers });
  const runner = new OperationRunner({ cdp, settings });
  const tools = createToolExecutor({ cdp, operationRunner: runner, settings, chromeApi: chrome });

  const inflight = tools.call("cdpbridge_get_text", { tabId: 101 });
  await new Promise((r) => setTimeout(r, 0));

  runner.beginStop(101, "stopped during resolve");
  releaseGet();
  await assert.rejects(inflight, /stopped during resolve/);
  assert.equal(attachCalls, 0);
  assert.equal(execCalls, 0);

  // While beginStop is active, a new call is rejected immediately; once endStop runs, calls resume.
  await assert.rejects(tools.call("cdpbridge_get_text", { tabId: 101 }), /stopped by user/i);
  runner.endStop(101);

  const resumed = await tools.call("cdpbridge_get_text", { tabId: 101 });
  assert.equal(resumed.text, "hello");
  assert.equal(execCalls > 0, true);

  cdp.dispose();
  settings.dispose();
});

test("C2 & M2: unconfirmed/timed-out detach forces debugger.detach, holds re-attach, and guards attachedTabs epoch", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 102, windowId: 1, url: "https://example.com", groupId: -1 }],
  });
  const cdp = new CdpManager({ chromeApi: chrome, timers });
  await cdp.attach(102);

  // 1. If getTargets hangs (isAttached unconfirmed), detach must still invoke debugger.detach.
  let resolveTargets;
  chrome.debugger.getTargets = () =>
    new Promise((r) => {
      resolveTargets = r;
    });
  let debuggerDetachCalls = 0;
  let resolveHangDetach;
  chrome.debugger.detach = ({ tabId }) => {
    debuggerDetachCalls += 1;
    return new Promise((r) => {
      resolveHangDetach = () => {
        chrome.attachedTargets.delete(tabId);
        r();
      };
    });
  };

  const detachP = cdp.detach(102, { detailed: true, isManualStop: true });
  await new Promise((r) => setTimeout(r, 0));
  // Flush endFocusEmulation & isAttached timeout
  timers.flushAllTimeouts();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(debuggerDetachCalls, 1, "must attempt debugger.detach even when isAttached timed out");

  // Flush debugger.detach timeout
  timers.flushAllTimeouts();
  await new Promise((r) => setTimeout(r, 0));
  timers.flushAllTimeouts();
  const detachRes = await detachP;
  assert.equal(detachRes.ok, false);
  assert.equal(detachRes.status, "timed_out");
  assert.equal(cdp.pendingDetachSettleByTab.has(102), true);

  // Late getTargets resolving true after epoch bump must NOT resurrect attachedTabs.
  resolveTargets([{ tabId: 102, attached: true }]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(cdp.attachedTabs.has(102), false);

  // 2. Re-attach must wait for pending timed-out detach to settle before calling debugger.attach.
  let attachInvoked = false;
  chrome.debugger.getTargets = async () =>
    [...chrome.attachedTargets].map((id) => ({ tabId: id, attached: true }));
  const origAttach = chrome.debugger.attach;
  chrome.debugger.attach = async (target, ver) => {
    attachInvoked = true;
    return await origAttach(target, ver);
  };
  const reattachP = cdp.attach(102);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(attachInvoked, false, "attach must wait until pending timed-out detach settles");

  resolveHangDetach();
  await reattachP;
  assert.equal(attachInvoked, true);

  // 3. M2: getAllAttachedTabIds prunes stale entries on array response and keeps cache on error.
  chrome.attachedTargets.delete(102);
  assert.deepEqual(await cdp.getAllAttachedTabIds(), []);
  cdp.attachedTabs.add(102);
  chrome.debugger.getTargets = async () => {
    throw new Error("targets unavailable");
  };
  assert.deepEqual(await cdp.getAllAttachedTabIds(), [102]);

  cdp.dispose();
});

test("M3: OperationRunner skips idle overlay resurrection when entry setState failed and tab unknown", async () => {
  const calls = [];
  const overlay = {
    knownTabs: new Set(),
    async setState(tabId, state) {
      calls.push({ tabId, state });
      if (state.idle === false) {
        return false;
      }
      this.knownTabs.add(tabId);
      return true;
    },
  };
  const runner = new OperationRunner({ overlayClient: overlay });
  await runner.withTabVisuals(501, "CdpBridge test", async () => "ok");
  assert.equal(
    calls.some((c) => c.state.idle === true),
    false,
    "must not turn idle border on if entry setState failed and tab was not in knownTabs"
  );
});

test("M6 & L2: protected browser schemes and screenshot quality clamping", async () => {
  for (const scheme of [
    "brave://settings",
    "vivaldi://bookmarks",
    "opera://extensions",
    "chrome-untrusted://crosh",
    "chrome-search://local-ntp",
    "view-source:https://example.com",
  ]) {
    assert.equal(isProtectedUrl(scheme), true, `expected protected: ${scheme}`);
    assert.equal(normalizeNavigableUrl(scheme), scheme);
  }

  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 103, windowId: 1, url: "https://example.com", groupId: -1 }],
  });
  const capturedQualities = [];
  chrome.debugger.sendCommand = async (_target, method, params) => {
    if (method === "Page.captureScreenshot") {
      capturedQualities.push(params.quality);
      return { data: "AQID" };
    }
    return {};
  };

  const cdp = new CdpManager({ chromeApi: chrome, timers });
  const shot = new ScreenshotController({ cdp, chromeApi: chrome, timers });

  await shot.captureScreenshot(103, { quality: -10 });
  await shot.captureScreenshot(103, { quality: 250 });
  await shot.captureScreenshot(103, { quality: "not-a-num" });
  assert.deepEqual(capturedQualities, [0, 100, 80]);

  cdp.dispose();
});

test("tabLocks abort safety, loadingFailed URL filter, frozen-tab fail-fast, Web Store block, and screencast abort", async () => {
  // 1. DiagnosticsStore resolves Network.loadingFailed URL from requestWillBeSent
  const diag = new DiagnosticsStore();
  diag.onDebuggerEvent(5, "Network.requestWillBeSent", {
    requestId: "req-42",
    request: { url: "https://api.example.com/v1/upload", method: "POST" },
  });
  diag.onDebuggerEvent(5, "Network.loadingFailed", {
    requestId: "req-42",
    errorText: "net::ERR_CONNECTION_REFUSED",
  });
  const filtered = diag.getNetworkLogs(5, { filter: "api.example.com/v1/upload" });
  assert.equal(filtered.length, 2);
  const failedEntry = filtered.find((e) => e.kind === "failed");
  assert.ok(failedEntry, "loadingFailed entry must be retained when filtering by URL");
  assert.equal(failedEntry.url, "https://api.example.com/v1/upload");

  // 2. Chrome Web Store blocked on attach
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 1, active: true, url: "https://chromewebstore.google.com/detail/abc" },
      { id: 2, windowId: 1, active: false, frozen: true, url: "https://frozen.example", groupId: 9 },
      { id: 3, windowId: 1, active: true, url: "https://normal.example" },
      { id: 4, windowId: 1, active: true, url: "https://fresh.example" },
    ],
  });
  const cdp = new CdpManager({ chromeApi: chrome, timers });
  await assert.rejects(cdp.attach(1), /Chrome Web Store/);

  // 3. sendCommand skips tabs.get for non-Input.* commands and fails fast at 2s on frozen tab
  let tabGetCalls = 0;
  const origGet = chrome.tabs.get.bind(chrome.tabs);
  chrome.tabs.get = async (id) => {
    tabGetCalls += 1;
    return origGet(id);
  };
  await cdp.attach(3);
  await cdp.ensureFocusEmulation(3);
  tabGetCalls = 0;
  await cdp.sendCommand(3, "Runtime.evaluate", { expression: "1+1" });
  assert.equal(tabGetCalls, 0, "non-Input.* CDP commands should skip tabs.get");
  await cdp.sendCommand(3, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  assert.equal(tabGetCalls, 1, "Input.* CDP commands should read origin via tabs.get");

  await cdp.attach(2);
  chrome.debugger.sendCommand = async (_target, method) => {
    if (method === "Runtime.evaluate") return new Promise(() => {});
    return {};
  };
  const frozenP = cdp.sendCommand(2, "Runtime.evaluate", { expression: "1" }, { timeoutMs: 15000 });
  await new Promise((r) => setTimeout(r, 0));
  const frozenTimerId = [...timers.timeouts.entries()].find(([, v]) => v.ms === 2000)?.[0];
  assert.ok(frozenTimerId != null, "expected 2000ms frozen-tab probe timer");
  timers.runTimeout(frozenTimerId);
  await assert.rejects(frozenP, /tab 2 is frozen/i);

  // 4. tabLocks retains entry while in-flight task runs even if caller signal aborts early
  let releaseGuard;
  const hangingGuard = {
    ensureForTab: () =>
      new Promise((r) => {
        releaseGuard = r;
      }),
    disableForTab: async () => {},
  };
  chrome.debugger.attach = async () => {};
  chrome.debugger.sendCommand = async () => ({});
  const ac = new AbortController();
  const cdp2 = new CdpManager({ chromeApi: chrome, timers, foreignFrameGuard: hangingGuard });
  const a1 = cdp2.attach(4, { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 5));
  ac.abort(new Error("early cancel"));
  await assert.rejects(a1, /early cancel/);
  assert.equal(cdp2.tabLocks.has(4), true, "tabLock must stay active until underlying task finishes");
  releaseGuard();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cdp2.tabLocks.has(4), false, "tabLock must clear after underlying task settles");

  // 5. captureScreencastFrame aborts immediately on signal and stops screencast
  const scMethods = [];
  const cdp3 = new CdpManager({ chromeApi: chrome, timers });
  chrome.debugger.attach = async () => {};
  chrome.debugger.sendCommand = async (_target, method) => {
    scMethods.push(method);
    return {};
  };
  await cdp3.attach(3);
  const scAc = new AbortController();
  const scP = cdp3.captureScreenshot(3, { screencast: true, signal: scAc.signal });
  await new Promise((r) => setTimeout(r, 5));
  scAc.abort(new Error("abort screencast"));
  await assert.rejects(scP, /abort screencast/);
  assert.equal(scMethods.includes("Page.stopScreencast"), true);

  cdp.dispose();
  cdp2.dispose();
  cdp3.dispose();
});

test("OverlayClient skips CDPBRIDGE_OVERLAY_PING on injected tabs, injects lazily on missing receiver, and clickAt omits redundant dodgePill", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 10, windowId: 1, active: true, url: "https://example.com" }],
  });
  let injected = false;
  chrome.scripting.executeScript = async () => {
    injected = true;
    return [{ result: true }];
  };
  chrome.tabs.sendMessage = async (tabId, msg) => {
    chrome.sentMessages.push({ tabId, msg });
    if (!injected) {
      throw new Error("Could not establish connection. Receiving end does not exist.");
    }
    return { ok: true };
  };

  const settings = new SettingsStore(chrome);
  const overlay = new OverlayClient({ settings, chromeApi: chrome, timers });

  // First call on uninjected tab: tries CDPBRIDGE_OVERLAY_STATE -> fails -> injects -> resends CDPBRIDGE_OVERLAY_STATE (no PING).
  assert.equal(await overlay.setState(10, { active: true, label: "Task" }), true);
  assert.equal(
    chrome.sentMessages.some((m) => m.msg?.type === "CDPBRIDGE_OVERLAY_PING"),
    false,
    "setState must not send redundant CDPBRIDGE_OVERLAY_PING"
  );
  assert.equal(
    chrome.sentMessages.filter((m) => m.msg?.type === "CDPBRIDGE_OVERLAY_STATE").length,
    2
  );

  // Second call on already-injected tab: single CDPBRIDGE_OVERLAY_STATE roundtrip only.
  chrome.sentMessages.length = 0;
  assert.equal(await overlay.setState(10, { active: true, label: "Task 2" }), true);
  assert.equal(chrome.sentMessages.length, 1);
  assert.equal(chrome.sentMessages[0].msg.type, "CDPBRIDGE_OVERLAY_STATE");

  // clickAt sends only CDPBRIDGE_OVERLAY_CURSOR (no redundant dodgePill CDPBRIDGE_OVERLAY_HIDE or CDPBRIDGE_OVERLAY_PING).
  chrome.sentMessages.length = 0;
  const cdp = new CdpManager({ settings, overlayClient: overlay, chromeApi: chrome, timers });
  const input = new InputController({ cdp, overlayClient: overlay, settings, timers });
  const clickP = input.clickAt(10, 50, 60);
  await new Promise((r) => setTimeout(r, 5));
  timers.flushAllTimeouts();
  await clickP;
  const overlayTypes = chrome.sentMessages
    .map((m) => m.msg?.type)
    .filter((t) => typeof t === "string" && t.startsWith("CDPBRIDGE_OVERLAY_"));
  assert.deepEqual(overlayTypes, ["CDPBRIDGE_OVERLAY_CURSOR"]);

  cdp.dispose();
  overlay.dispose();
  settings.dispose();
});

test("CdpManager no-retry on frozen early abort, cold-SW domain init, OverlayClient gen guard & frameId:0, ForeignFrameGuard coalesce", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 21, windowId: 1, active: false, frozen: true, url: "https://frozen.example", groupId: -1 },
      { id: 22, windowId: 1, active: true, url: "https://cold.example", groupId: -1 },
    ],
  });

  // 1. Frozen early abort must NOT trigger re-attach retry in sendAttachedCommand
  const cdp = new CdpManager({ chromeApi: chrome, timers });
  await cdp.attach(21);
  let evalAttempts = 0;
  chrome.debugger.sendCommand = async (_target, method) => {
    if (method === "Runtime.evaluate") {
      evalAttempts += 1;
      return new Promise(() => {});
    }
    return {};
  };
  chrome.debugger.getTargets = async () => []; // Simulate detach check returning false
  const frozenP = cdp.sendAttachedCommand(21, "Runtime.evaluate", { expression: "1" }, { timeoutMs: 15000 });
  await new Promise((r) => setTimeout(r, 0));
  const frozenTimerId = [...timers.timeouts.entries()].find(([, v]) => v.ms === 2000)?.[0];
  timers.runTimeout(frozenTimerId);
  await assert.rejects(frozenP, /aborted early: tab 21 is frozen/i);
  assert.equal(evalAttempts, 1, "frozen early abort must be nonRetryable");

  // 2. Cold SW with already-attached target still initializes Page/Runtime/Network + mainFrameIds
  const initMethods = [];
  chrome.debugger.getTargets = async () => [{ tabId: 22, attached: true }];
  chrome.debugger.sendCommand = async (_target, method) => {
    initMethods.push(method);
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "MAIN-22" } } };
    return {};
  };
  const coldCdp = new CdpManager({ chromeApi: chrome, timers });
  await coldCdp.attach(22);
  assert.equal(initMethods.includes("Page.enable"), true);
  assert.equal(coldCdp.mainFrameIds.get(22), "MAIN-22");
  assert.equal(coldCdp.initializedTabs.has(22), true);

  // 3. OverlayClient passes { frameId: 0 } and aborts stale resurrection if stopped mid-injection
  const sendOpts = [];
  let finishOverlayInject;
  chrome.scripting.executeScript = () =>
    new Promise((r) => {
      finishOverlayInject = () => r([{ result: true }]);
    });
  let injectDone = false;
  chrome.tabs.sendMessage = async (tabId, msg, opts) => {
    sendOpts.push({ tabId, type: msg?.type, active: msg?.active, opts });
    if (msg?.type === "CDPBRIDGE_OVERLAY_STATE" && msg.active !== false && !injectDone) {
      throw new Error("Receiving end does not exist");
    }
    return { ok: true };
  };
  const settings = new SettingsStore(chrome);
  const overlay = new OverlayClient({ settings, chromeApi: chrome, timers });
  const showP = overlay.setState(22, { active: true, label: "Task" });
  await new Promise((r) => setTimeout(r, 5));
  await overlay.setState(22, { active: false, isManualStop: true });
  injectDone = true;
  finishOverlayInject();
  assert.equal(await showP, false, "overlay must not resurrect after manual stop mid-injection");
  assert.equal(
    sendOpts.every((s) => s.opts?.frameId === 0),
    true,
    "OverlayClient must target frameId: 0"
  );

  // 4. ForeignFrameGuard coalesces concurrent ensureForTab calls into a single executeScript
  let guardExecCount = 0;
  let releaseGuardExec;
  chrome.scripting.executeScript = () => {
    guardExecCount += 1;
    return new Promise((r) => {
      releaseGuardExec = () => r([{ result: true }]);
    });
  };
  const guard = new ForeignFrameGuard({ settings, chromeApi: chrome, timers });
  const g1 = guard.ensureForTab(22);
  const g2 = guard.ensureForTab(22);
  await new Promise((r) => setTimeout(r, 5));
  releaseGuardExec();
  assert.deepEqual(await Promise.all([g1, g2]), [true, true]);
  assert.equal(guardExecCount, 1, "concurrent ensureForTab must coalesce executeScript");

  guard.dispose();
  overlay.dispose();
  coldCdp.dispose();
  cdp.dispose();
  settings.dispose();
});

test("Review fixes: external cancel restores overlay, frozen attach fails fast without poisoning initializedTabs, warm attach skips getTargets, macOS selectAll commands, ForeignFrameGuard persistence/caching, and Zero-CDP frozen probe", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 50, windowId: 1, active: false, url: "https://frozen.example", groupId: 9, frozen: true },
      { id: 51, windowId: 1, active: false, url: "https://warm.example", groupId: -1 },
    ],
  });
  chrome.tabGroups.get = async (id) => ({ id, collapsed: true });
  const settings = new SettingsStore(chrome);

  // 1. OperationRunner external AbortSignal immediately hides overlay instead of sticking keepAlive
  const overlayStates = [];
  const fakeOverlay = {
    knownTabs: new Set([51]),
    async setState(tabId, st) {
      overlayStates.push({ tabId, ...st });
      return true;
    },
  };
  const runner = new OperationRunner({ settings, overlayClient: fakeOverlay });
  const extAc = new AbortController();
  const opP = runner.withTabVisuals(
    51,
    "CdpBridge waiting",
    async (sig) => {
      await new Promise((_, reject) => {
        sig.addEventListener("abort", () => reject(sig.reason), { once: true });
      });
    },
    { signal: extAc.signal }
  );
  await new Promise((r) => setTimeout(r, 5));
  extAc.abort("MCP notifications/cancelled");
  await assert.rejects(opP, /notifications\/cancelled|aborted/i);
  const lastOverlay = overlayStates[overlayStates.length - 1];
  assert.equal(lastOverlay?.active, false, "external cancel must hide overlay immediately");

  // Nested operations restore outer label on inner exit, then hide immediately when outer finishes
  overlayStates.length = 0;
  await runner.withTabVisuals(51, "Outer task", async () => {
    await runner.withTabVisuals(51, "Inner task", async () => "ok");
    assert.equal(overlayStates[overlayStates.length - 1]?.label, "Outer task");
    assert.equal(overlayStates[overlayStates.length - 1]?.active, true);
  });
  assert.equal(overlayStates[overlayStates.length - 1]?.active, false, "last op exit must hide overlay without idle state");

  // 2. CdpManager.#attachLocked fails fast on frozen tab without poisoning initializedTabs,
  //    and warm attach skips chrome.debugger.getTargets()
  let getTargetsCount = 0;
  chrome.debugger.getTargets = async () => {
    getTargetsCount += 1;
    return [];
  };
  chrome.debugger.sendCommand = async ({ tabId }, method) => {
    if (tabId === 50) {
      return new Promise(() => {}); // hangs on frozen tab
    }
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F51" } } };
    return {};
  };
  const cdp = new CdpManager({ chromeApi: chrome, timers, settings });
  const frozenAttachP = cdp.attach(50);
  await new Promise((r) => setTimeout(r, 5));
  for (const [id, entry] of [...timers.timeouts.entries()]) {
    if (entry.ms <= 2000) timers.runTimeout(id);
  }
  await assert.rejects(frozenAttachP, /frozen/i);
  assert.equal(cdp.initializedTabs.has(50), false, "frozen attach failure must NOT poison initializedTabs");

  getTargetsCount = 0;
  await cdp.attach(51);
  assert.equal(cdp.initializedTabs.has(51), true);
  const afterFirst = getTargetsCount;
  await cdp.attach(51);
  await cdp.attach(51);
  assert.equal(getTargetsCount, afterFirst, "warm attached+initialized tab must skip chrome.debugger.getTargets()");

  // 3. macOS InputController.clearFocusedInput sends commands: ['selectAll']
  const keyCommands = [];
  const origSend = chrome.debugger.sendCommand;
  chrome.debugger.sendCommand = async (target, method, params) => {
    if (method === "Input.dispatchKeyEvent") keyCommands.push(params);
    return origSend(target, method, params);
  };
  const input = new InputController({
    cdp,
    chromeApi: chrome,
    timers,
    navigatorObj: { platform: "MacIntel" },
  });
  const clearP = input.clearFocusedInput(51);
  await new Promise((r) => setTimeout(r, 5));
  timers.flushAllTimeouts();
  await new Promise((r) => setTimeout(r, 5));
  timers.flushAllTimeouts();
  await clearP;
  assert.equal(
    keyCommands.some((p) => Array.isArray(p.commands) && p.commands.includes("selectAll")),
    true,
    "macOS clearFocusedInput must pass CDP commands: ['selectAll']"
  );

  // 4. ForeignFrameGuard caches guardedTabs (skips repeat executeScript until webNavigation.onCommitted) and persists controlledTabs
  let guardInjects = 0;
  chrome.scripting.executeScript = async () => {
    guardInjects += 1;
    return [{ result: { version: 2 } }];
  };
  chrome.tabs.sendMessage = async () => ({ ok: true, active: true });
  const ffg = new ForeignFrameGuard({ settings, chromeApi: chrome, timers });
  assert.equal(await ffg.ensureForTab(51), true);
  assert.equal(await ffg.ensureForTab(51), true);
  assert.equal(guardInjects, 1, "cached guardedTabs must avoid re-injecting on sequential calls");
  chrome.webNavigation.onCommitted.emit({ tabId: 51, frameId: 2, url: "https://warm.example/sub" });
  assert.equal(await ffg.ensureForTab(51), true);
  assert.equal(guardInjects, 2, "webNavigation.onCommitted must invalidate guardedTabs cache");

  // Re-create ForeignFrameGuard after SW restart -> controlledTabs restored from storage.session
  const ffg2 = new ForeignFrameGuard({ settings, chromeApi: chrome, timers });
  const restoredIds = await ffg2.getControlledTabIdsAsync();
  assert.equal(restoredIds.includes(51), true, "controlledTabs must persist across SW restart");

  // 5. Zero-CDP DomBridge fails fast (~2s) on frozen tab instead of waiting 20s
  chrome.scripting.executeScript = () => new Promise(() => {});
  const dom = createDomBridge({ chromeApi: chrome, timers, execTimeoutMs: 20_000 });
  const frozenDomP = dom.callDomEngine(50, "generateTree", [{}], 0);
  await new Promise((r) => setTimeout(r, 5));
  for (const [id, entry] of [...timers.timeouts.entries()]) {
    if (entry.ms <= 2000) timers.runTimeout(id);
  }
  await assert.rejects(frozenDomP, /frozen/i);

  ffg2.dispose();
  ffg.dispose();
  cdp.dispose();
  settings.dispose();
});

test("Deep review fixes: ForeignFrameGuard races, OverlayClient in-flight cancel, OperationRunner setup abort, CdpManager clearLocalAttachState & mute epoch", async () => {
  const timers = createFakeTimers();

  // 1. ForeignFrameGuard: onCommitted race, stale legacyReloadRequired, and dispose must not disable newer V2 guard or emit post-dispose IPC
  const fgChrome = createChromeMock({
    initialTabs: [{ id: 10, windowId: 1, active: false, url: "https://a.example", groupId: -1 }],
  });
  const fgSettings = new SettingsStore(fgChrome);
  const fgMsgs = [];
  let releaseFirstSend;
  let sendCount = 0;
  fgChrome.scripting.executeScript = async () => [{ result: { version: 2 } }];
  fgChrome.tabs.sendMessage = async (_tabId, msg) => {
    fgMsgs.push(msg);
    sendCount += 1;
    if (sendCount === 1) {
      return await new Promise((r) => {
        releaseFirstSend = () => r({ ok: true, active: true });
      });
    }
    return { ok: true, active: true };
  };
  const fg = new ForeignFrameGuard({ settings: fgSettings, chromeApi: fgChrome, timers });
  const p1 = fg.ensureForTab(10);
  await new Promise((r) => setTimeout(r, 5));
  // Navigation commits mid-sendMessage -> call #2 arms gen=2 and finishes cleanly
  fgChrome.webNavigation.onCommitted.emit({ tabId: 10, frameId: 0, url: "https://b.example" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fg.controlledTabs.has(10), true);
  assert.equal(fg.guardedTabs.has(10), true);
  // Now stale call #1 finishes -> must NOT disable gen=2 or clear controlled/guarded sets
  releaseFirstSend();
  await p1;
  assert.equal(fg.controlledTabs.has(10), true, "stale gen=1 must not clear controlledTabs");
  assert.equal(fg.guardedTabs.has(10), true, "stale gen=1 must not clear guardedTabs");
  assert.equal(
    fgMsgs.some((m) => m.enabled === false),
    false,
    "stale onCommitted race must not send enabled:false for newer guard"
  );

  // Stale legacyReloadRequired from old page must not disable newer page's V2 guard
  let releaseLegacyExec;
  let execIdx = 0;
  fgChrome.scripting.executeScript = () => {
    execIdx += 1;
    if (execIdx === 1) {
      return new Promise((r) => {
        releaseLegacyExec = () => r([{ result: { reloadRequired: true } }]);
      });
    }
    return Promise.resolve([{ result: { version: 2 } }]);
  };
  fgMsgs.length = 0;
  fg.guardedTabs.delete(10);
  const pLegacy = fg.ensureForTab(10);
  await new Promise((r) => setTimeout(r, 5));
  fgChrome.webNavigation.onCommitted.emit({ tabId: 10, frameId: 0, url: "https://c.example" });
  await new Promise((r) => setTimeout(r, 10));
  releaseLegacyExec();
  await pLegacy;
  assert.equal(fg.controlledTabs.has(10), true);
  assert.equal(fg.guardedTabs.has(10), true);
  assert.equal(fgMsgs.some((m) => m.enabled === false), false);

  // dispose() during in-flight ensureForTab must not send post-dispose IPC
  let releaseDisposeExec;
  fgChrome.scripting.executeScript = () =>
    new Promise((r) => {
      releaseDisposeExec = () => r([{ result: { version: 2 } }]);
    });
  fgMsgs.length = 0;
  fg.guardedTabs.delete(10);
  const pDisp = fg.ensureForTab(10);
  await new Promise((r) => setTimeout(r, 5));
  fg.dispose();
  releaseDisposeExec();
  await pDisp;
  assert.equal(fgMsgs.length, 0, "disposed ForeignFrameGuard must emit zero IPC");
  fgSettings.dispose();

  // 2. OverlayClient: setState(active:false) during in-flight cold activation sends active:false and never leaves orphaned overlay
  const ovChrome = createChromeMock({
    initialTabs: [{ id: 11, windowId: 1, active: true, url: "https://ov.example", groupId: -1 }],
  });
  const ovSettings = new SettingsStore(ovChrome);
  const ovSent = [];
  let releaseColdOn;
  ovChrome.scripting.executeScript = async () => [{ result: true }];
  ovChrome.tabs.sendMessage = async (_tabId, msg) => {
    ovSent.push(msg);
    if (msg.active === true && ovSent.length === 1) {
      return await new Promise((r) => {
        releaseColdOn = () => r({ ok: true });
      });
    }
    return { ok: true };
  };
  const ov = new OverlayClient({ settings: ovSettings, chromeApi: ovChrome, timers });
  const onP = ov.setState(11, { active: true, label: "Task" });
  await new Promise((r) => setTimeout(r, 5));
  const offRes = await ov.setState(11, { active: false });
  assert.equal(offRes, true, "setState(active:false) must send hide while cold activation is in-flight");
  releaseColdOn();
  assert.equal(await onP, false);
  assert.equal(ov.knownTabs.has(11), false);
  assert.equal(ovSent[ovSent.length - 1]?.active, false, "last overlay message must be active:false");
  ov.dispose();
  ovSettings.dispose();

  // 3. OperationRunner: abort during hanging overlaySetup settles immediately and late beginBusy release runs immediately
  let resolveLateBusy;
  let lateReleased = false;
  const runner = new OperationRunner({
    overlayClient: {
      knownTabs: new Set(),
      setState: () => new Promise(() => {}), // hangs
    },
    tabGroupManager: {
      beginBusy: () =>
        new Promise((r) => {
          resolveLateBusy = () =>
            r(async () => {
              lateReleased = true;
            });
        }),
    },
  });
  const ac = new AbortController();
  const setupOpP = runner.withTabVisuals(12, "Task", async () => "never", { signal: ac.signal });
  await new Promise((r) => setTimeout(r, 5));
  ac.abort("cancelled during setup");
  await assert.rejects(setupOpP, /cancelled during setup/);
  resolveLateBusy();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(lateReleased, true, "late-resolving beginBusy after setup abort must release immediately");

  // 4. CdpManager: silent detach in isAttached clears initializedTabs/mainFrameIds/focusEmulationInFlight,
  //    and stale slow tabs.update({ muted: true }) must not unmute a newer epoch
  const cdpChrome = createChromeMock({
    initialTabs: [{ id: 13, windowId: 1, active: false, url: "https://cdp.example", groupId: -1, audible: false }],
  });
  let targetAttached = true;
  cdpChrome.debugger.getTargets = async () => [{ tabId: 13, attached: targetAttached }];
  cdpChrome.debugger.sendCommand = async (_t, method) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "FRAME_OLD" } } };
    return {};
  };
  const cdp = new CdpManager({ chromeApi: cdpChrome, timers });
  await cdp.attach(13);
  assert.equal(cdp.initializedTabs.has(13), true);
  assert.equal(cdp.mainFrameIds.get(13), "FRAME_OLD");

  targetAttached = false;
  assert.equal(await cdp.isAttached(13), false);
  assert.equal(cdp.initializedTabs.has(13), false, "silent detach must clear initializedTabs");
  assert.equal(cdp.mainFrameIds.has(13), false, "silent detach must clear mainFrameIds");

  // Slow mute epoch race
  targetAttached = true;
  await cdp.attach(13);
  let resolveStaleMute;
  let muteUpdates = [];
  const origUpdate = cdpChrome.tabs.update.bind(cdpChrome.tabs);
  cdpChrome.tabs.update = async (id, props) => {
    muteUpdates.push(props);
    if (props.muted === true && muteUpdates.length === 1) {
      return await new Promise((r) => {
        resolveStaleMute = () => r(origUpdate(id, props));
      });
    }
    return origUpdate(id, props);
  };
  const staleFocusP = cdp.ensureFocusEmulation(13);
  await new Promise((r) => setTimeout(r, 5));
  // Simulate detach + new attach + new epoch owning mute
  cdp.epochByTab.set(13, (cdp.epochByTab.get(13) || 0) + 1);
  cdp.focusEmulationInFlight.delete(13);
  cdp.mutedByUsTabs.add(13);
  cdp.mutedEpochByTab.set(13, cdp.epochByTab.get(13));
  resolveStaleMute();
  await staleFocusP;
  assert.equal(
    muteUpdates.some((u) => u.muted === false),
    false,
    "stale slow mute must NOT unmute tab owned by newer epoch"
  );
  cdp.dispose();
});

test("a mute completing after debugger detach is undone without a newer mute owner", async (t) => {
  const chrome = createChromeMock({
    initialTabs: [{ id: 13, url: "https://audio.example/", active: false, audible: false }],
  });
  const cdp = new CdpManager({ chromeApi: chrome, timers: createFakeTimers() });
  t.after(() => cdp.dispose());
  await cdp.attach(13);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const update = chrome.tabs.update.bind(chrome.tabs);
  chrome.tabs.update = async (id, patch) => {
    if (patch.muted) {
      started.resolve();
      await resume.promise;
    }
    return update(id, patch);
  };
  const pending = cdp.ensureFocusEmulation(13);
  await started.promise;
  chrome.attachedTargets.delete(13);
  chrome.debugger.onDetach.emit({ tabId: 13 }, "canceled_by_user");
  await new Promise(setImmediate);
  resume.resolve();
  await pending;
  assert.equal(chrome.tabsMap.get(13).mutedInfo.muted, false);
  assert.equal(cdp.mutedByUsTabs.has(13), false);
  assert.equal(cdp.mutedEpochByTab.has(13), false);
});

test("external abort during cold overlay setup hides it even after a late activation reply", async (t) => {
  const chrome = createChromeMock();
  const overlay = new OverlayClient({ chromeApi: chrome, timers: createFakeTimers() });
  t.after(() => overlay.dispose());
  const runner = new OperationRunner({ settings: overlay.settings, overlayClient: overlay });
  const sent = [];
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  chrome.tabs.sendMessage = async (_id, msg) => {
    sent.push(msg.active);
    if (msg.active) {
      started.resolve();
      return reply.promise;
    }
    return { ok: true };
  };
  const cancel = new AbortController();
  const op = runner.withTabVisuals(10, "work", () => assert.fail("cancelled before execution"), {
    signal: cancel.signal,
  });
  await started.promise;
  cancel.abort("external cancel");
  await assert.rejects(op, /external cancel/);
  reply.resolve({ ok: true });
  await new Promise(setImmediate);
  assert.equal(sent.at(-1), false);
  assert.equal(overlay.knownTabs.has(10), false);
  assert.equal(runner.activeVisualEntries.has(10), false);
});

test("ensureTabLive wakes frozen tabs before domain enable, manages autoDiscardable lifecycle, and supports network_body & emulate", async (t) => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 101, windowId: 1, active: false, frozen: true, autoDiscardable: true, url: "https://collapsed.example" },
      { id: 102, windowId: 1, active: false, autoDiscardable: false, url: "https://user-pinned.example" },
    ],
  });
  const callOrder = [];
  chrome.debugger.sendCommand = async ({ tabId }, method, params) => {
    callOrder.push({ tabId, method, params });
    if (method === "Emulation.setFocusEmulationEnabled" && params?.enabled) {
      chrome.tabsMap.get(tabId).frozen = false;
      return {};
    }
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: `F${tabId}` } } };
    if (method === "Network.getResponseBody") {
      return { body: '{"ok":true,"payload":"0123456789"}', base64Encoded: false };
    }
    return {};
  };

  const cdp = new CdpManager({ chromeApi: chrome, timers });
  t.after(() => cdp.dispose());

  // 1. ensureTabLive sends Emulation.setFocusEmulationEnabled(true) BEFORE Page/Runtime/Network.enable
  await cdp.ensureTabLive(101);
  const methods101 = callOrder.filter((c) => c.tabId === 101).map((c) => c.method);
  const focusIdx = methods101.indexOf("Emulation.setFocusEmulationEnabled");
  const pageIdx = methods101.indexOf("Page.enable");
  assert.ok(focusIdx >= 0 && pageIdx > focusIdx, `focus emulation must run before domain enables: ${methods101}`);
  assert.equal(chrome.tabsMap.get(101).frozen, false);
  assert.equal(chrome.tabsMap.get(101).autoDiscardable, false);
  assert.equal(cdp.nonDiscardableByUsTabs.has(101), true);

  // Warm fast-path: zero extra sendCommand calls on second ensureTabLive
  const countAfterWarm = callOrder.length;
  await cdp.ensureTabLive(101);
  assert.equal(callOrder.length, countAfterWarm);

  // 2. Pre-existing autoDiscardable: false is preserved (never clobbered back to true on detach)
  await cdp.ensureTabLive(102);
  assert.equal(cdp.nonDiscardableByUsTabs.has(102), false);
  await cdp.detach(102);
  assert.equal(chrome.tabsMap.get(102).autoDiscardable, false);

  // 3. getNetworkResponseBody truncates cleanly at maxChars
  const bodyRes = await cdp.getNetworkResponseBody(101, "req-1", { maxChars: 12 });
  assert.equal(bodyRes.requestId, "req-1");
  assert.equal(bodyRes.body, '{"ok":true,"');
  assert.equal(bodyRes.truncated, true);
  assert.equal(bodyRes.totalLength, 34);

  // 4. emulate applies viewport, media, geolocation, timezone, locale, userAgent, network, blockedUrls, extraHeaders & reset
  const emu = await cdp.emulate(101, {
    viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
    colorScheme: "dark",
    reducedMotion: "reduce",
    geolocation: { latitude: 37.5665, longitude: 126.978 },
    timezone: "Asia/Seoul",
    locale: "ko-KR",
    userAgent: "TestMobile/1.0",
    networkPreset: "slow-3g",
    blockedUrls: ["*.png"],
    extraHeaders: { "X-Test": "1" },
  });
  assert.ok(emu.applied.includes("viewport"));
  assert.ok(emu.applied.includes("media"));
  assert.ok(emu.applied.includes("network"));
  assert.equal(emu.active.viewport.width, 390);
  assert.equal(emu.active.colorScheme, "dark");
  assert.deepEqual(emu.active.blockedUrls, ["*.png"]);

  const resetRes = await cdp.emulate(101, { reset: true });
  assert.equal(resetRes.reset, true);
  assert.deepEqual(resetRes.active, {});

  // 5. Detaching restores autoDiscardable: true on tabs we modified
  await cdp.detach(101);
  assert.equal(chrome.tabsMap.get(101).autoDiscardable, true);
  assert.equal(cdp.nonDiscardableByUsTabs.has(101), false);

  // 6. restoreOrphanedNonDiscardables cleans up session-persisted orphans after SW restart
  await chrome.storage.session.set({ cdpbridgeNonDiscardableTabsV1: [101] });
  chrome.tabsMap.get(101).autoDiscardable = false;
  const cdp2 = new CdpManager({ chromeApi: chrome, timers });
  t.after(() => cdp2.dispose());
  const restored = await cdp2.restoreOrphanedNonDiscardables();
  assert.deepEqual(restored, [101]);
  assert.equal(chrome.tabsMap.get(101).autoDiscardable, true);
});

test("DomBridge aborts immediately when a JS dialog is already open or opens mid-executeScript", async (t) => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 111, windowId: 1, active: true, url: "https://dialog.example" }],
  });
  const cdp = new CdpManager({ chromeApi: chrome, timers });
  t.after(() => cdp.dispose());
  const dom = createDomBridge({ chromeApi: chrome, timers, cdp });

  // 1. Mid-flight dialog opening aborts hanging executeScript immediately
  chrome.scripting.executeScript = async () => new Promise(() => {});
  const midFlight = dom.callDomEngine(111, "generateTree", [{}], 0);
  await new Promise(setImmediate);
  chrome.debugger.onEvent.emit({ tabId: 111 }, "Page.javascriptDialogOpening", {
    type: "confirm",
    message: "Delete item?",
  });
  await assert.rejects(midFlight, /Blocked by open JavaScript confirm dialog \("Delete item\?"\)/);

  // 2. Subsequent call fails synchronously without calling executeScript while dialog remains open
  let called = false;
  chrome.scripting.executeScript = async () => {
    called = true;
    return [{ result: {} }];
  };
  await assert.rejects(
    dom.callDomEngine(111, "generateTree", [{}], 0),
    /Blocked by open JavaScript confirm dialog/
  );
  assert.equal(called, false);
});

test("DomBridge auto-wakes a mid-flight frozen tab via ensureTabLive(forceWake) and retries once", async (t) => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 112, windowId: 1, active: false, frozen: true, url: "https://midfreeze.example" }],
  });
  chrome.debugger.sendCommand = async ({ tabId }, method, params) => {
    if (method === "Emulation.setFocusEmulationEnabled" && params?.enabled) {
      chrome.tabsMap.get(tabId).frozen = false;
      return {};
    }
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F112" } } };
    return {};
  };
  let attempts = 0;
  chrome.scripting.executeScript = async (opts) => {
    if (opts?.files) return [{ result: { ok: true } }];
    attempts += 1;
    if (attempts === 1) {
      return new Promise(() => {}); // hangs while frozen
    }
    return [{ result: { pageContent: "thawed ok", elementCount: 1 } }];
  };

  const cdp = new CdpManager({ chromeApi: chrome, timers });
  t.after(() => cdp.dispose());
  const dom = createDomBridge({ chromeApi: chrome, timers, cdp });

  const callP = dom.callDomEngine(112, "generateTree", [{}], 0);
  await new Promise((r) => setTimeout(r, 5));
  const frozenTimerId = [...timers.timeouts.entries()].find(([, v]) => v.ms === 2000)?.[0];
  assert.ok(frozenTimerId != null);
  timers.runTimeout(frozenTimerId);

  const res = await callP;
  assert.equal(attempts, 2);
  assert.equal(chrome.tabsMap.get(112).frozen, false);
  assert.equal(res.pageContent, "thawed ok");
});
