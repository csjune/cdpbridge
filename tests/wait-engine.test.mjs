import test from "node:test";
import assert from "node:assert/strict";
import { createChromeMock, createFakeTimers } from "./helpers/chrome-mock.mjs";
import { WaitEngine, matchesUrlPattern } from "../extension/background/wait-engine.js";
import { createDomBridge } from "../extension/background/dom-bridge.js";
import { createToolExecutor } from "../extension/background/tools.js";
import { CdpManager } from "../extension/background/cdp-manager.js";
import { SettingsStore } from "../extension/background/shared/settings.js";

test("H3: matchesUrlPattern does not misinterpret URL paths as regex", () => {
  assert.equal(matchesUrlPattern("https://example.com/users/other", "/users/id"), false);
  assert.equal(matchesUrlPattern("https://example.com/users/id", "/users/id"), true);
  assert.equal(matchesUrlPattern("https://example.com/api/v1/my", "/api/v1/my"), true);
  assert.equal(matchesUrlPattern("https://example.com/app/test", "/app/ui"), false);
  assert.equal(matchesUrlPattern("https://example.com/app/ui", "/app/ui"), true);
  assert.equal(matchesUrlPattern("https://example.com/en/other", "/en/us"), false);
  assert.equal(matchesUrlPattern("https://example.com/cdn/other", "/cdn/img"), false);
  assert.equal(matchesUrlPattern("https://example.com/dashboard", "/dashboard/"), false);
  assert.equal(matchesUrlPattern("https://example.com/orders/9876/done", "/orders\\/\\d+\\/done$/i"), true);
  assert.equal(matchesUrlPattern("https://example.com/checkout", "/checkout$/"), true);
  assert.equal(matchesUrlPattern("https://example.com/app/ui", "regex:^https://example\\.com/app/ui$"), true);
  assert.equal(matchesUrlPattern("https://example.com/app/ui/extra", "regex:^https://example\\.com/app/ui$"), false);
});

test("H4: waitForDomQuiet does not false-succeed on executeScript failures (-1)", async () => {
  const chrome = createChromeMock({
    initialTabs: [{ id: 1, windowId: 1, url: "https://example.com" }],
  });
  chrome.scripting.executeScript = async () => [{ error: { message: "Cannot access contents" } }];

  const we = new WaitEngine({ cdp: null, chromeApi: chrome });
  const res = await we.waitForDomQuiet(1, { quietMs: 40, maxMs: 90 });
  assert.equal(res.quiet, false);
  assert.equal(res.elementCount, null);
  we.dispose();
});

test("H4: waitForCondition injects missing dom-engine and honors quiet: true combo", async () => {
  const chrome = createChromeMock({
    initialTabs: [{ id: 2, windowId: 1, url: "https://example.com/done" }],
  });

  let injected = false;
  chrome.scripting.executeScript = async (inj) => {
    chrome.executeScriptCalls.push(inj);
    if (inj.files) {
      injected = true;
      return [{ frameId: 0, result: null }];
    }
    if (!injected) {
      return [{ frameId: 0, result: { __cdpbridgeMissingDomEngine: true } }];
    }
    // Subsequent queryWait or DOM quiet count call
    if (inj.args?.[0]?.selector) {
      return [{ frameId: 0, result: { matched: true } }];
    }
    return [{ frameId: 0, result: 42 }];
  };

  let ensureCalls = 0;
  const we = new WaitEngine({
    cdp: null,
    chromeApi: chrome,
    ensureDomEngine: async (tabId, frameIds) => {
      ensureCalls += 1;
      await chrome.scripting.executeScript({ target: { tabId, frameIds }, files: ["content/dom-engine.js"] });
    },
  });

  const res = await we.waitForCondition(2, {
    url: "/done",
    selector: ".ready",
    quiet: true,
    timeoutMs: 1000,
  });
  assert.equal(res.ok, true);
  assert.equal(res.quiet, true);
  assert.equal(ensureCalls, 1);
  we.dispose();
});

test("H4: waitForCondition rejects empty options, respects AbortSignal, and fails fast on fatalError", async () => {
  const chrome = createChromeMock({
    initialTabs: [{ id: 3, windowId: 1, url: "https://example.com" }],
  });
  const we = new WaitEngine({ cdp: null, chromeApi: chrome });

  await assert.rejects(we.waitForCondition(3, {}), /requires at least one/);

  const ac = new AbortController();
  const waitP = we.waitForCondition(3, { ms: 5000 }, { signal: ac.signal });
  ac.abort(new Error("user stopped"));
  await assert.rejects(waitP, /user stopped/);

  chrome.scripting.executeScript = async () => [
    { frameId: 0, result: { matched: false, fatalError: "Invalid selector syntax" } },
  ];
  await assert.rejects(we.waitForCondition(3, { selector: "div[", timeoutMs: 5000 }), /Invalid selector syntax/);
  we.dispose();
});

test("C3: waitForCondition enforces unified deadline with collapsed group hint, and cdpbridge_scroll(toTop/toBottom) never retries", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 4, windowId: 1, url: "https://example.com", groupId: 77 }],
    initialGroups: [{ id: 77, windowId: 1, title: "Collapsed", color: "blue", collapsed: true }],
  });
  chrome.scripting.executeScript = () => new Promise(() => {});

  const we = new WaitEngine({ cdp: null, chromeApi: chrome, timers });
  const waitP = we.waitForCondition(4, { text: "Loaded", timeoutMs: 250 });
  await new Promise((r) => setTimeout(r, 0));
  timers.flushAllTimeouts();
  await assert.rejects(waitP, /cdpbridge_wait timed out after 250ms.*collapsed group 77/);

  // Combo quiet after slow primary match with tight remaining budget must NOT force >= 100ms extra floor.
  let step = 0;
  chrome.scripting.executeScript = async () => {
    step += 1;
    if (step === 1) {
      await new Promise((r) => setTimeout(r, 35));
      return [{ frameId: 0, result: { matched: true } }];
    }
    return [{ frameId: 0, result: 10 }];
  };
  const realWe = new WaitEngine({ cdp: null, chromeApi: chrome });
  const combo = await realWe.waitForCondition(4, {
    selector: ".done",
    quiet: true,
    timeoutMs: 45,
  });
  assert.equal(combo.ok, true);
  assert.equal(combo.quiet, false);

  // cdpbridge_scroll(toTop) must bound executeScript via domBridge and NOT retry on timeout.
  let scrollAttempts = 0;
  chrome.scripting.executeScript = (inj) => {
    if (inj.files) {
      return Promise.resolve([{ frameId: 0, result: { version: 2 } }]);
    }
    scrollAttempts += 1;
    return new Promise(() => {});
  };
  const settings = new SettingsStore(chrome);
  const cdp = new CdpManager({ settings, chromeApi: chrome, timers });
  const domBridge = createDomBridge({ chromeApi: chrome, timers, execTimeoutMs: 500 });
  const tools = createToolExecutor({ cdp, domBridge, settings, chromeApi: chrome });

  const scrollP = tools.call("cdpbridge_scroll", { tabId: 4, toTop: true });
  await new Promise((r) => setTimeout(r, 0));
  timers.flushAllTimeouts();
  await assert.rejects(scrollP, /DOM script execution timed out after 500ms on tab 4/);
  assert.equal(scrollAttempts, 1, "cdpbridge_scroll(toTop) must not auto-retry");

  cdp.dispose();
  settings.dispose();
  realWe.dispose();
  we.dispose();
});

test("WaitEngine classifies hash fragment navigation as spa and uses single-shot MutationObserver fast-path for waitForDomQuiet", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 8, windowId: 1, active: true, url: "https://spa.example/#home" }],
  });
  const fragListeners = [];
  chrome.webNavigation.onReferenceFragmentUpdated = {
    addListener: (fn) => fragListeners.push(fn),
    removeListener: (fn) => {
      const idx = fragListeners.indexOf(fn);
      if (idx >= 0) fragListeners.splice(idx, 1);
    },
  };

  let execCount = 0;
  chrome.scripting.executeScript = async () => {
    execCount += 1;
    return [{ result: { quiet: true, elementCount: 7 } }];
  };

  const we = new WaitEngine({ chromeApi: chrome, timers });
  const navRes = await we.runAndWait(
    8,
    async () => {
      for (const fn of fragListeners) fn({ tabId: 8, frameId: 0, url: "https://spa.example/#tab2" });
    },
    { wait: "auto" }
  );
  assert.equal(navRes.navigation.navigated, true);
  assert.equal(navRes.navigation.kind, "spa");

  const quietRes = await we.waitForDomQuiet(8, { quietMs: 80, maxMs: 1000 });
  assert.equal(quietRes.quiet, true);
  assert.equal(quietRes.elementCount, 7);
  assert.equal(execCount, 1, "MutationObserver fast-path must settle in a single executeScript call");

  we.dispose();
  assert.equal(fragListeners.length, 0, "dispose must remove onReferenceFragmentUpdated listener");
});

test("waitForDomQuiet falls back cleanly from hidden background tab to SW polling without 1000ms renderer clamp", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 9, windowId: 1, active: false, url: "https://bg.example" }],
  });
  let calls = 0;
  chrome.scripting.executeScript = async ({ func, args }) => {
    calls += 1;
    // Execute the actual injected function against a mock hidden document to verify document.hidden fallback!
    const prevDoc = globalThis.document;
    const prevMO = globalThis.MutationObserver;
    try {
      globalThis.document = {
        hidden: true,
        documentElement: {},
        body: { getElementsByTagName: () => ({ length: 12 }) },
      };
      globalThis.MutationObserver = class {};
      const result = await func(...args);
      return [{ result }];
    } finally {
      globalThis.document = prevDoc;
      globalThis.MutationObserver = prevMO;
    }
  };

  const we = new WaitEngine({ chromeApi: chrome, timers });
  const quietP = we.waitForDomQuiet(9, { quietMs: 20, maxMs: 500 });
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
    timers.flushAllTimeouts();
  }
  const res = await quietP;
  assert.equal(res.quiet, true, "hidden background tab must settle via SW polling fallback");
  assert.equal(res.elementCount, 12);
  assert.ok(calls >= 2);
  we.dispose();
});

test("waitForCondition validates & honors ms combined with conditions and returns ok:true on standalone quiet", async () => {
  const chrome = createChromeMock({
    initialTabs: [{ id: 12, windowId: 1, url: "https://example.com/ready", active: true }],
  });
  chrome.scripting.executeScript = async ({ args }) => {
    // Handles both queryWait and waitForDomQuiet
    if (args?.[0] && typeof args[0] === "object" && "selector" in args[0]) {
      return [{ result: { matched: true } }];
    }
    return [{ result: { quiet: true, elapsedMs: 5, elementCount: 4 } }];
  };

  const we = new WaitEngine({ chromeApi: chrome });

  // Invalid ms combined with selector must reject instead of being silently ignored
  await assert.rejects(
    we.waitForCondition(12, { selector: "#ok", ms: "not-a-number" }),
    /'ms' must be a finite number/
  );

  // Valid ms combined with selector honors the post-condition settle wait
  const comboRes = await we.waitForCondition(12, { selector: "#ok", ms: 25, timeoutMs: 2000 });
  assert.equal(comboRes.ok, true);
  assert.ok(comboRes.waitedMs >= 20, `expected waitedMs >= 20, got ${comboRes.waitedMs}`);

  // Standalone quiet returns ok: true & waitedMs alongside quiet/elapsedMs/elementCount
  const quietOnly = await we.waitForCondition(12, { quiet: true, timeoutMs: 2000 });
  assert.equal(quietOnly.ok, true);
  assert.equal(quietOnly.quiet, true);
  assert.equal(typeof quietOnly.waitedMs, "number");
  we.dispose();
});
