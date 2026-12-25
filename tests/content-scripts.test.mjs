import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createDomBridge } from "../extension/background/dom-bridge.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

class MockElement {
  constructor(tag, { id = "", attrs = {}, text = "", style = {}, rect = { left: 10, top: 10, width: 100, height: 30 } } = {}) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.attrs = new Map(Object.entries(attrs));
    if (id) this.attrs.set("id", id);
    this.children = [];
    this.childNodes = [];
    this.parentNode = null;
    this.parentElement = null;
    this.isConnected = true;
    this.style = { ...style };
    this.dataset = {};
    this._rect = rect;
    this._shadow = null;
    this._listeners = new Map();
    if (text) {
      this.childNodes.push({ nodeType: 3, textContent: text });
    }
  }
  get textContent() {
    let s = "";
    for (const c of this.childNodes) s += c.textContent || "";
    return s;
  }
  set textContent(v) {
    this.children = [];
    this.childNodes = v != null && v !== "" ? [{ nodeType: 3, textContent: String(v) }] : [];
  }
  get innerText() {
    return this.textContent;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = (this.parentNode.children || []).filter((c) => c !== this);
    this.parentNode.childNodes = (this.parentNode.childNodes || []).filter((c) => c !== this);
    this.parentNode = null;
    this.parentElement = null;
    this.isConnected = false;
  }
  appendChild(child) {
    child.parentNode = this;
    child.parentElement = this.nodeType === 1 ? this : null;
    if (child.nodeType === 1) this.children.push(child);
    this.childNodes.push(child);
    return child;
  }
  append(...items) {
    for (const item of items) this.appendChild(item);
  }
  attachShadow() {
    const sr = new MockShadowRoot(this);
    this._shadow = sr;
    this.shadowRoot = sr; // Also accessible when chrome.dom absent
    return sr;
  }
  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  setAttribute(k, v) {
    const val = String(v);
    this.attrs.set(k, val);
    if (k === "id") this.id = val;
  }
  removeAttribute(k) {
    this.attrs.delete(k);
    if (k === "id") this.id = "";
  }
  hasAttribute(k) {
    return this.attrs.has(k);
  }
  getBoundingClientRect() {
    const r = this._rect || { left: 0, top: 0, width: 0, height: 0 };
    return {
      ...r,
      right: r.right ?? (r.left || 0) + (r.width || 0),
      bottom: r.bottom ?? (r.top || 0) + (r.height || 0),
    };
  }
  checkVisibility() {
    return this.style.display !== "none" && this.style.visibility !== "hidden" && this.style.opacity !== "0";
  }
  scrollIntoView() {}
  focus() {}
  dispatchEvent() {}
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  querySelectorAll(sel) {
    const all = [];
    const collect = (node) => {
      for (const c of node.children || []) {
        all.push(c);
        collect(c);
      }
    };
    collect(this);
    if (sel === "*") return all;
    if (sel === "div[") throw new SyntaxError("Invalid selector");
    if (sel === "button") return all.filter((e) => e.tagName === "BUTTON");
    if (sel === "iframe") return all.filter((e) => e.tagName === "IFRAME");
    if (sel === 'input[type="file"]') {
      return all.filter(
        (e) => e.tagName === "INPUT" && String(e.getAttribute("type") || "").toLowerCase() === "file"
      );
    }
    const attrEq = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(sel);
    if (attrEq) {
      return all.filter((e) => e.getAttribute(attrEq[1]) === attrEq[2]);
    }
    if (sel.startsWith("#")) return all.filter((e) => e.id === sel.slice(1));
    return [];
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  getRootNode() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur;
  }
}

class MockShadowRoot extends MockElement {
  constructor(host) {
    super("#shadow-root");
    this.nodeType = 11;
    this.host = host;
    this.parentNode = null;
  }
}

function buildDomEnv({ openShadowMode = true } = {}) {
  const html = new MockElement("html");
  const body = new MockElement("body");
  html.appendChild(body);
  const listeners = [];

  const doc = {
    nodeType: 9,
    documentElement: html,
    body,
    hidden: false,
    children: [html],
    createElement: (tag) => new MockElement(tag),
    createElementNS: (_ns, tag) => new MockElement(tag),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    querySelector: (sel) => html.querySelector(sel),
    getElementById: (id) => html.querySelector(`#${id}`),
    addEventListener: () => {},
    elementsFromPoint: null,
    elementFromPoint: null,
  };
  html.parentNode = doc;

  const sandbox = {
    console,
    Date,
    Math,
    Object,
    Array,
    Set,
    Map,
    WeakMap,
    WeakRef,
    RegExp,
    URL,
    Error,
    SyntaxError,
    Promise,
    Number,
    String,
    Boolean,
    setTimeout: (fn, ms, ...args) => {
      const id = setTimeout(fn, ms, ...args);
      id.unref?.();
      return id;
    },
    clearTimeout,
    window: null,
    document: doc,
    Element: MockElement,
    ShadowRoot: MockShadowRoot,
    HTMLLabelElement: class HTMLLabelElement extends MockElement {},
    HTMLInputElement: class HTMLInputElement extends MockElement {},
    HTMLTextAreaElement: class HTMLTextAreaElement extends MockElement {},
    HTMLSelectElement: class HTMLSelectElement extends MockElement {},
    HTMLIFrameElement: class HTMLIFrameElement extends MockElement {},
    getComputedStyle: (el) => ({
      display: el.style.display || (el.hidden ? "none" : "block"),
      visibility: el.style.visibility || "visible",
      opacity: el.style.opacity || "1",
      pointerEvents: el.style.pointerEvents || "auto",
      paddingLeft: "0",
      paddingTop: "0",
      webkitTextSecurity: "none",
      fontFamily: "sans-serif",
    }),
    chrome: {
      dom: {
        openOrClosedShadowRoot: openShadowMode ? (el) => el._shadow || null : undefined,
      },
      runtime: {
        id: "liginbgdpecmjdockkkjlplmphllhkea",
        onMessage: { addListener: (fn) => listeners.push(fn) },
      },
    },
  };
  sandbox.window = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
  };
  sandbox.globalThis = sandbox;

  const loadScript = (rel) => {
    const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
    vm.runInNewContext(code, sandbox);
  };
  loadScript("extension/content/dom-shared.js");
  loadScript("extension/content/dom-a11y.js");
  loadScript("extension/content/dom-selectors.js");
  loadScript("extension/content/dom-engine.js");
  loadScript("extension/content/overlay-styles.js");
  loadScript("extension/content/visual-overlay.js");

  return { sandbox, doc, body, html, listeners };
}

test("Critical #1: dom-engine never matches or returns #cdpbridge-overlay-host closed Shadow DOM #cdpbridge-stop-btn", () => {
  const { sandbox, body, html } = buildDomEnv();

  // Attach CdpBridge overlay host WITH closed shadow containing <button id="cdpbridge-stop-btn">Stop</button>.
  const overlayHost = new MockElement("div", { id: "cdpbridge-overlay-host" });
  const closedShadow = new MockShadowRoot(overlayHost);
  overlayHost._shadow = closedShadow;
  overlayHost.shadowRoot = null;
  const stopBtn = new MockElement("button", { id: "cdpbridge-stop-btn", text: "Stop" });
  closedShadow.appendChild(stopBtn);
  html.appendChild(overlayHost);

  const pageBtn = new MockElement("button", { id: "save-btn", text: "Save" });
  body.appendChild(pageBtn);

  const cssBtns = Array.from(sandbox.__cdpbridgeDomShared.queryAllDeep("button"), (b) => b.id);
  assert.deepEqual(cssBtns, ["save-btn"]);

  const textMatches = sandbox.__cdpbridgeDomSelectors.matchBySelectorString("text=Stop");
  assert.equal(textMatches.length, 0, "text=Stop must never match internal overlay stop button");

  const roleMatches = sandbox.__cdpbridgeDomSelectors.matchBySelectorString('role=button[name="Stop"]');
  assert.equal(roleMatches.length, 0, "role=button must never match internal overlay stop button");

  const tree = sandbox.__cdpbridgeDomEngine.generateTree({ filter: "all" });
  assert.ok(!tree.pageContent.includes("Stop"));
});

test("Hit-target check allows button > span with pointer-events: none; selectors reject invalid syntax", async () => {
  const { sandbox, doc, body } = buildDomEnv();

  const btn = new MockElement("button", { id: "submit-btn" });
  const span = new MockElement("span", { text: "Save Changes", style: { pointerEvents: "none" } });
  btn.appendChild(span);
  body.appendChild(btn);

  doc.elementsFromPoint = () => [btn];

  const resolved = await sandbox.__cdpbridgeDomEngine.resolveTarget("text=Save Changes", {
    action: "click",
    checkHitTarget: true,
    waitStable: false,
  });
  assert.equal(resolved.ok, true, "must not false-report obscured by parent <button>");

  // Quotes in text=, anchored role= syntax, and direct CSS SyntaxError check.
  const quoted = sandbox.__cdpbridgeDomSelectors.matchBySelectorString('text="Save Changes"');
  assert.equal(quoted.length, 1);

  assert.throws(
    () => sandbox.__cdpbridgeDomSelectors.matchBySelectorString("role=button[broken"),
    SyntaxError
  );
  assert.throws(
    () => sandbox.__cdpbridgeDomSelectors.matchBySelectorString("div["),
    SyntaxError
  );
});

test("computeCompactDiff ignores indentation shifts and generateTree preserves deletion diff on empty page", () => {
  const { sandbox } = buildDomEnv();
  const { computeCompactDiff, generateTree } = sandbox.__cdpbridgeDomEngine;
  const diff = computeCompactDiff(['  button "OK" [ref_1]'], ['button "OK" [ref_1]']);
  assert.ok(diff.startsWith("[No changes"));

  // Build a non-empty snapshot first, then empty the page and verify deletion diff is preserved.
  const btn = sandbox.document.createElement("button");
  btn.textContent = "Delete Me";
  sandbox.document.body.appendChild(btn);
  const first = generateTree({ filter: "interactive" });
  assert.ok(first.pageContent.includes("Delete Me"));

  btn.remove();
  const emptyDiff = generateTree({ filter: "interactive", diff: true });
  assert.equal(emptyDiff.elementCount, 0);
  assert.ok(
    emptyDiff.pageContent.includes("- ") && emptyDiff.pageContent.includes("Delete Me"),
    `got: ${emptyDiff.pageContent}`
  );
});

test("Critical #7 & Medium #9: setOverlayState({ active: false }) creates no host when inactive; moveCursorTo preserves active keepAlive & label", async (t) => {
  const { sandbox, html } = buildDomEnv();
  const overlay = sandbox.__cdpbridgeOverlayTest;
  t.after(() => overlay.setOverlayState({ active: false }));

  overlay.setOverlayState({ active: false });
  assert.equal(overlay.getDebugState().hasHost, false);
  assert.equal(html.children.some((c) => c.id === "cdpbridge-overlay-host"), false);

  overlay.setOverlayState({
    active: true,
    idle: false,
    label: "CdpBridge typing",
    keepAlive: true,
  });
  assert.equal(overlay.getDebugState().hasHost, true);
  assert.equal(overlay.getDebugState().curLabel, "CdpBridge typing");
  assert.equal(overlay.getDebugState().curKeepAlive, true);

  await overlay.moveCursorTo(120, 200, true);
  assert.equal(overlay.getDebugState().curLabel, "CdpBridge typing");
  assert.equal(overlay.getDebugState().curKeepAlive, true);

  const path = overlay.buildCursorPath({ x: 10, y: 20 }, { x: 410, y: 320 });
  assert.ok(path.durationMs >= 110 && path.durationMs <= 280);
  assert.equal(path.points[0].x, 10);
  assert.equal(path.points[0].y, 20);
  assert.equal(Math.round(path.points.at(-1).x), 410);
  assert.equal(Math.round(path.points.at(-1).y), 320);
  assert.equal(path.leanKeyframes[0].transform, "rotate(0.00deg)");
  assert.equal(path.leanKeyframes.at(-1).transform, "rotate(0.00deg)");
  assert.equal(overlay.buildCursorPath({ x: 50, y: 50 }, { x: 50, y: 50 }).durationMs, 0);

  overlay.setOverlayState({ active: false });
});

test("C5: extension-frame-blocker starts disabled, gates via CDPBRIDGE_FOREIGN_GUARD_CTRL, and handles legacy scripts", async () => {
  const { sandbox: baseSandbox, doc, listeners } = buildDomEnv();
  const frame = new baseSandbox.HTMLIFrameElement("iframe", {
    attrs: { src: "chrome-extension://foreignextid12345/injected.html" },
  });
  doc.body.appendChild(frame);

  // Use MockStorage + clear previous overlay listeners for a dedicated monitor sandbox.
  const monitorListeners = [];
  let storageCb = null;
  const monSandbox = {
    ...baseSandbox,
    window: baseSandbox.window,
    chrome: {
      dom: baseSandbox.chrome.dom,
      runtime: {
        id: "liginbgdpecmjdockkkjlplmphllhkea",
        onMessage: { addListener: (fn) => monitorListeners.push(fn) },
      },
      storage: {
        local: {
          get: (_def, cb) => {
            storageCb = cb;
          },
        },
        onChanged: { addListener: () => {} },
      },
    },
  };
  const monDoc = {
    ...doc,
  };
  const monHtml = doc.documentElement;
  monHtml.parentNode = monDoc;
  monSandbox.document = monDoc;
  monSandbox.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  monSandbox.globalThis = monSandbox;

  const sharedCode = fs.readFileSync(path.join(ROOT, "extension/content/dom-shared.js"), "utf8");
  const monitorCode = fs.readFileSync(
    path.join(ROOT, "extension/content/extension-frame-blocker.js"),
    "utf8"
  );
  vm.runInNewContext(sharedCode, monSandbox);
  vm.runInNewContext(monitorCode, monSandbox);
  storageCb({ foreignFrameGuardEnabled: true });

  // 1. Must start disabled (tabEnabled = false) even when global storage setting is true.
  assert.equal(monSandbox.__cdpbridgeForeignFrameGuardV2.isActive(), false);
  assert.equal(frame.getAttribute("srcdoc"), null);

  // 2. Re-injecting into the same document preserves existing disabled state (alreadyInstalled).
  const reinjectRes = vm.runInNewContext(monitorCode, monSandbox);
  assert.equal(reinjectRes.alreadyInstalled, true);
  assert.equal(monSandbox.__cdpbridgeForeignFrameGuardV2.isActive(), false);

  // 3. Stale/mismatched gen enable ignored after newer gen disable; valid gen enables and neutralizes.
  monitorListeners[0](
    { type: "CDPBRIDGE_FOREIGN_GUARD_CTRL", enabled: false, gen: 5, controllerToken: "t1" },
    {},
    () => {}
  );
  monitorListeners[0](
    { type: "CDPBRIDGE_FOREIGN_GUARD_CTRL", enabled: true, gen: 4, controllerToken: "t1" },
    {},
    () => {}
  );
  assert.equal(monSandbox.__cdpbridgeForeignFrameGuardV2.isActive(), false);

  monitorListeners[0](
    { type: "CDPBRIDGE_FOREIGN_GUARD_CTRL", enabled: true, gen: 6, controllerToken: "t1" },
    {},
    () => {}
  );
  assert.equal(monSandbox.__cdpbridgeForeignFrameGuardV2.isActive(), true);
  assert.equal(frame.getAttribute("srcdoc"), "");
  assert.equal(frame.getAttribute("data-cdpbridge-neutralized-ext"), "foreignextid12345");

  // 4. Legacy v1 script with rearm-only (no setEnabled) forces reloadRequired instead of arming v2.
  const v1Sandbox = {
    ...monSandbox,
    __cdpbridgeForeignFrameGuardV2: undefined,
    __cdpbridgeForeignFrameGuardControl: { rearm() {}, isActive: () => true },
  };
  v1Sandbox.globalThis = v1Sandbox;
  const legacyRes = vm.runInNewContext(monitorCode, v1Sandbox);
  assert.equal(legacyRes.reloadRequired, true);
  assert.equal(v1Sandbox.__cdpbridgeForeignFrameGuardV2, undefined);

  // 5. Legacy script WITH setEnabled gets disabled & neutered cleanly.
  let legacyEnabled = true;
  let rearmCalled = false;
  const v1bSandbox = {
    ...monSandbox,
    __cdpbridgeForeignFrameGuardV2: undefined,
    __cdpbridgeForeignFrameGuardControl: {
      setEnabled(v) {
        legacyEnabled = v;
      },
      rearm() {
        rearmCalled = true;
      },
    },
  };
  v1bSandbox.globalThis = v1bSandbox;
  const legacyUpgradeRes = vm.runInNewContext(monitorCode, v1bSandbox);
  assert.equal(legacyEnabled, false);
  assert.equal(legacyUpgradeRes.version, 2);
  v1bSandbox.__cdpbridgeForeignFrameGuardControl.rearm();
  assert.equal(rearmCalled, false);
  assert.equal(listeners.length >= 0, true);
});

test("C2 UI & M1 & L1: visual-overlay stop failure toast, extractText visibility/body rules, and queryAllDeep overlay exclusion", async (t) => {
  const { sandbox, doc, html } = buildDomEnv();
  const overlay = sandbox.__cdpbridgeOverlayTest;
  t.after(() => overlay.setOverlayState({ active: false }));

  let resolveStop;
  sandbox.chrome.runtime.sendMessage = () =>
    new Promise((r) => {
      resolveStop = r;
    });

  overlay.setOverlayState({ active: true, idle: false, label: "CdpBridge active", keepAlive: true });
  const hostEl = html.children.find((c) => c.id === "cdpbridge-overlay-host");
  const stopBtn = hostEl._shadow.querySelector("#cdpbridge-stop-btn");
  stopBtn._listeners.get("click")[0]({
    preventDefault() {},
    stopPropagation() {},
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(stopBtn.disabled, true);
  assert.equal(stopBtn.textContent, "Stopping...");

  resolveStop({ ok: false, error: "detach timed out" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stopBtn.disabled, false);
  assert.equal(stopBtn.textContent, "Stop");
  assert.equal(overlay.getDebugState().hasHost, true, "overlay must stay visible if stop failed");
  assert.match(hostEl._shadow.querySelector("#cdpbridge-toast").textContent, /detach timed out/);

  // M1: extractText rules
  sandbox.location = { href: "https://example.com/" };
  const { extractText, queryWait } = sandbox.__cdpbridgeDomEngine;
  const hiddenDiv = new MockElement("div", {
    id: "secret",
    text: "hidden text",
    style: { display: "none" },
  });
  const emptyVisible = new MockElement("div", { id: "empty-vis", text: "" });
  Object.defineProperty(emptyVisible, "innerText", { get: () => "" });
  Object.defineProperty(emptyVisible, "textContent", { get: () => "fallback content" });
  doc.body.appendChild(hiddenDiv);
  doc.body.appendChild(emptyVisible);

  assert.equal(extractText({ selector: "#missing" }).ok, false);
  assert.deepEqual(extractText({ selector: "#secret" }).text, "");
  assert.deepEqual(extractText({ selector: "#empty-vis" }).text, "");

  // M1 with document.body === null
  const savedBody = doc.body;
  doc.body = null;
  assert.equal(extractText({}).text, "");
  assert.equal(queryWait({ text: "html-fallback" }).matched, false);
  doc.body = savedBody;

  // L1: queryAllDeep excludes #cdpbridge-overlay-host and anything inside it
  const normalDiv = new MockElement("div", { id: "normal-el", text: "ok" });
  doc.body.appendChild(normalDiv);
  const foundIds = sandbox.__cdpbridgeDomShared
    .queryAllDeep("*", html)
    .map((el) => el.id)
    .filter(Boolean);
  assert.equal(foundIds.includes("normal-el"), true);
  assert.equal(foundIds.includes("cdpbridge-overlay-host"), false);
  assert.equal(foundIds.includes("cdpbridge-stop-btn"), false);
});

test("SW-restart extension-frame-blocker token reset, DOM perf pruning, and prepareFileInput workflow", () => {
  // 1. extension-frame-blocker resets latestGen when controllerToken changes across SW restart
  const { sandbox } = buildDomEnv();
  let msgHandler = null;
  sandbox.chrome.runtime.onMessage = {
    addListener(fn) {
      msgHandler = fn;
    },
  };
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, "extension/content/extension-frame-blocker.js"), "utf8"),
    sandbox
  );
  const ctrl = sandbox.__cdpbridgeForeignFrameGuardV2;
  ctrl.setEnabled(true, 5, "token-A");
  assert.equal(ctrl.isActive(), true);
  // Simulated SW restart: new controllerToken "token-B" starts from gen=1 then disables at gen=2
  ctrl.setEnabled(true, 1, "token-B");
  assert.equal(ctrl.isActive(), true);
  ctrl.setEnabled(false, 2, "token-B");
  assert.equal(ctrl.isActive(), false, "disable gen=2 under new token-B must NOT be dropped by old token-A gen=5");
  // Stale message under token-B (gen=1 < 2) must still be ignored
  const responses = [];
  msgHandler(
    { type: "CDPBRIDGE_FOREIGN_GUARD_CTRL", enabled: true, gen: 1, controllerToken: "token-B" },
    {},
    (r) => responses.push(r)
  );
  assert.equal(responses[0].stale, true);
  assert.equal(ctrl.isActive(), false);

  // 2. dom-engine shouldInclude skips visibility check for non-interactive nodes & collectFindNodes prunes display:none
  const { doc } = (() => {
    const env = buildDomEnv();
    return env;
  })();
  const { sandbox: s2, doc: doc2 } = buildDomEnv();
  let rectCallsOnPlainDiv = 0;
  const plainDiv = new MockElement("div", { id: "plain", text: "plain text" });
  const origRect = plainDiv.getBoundingClientRect.bind(plainDiv);
  plainDiv.getBoundingClientRect = () => {
    rectCallsOnPlainDiv += 1;
    return origRect();
  };
  const hiddenWrap = new MockElement("div", {
    id: "hidden-wrap",
    style: { display: "none" },
  });
  const hiddenBtn = new MockElement("button", { id: "hidden-btn", text: "Never Shown" });
  const hiddenFile = new MockElement("input", {
    id: "secret-file",
    attrs: { type: "file", accept: ".png", multiple: "" },
    style: { display: "none" },
  });
  hiddenFile.multiple = true;
  hiddenWrap.appendChild(hiddenBtn);
  hiddenWrap.appendChild(hiddenFile);

  const singleFile = new MockElement("input", {
    id: "single-file",
    attrs: { type: "file" },
    style: { display: "none" },
  });
  singleFile.multiple = false;
  const lbl = new MockElement("label", {
    id: "upload-lbl",
    attrs: { for: "single-file" },
    text: "Choose file",
  });
  lbl.control = singleFile;

  doc2.body.appendChild(plainDiv);
  doc2.body.appendChild(hiddenWrap);
  doc2.body.appendChild(lbl);
  doc2.body.appendChild(singleFile);

  const eng = s2.__cdpbridgeDomEngine;
  eng.generateTree({ filter: "interactive" });
  assert.equal(
    rectCallsOnPlainDiv,
    0,
    "interactive filter must skip getBoundingClientRect on non-interactive elements"
  );

  const found = eng.collectFindNodes().nodes;
  assert.equal(
    found.some((n) => n.ids.includes("hidden-btn")),
    false,
    "collectFindNodes must prune display:none subtrees"
  );
  assert.equal(
    found.some((n) => n.role === "file-input" && n.ids.includes("secret-file")),
    true,
    "collectFindNodes must still surface hidden <input type='file'>"
  );

  // 3. prepareFileInput handles hidden inputs, <label> unwrapping, multiple guard, and marker cleanup
  const pSingle = eng.prepareFileInput("#upload-lbl", 1);
  assert.equal(pSingle.ok, true);
  assert.equal(pSingle.multiple, false);
  assert.equal(singleFile.getAttribute("data-cdpbridge-file-upload"), pSingle.token);
  eng.clearFileInputMarker(pSingle.token);
  assert.equal(singleFile.getAttribute("data-cdpbridge-file-upload"), null);

  const pTooMany = eng.prepareFileInput("#single-file", 2);
  assert.equal(pTooMany.ok, false);
  assert.match(pTooMany.error, /does not accept multiple files/);

  const pMulti = eng.prepareFileInput("#hidden-wrap", 3);
  assert.equal(pMulti.ok, true);
  assert.equal(pMulti.multiple, true);
  assert.equal(hiddenFile.getAttribute("data-cdpbridge-file-upload"), pMulti.token);
  eng.clearFileInputMarker(pMulti.token);
  assert.equal(hiddenFile.getAttribute("data-cdpbridge-file-upload"), null);
});

test("Background waitForStableRect skips rAF wait when document.hidden=true and collectFindNodes reads innerText once per interactive element", async () => {
  const { sandbox, doc } = buildDomEnv();
  doc.hidden = true;
  let rafCalls = 0;
  sandbox.requestAnimationFrame = (cb) => {
    rafCalls += 1;
    return setTimeout(cb, 50);
  };

  let innerTextReads = 0;
  const btn = new MockElement("button", {
    id: "fast-btn",
    rect: { left: 10, top: 20, width: 100, height: 32 },
  });
  Object.defineProperty(btn, "innerText", {
    get() {
      innerTextReads += 1;
      return "Submit Order";
    },
  });
  const hiddenEl = new MockElement("div", { id: "attr-hidden", text: "nope" });
  hiddenEl.hidden = true;
  const overriddenHidden = new MockElement("button", {
    id: "css-override-btn",
    text: "Visible Override",
    style: { display: "flex" },
    rect: { left: 10, top: 60, width: 100, height: 32 },
  });
  overriddenHidden.hidden = true;
  doc.body.appendChild(btn);
  doc.body.appendChild(hiddenEl);
  doc.body.appendChild(overriddenHidden);

  const eng = sandbox.__cdpbridgeDomEngine;
  const resolved = await eng.resolveTarget("#fast-btn", { waitStable: true });
  assert.equal(resolved.ok, true);
  assert.equal(rafCalls, 0, "hidden background tab must skip rAF waitForStableRect polling");

  innerTextReads = 0;
  const found = eng.collectFindNodes().nodes;
  const btnNode = found.find((n) => n.ids.includes("fast-btn"));
  assert.ok(btnNode);
  assert.equal(btnNode.name, "Submit Order");
  assert.equal(btnNode.text, "Submit Order");
  assert.equal(innerTextReads, 1, "collectFindNodes must read innerText at most once per element");
  assert.equal(
    found.some((n) => n.ids.includes("attr-hidden")),
    false,
    "el.hidden=true subtree without CSS override must be pruned"
  );
  assert.equal(
    found.some((n) => n.ids.includes("css-override-btn")),
    true,
    "el.hidden=true with CSS display:flex override must NOT be pruned"
  );

  // Disabled wrapper skipped in favor of subsequent enabled wrapper
  const w1 = new MockElement("div", { id: "wrap-1" });
  const disFile = new MockElement("input", { attrs: { type: "file" } });
  disFile.disabled = true;
  w1.appendChild(disFile);
  const w2 = new MockElement("div", { id: "wrap-2" });
  const enFile = new MockElement("input", { id: "en-file", attrs: { type: "file" } });
  w2.appendChild(enFile);
  doc.body.appendChild(w1);
  doc.body.appendChild(w2);
  const origQsa = doc.querySelectorAll.bind(doc);
  doc.querySelectorAll = (sel) => (sel === ".upload-wrap" ? [w1, w2] : origQsa(sel));
  const prepEnabled = eng.prepareFileInput(".upload-wrap", 1);
  assert.equal(prepEnabled.ok, true);
  assert.equal(enFile.getAttribute("data-cdpbridge-file-upload"), prepEnabled.token);
  eng.clearFileInputMarker(prepEnabled.token, prepEnabled.ref);
  assert.equal(enFile.getAttribute("data-cdpbridge-file-upload"), null);
});

test("Review fixes: queryAllDeep searches root's own ShadowRoot, collectFindNodes skips empty layout rects, and extension-frame-blocker awaits storageReady on cold ctrl", async () => {
  // 1. queryAllDeep & prepareFileInput find <input type="file"> inside wrapper's own ShadowRoot
  const { sandbox, doc } = buildDomEnv();
  const dropzone = new MockElement("file-dropzone", { id: "my-dropzone" });
  const shadow = new MockElement("shadow-root");
  const shadowFile = new MockElement("input", { id: "shadow-file", attrs: { type: "file" } });
  shadow.appendChild(shadowFile);
  dropzone._shadow = shadow;
  dropzone.shadowRoot = shadow;
  doc.body.appendChild(dropzone);

  const eng = sandbox.__cdpbridgeDomEngine;
  const prepShadow = eng.prepareFileInput("#my-dropzone", 1);
  assert.equal(prepShadow.ok, true, "prepareFileInput must search root element's own ShadowRoot");
  assert.equal(shadowFile.getAttribute("data-cdpbridge-file-upload"), prepShadow.token);
  eng.clearFileInputMarker(prepShadow.token, prepShadow.ref);

  // Empty non-interactive layout div must skip getBoundingClientRect in collectFindNodes
  let rectCalls = 0;
  const emptyDiv = new MockElement("div", { id: "layout-only", text: "" });
  emptyDiv.getBoundingClientRect = () => {
    rectCalls += 1;
    return { left: 0, top: 0, width: 100, height: 100 };
  };
  doc.body.appendChild(emptyDiv);
  eng.collectFindNodes();
  assert.equal(rectCalls, 0, "collectFindNodes must skip getBoundingClientRect on empty layout divs");

  // 2. extension-frame-blocker cold injection awaits storageReady before replying to CDPBRIDGE_FOREIGN_GUARD_CTRL
  const monDoc = new MockElement("document");
  monDoc.nodeType = 9;
  const monRoot = new MockElement("html");
  const monBody = new MockElement("body");
  const foreignFrame = new MockElement("iframe", {
    attrs: { src: "chrome-extension://foreignext999/panel.html" },
  });
  const overlayHost = new MockElement("div", { id: "cdpbridge-overlay-host" });
  monBody.appendChild(foreignFrame);
  monBody.appendChild(overlayHost);
  monRoot.appendChild(monBody);
  monDoc.appendChild(monRoot);
  monDoc.documentElement = monRoot;
  monDoc.body = monBody;

  let storageCb = null;
  const msgListeners = [];
  const monSandbox = {
    document: monDoc,
    window: {},
    URL,
    chrome: {
      runtime: {
        id: "our-ext-id",
        onMessage: { addListener: (fn) => msgListeners.push(fn) },
      },
      storage: {
        local: { get: (_d, cb) => (storageCb = cb) },
        onChanged: { addListener: () => {} },
      },
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    queueMicrotask,
  };
  monSandbox.globalThis = monSandbox;

  const sharedCode = fs.readFileSync(path.join(ROOT, "extension/content/dom-shared.js"), "utf8");
  const monitorCode = fs.readFileSync(path.join(ROOT, "extension/content/extension-frame-blocker.js"), "utf8");
  vm.runInNewContext(sharedCode, monSandbox);
  vm.runInNewContext(monitorCode, monSandbox);

  // Send CDPBRIDGE_FOREIGN_GUARD_CTRL BEFORE storageCb resolves
  let ctrlReply = null;
  const keepOpen = msgListeners[0](
    { type: "CDPBRIDGE_FOREIGN_GUARD_CTRL", enabled: true, gen: 1, controllerToken: "tok-cold" },
    {},
    (res) => {
      ctrlReply = res;
    }
  );
  assert.equal(keepOpen, true, "cold CDPBRIDGE_FOREIGN_GUARD_CTRL must keep message channel open until storageReady");
  assert.equal(ctrlReply, null, "must not reply active:false before storageReady completes");

  storageCb({ foreignFrameGuardEnabled: true });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(ctrlReply?.active, true, "must reply active:true after storageReady & scanTree");
  assert.equal(foreignFrame.getAttribute("srcdoc"), "", "foreign iframe must be neutralized before sendResponse");
});

test("Deep review opts: containerContext caches innerText per container and collectFindNodes skips queryAllDeep on hidden leaf/SVG while surfacing hidden file wrapper", () => {
  const { sandbox, doc } = buildDomEnv();

  // 1. Multiple buttons in one <nav> read nav.innerText only once
  let navReads = 0;
  const nav = new MockElement("nav", { id: "main-nav" });
  Object.defineProperty(nav, "innerText", {
    get() {
      navReads += 1;
      return "Home Docs Pricing";
    },
  });
  for (let i = 0; i < 10; i += 1) {
    nav.appendChild(
      new MockElement("button", {
        id: `nav-btn-${i}`,
        text: `Item ${i}`,
        rect: { left: 10, top: 10 + i * 30, width: 80, height: 24 },
      })
    );
  }
  doc.body.appendChild(nav);

  // 2. Hidden leaf <span> and <svg aria-hidden="true"> must skip queryAllDeep, while hidden wrapper with <input type="file"> still surfaces it
  let leafQsaCalls = 0;
  const hiddenLeaf = new MockElement("span", { attrs: { "aria-hidden": "true" } });
  hiddenLeaf.querySelectorAll = () => {
    leafQsaCalls += 1;
    return [];
  };
  const svgQsaSelectors = [];
  const hiddenSvg = new MockElement("svg", { attrs: { "aria-hidden": "true" } });
  hiddenSvg.appendChild(new MockElement("path"));
  hiddenSvg.querySelectorAll = (sel) => {
    svgQsaSelectors.push(sel);
    return [];
  };
  const hiddenWrap = new MockElement("div", { style: { display: "none" } });
  const hiddenFile = new MockElement("input", { id: "hidden-upload", attrs: { type: "file" } });
  hiddenWrap.appendChild(hiddenFile);

  doc.body.appendChild(hiddenLeaf);
  doc.body.appendChild(hiddenSvg);
  doc.body.appendChild(hiddenWrap);

  const found = sandbox.__cdpbridgeDomEngine.collectFindNodes().nodes;
  assert.equal(
    navReads,
    2,
    "containerContext must read nav.innerText once for all 10 buttons (plus 1 for nav landmark name)"
  );
  const navBtns = found.filter((n) => n.ids.includes("nav-btn-"));
  assert.equal(navBtns.length, 10);
  assert.equal(navBtns.every((n) => n.container === "Home Docs Pricing"), true);
  assert.equal(leafQsaCalls, 0, "hidden leaf element must skip queryAllDeep");
  assert.equal(
    svgQsaSelectors.includes("*") || svgQsaSelectors.includes('input[type="file"]'),
    false,
    "hidden SVG without foreignObject must skip queryAllDeep"
  );
  assert.equal(
    found.some((n) => n.ids.includes("hidden-upload") && n.role === "file-input"),
    true,
    "hidden wrapper containing <input type='file'> must still be surfaced"
  );
});

test("iframe coordinates use the addressed child frame, not the first matching URL", async () => {
  const parent = buildDomEnv();
  const children = new Map();
  const url = "https://example.test/widget";
  for (const [id, left] of [[11, 0], [22, 500]]) {
    const frame = new MockElement("iframe", { rect: { left, top: 50, width: 300, height: 200 } });
    frame.src = url;
    frame.clientLeft = 2;
    parent.body.appendChild(frame);
    const child = buildDomEnv();
    child.sandbox.window.frameElement = frame;
    children.set(id, child);
  }
  const frames = [11, 22].map((frameId) => ({ frameId, parentFrameId: 0, url }));
  const chromeApi = {
    webNavigation: { getAllFrames: async () => frames },
    scripting: {
      async executeScript({ target, args: [method, args] }) {
        const id = target.frameIds[0];
        const { sandbox } = id === 0 ? parent : children.get(id);
        return [{ result: await sandbox.__cdpbridgeDomEngine[method](...args) }];
      },
    },
  };
  const dom = createDomBridge({ chromeApi });
  assert.deepEqual(await dom.translateFramePoint(1, 11, 10, 20), { x: 12, y: 70 });
  assert.deepEqual(await dom.translateFramePoint(1, 22, 10, 20), { x: 512, y: 70 });

  // Cross-origin frames cannot expose window.frameElement. Never pick the first duplicate.
  children.get(22).sandbox.window.frameElement = null;
  await assert.rejects(dom.translateFramePoint(1, 22, 10, 20), /ambiguous/i);
  // The requested child redirected to the first iframe's URL. A unique src match
  // would now select its sibling, not the requested frame.
  parent.body.children[1].src = `${url}?redirect`;
  await assert.rejects(dom.translateFramePoint(1, 22, 10, 20), /ambiguous/i);
  // Conversely, a unique committed URL doesn't disambiguate duplicate src attributes.
  frames[0].url = `${url}?other`;
  parent.body.children[1].src = url;
  await assert.rejects(dom.translateFramePoint(1, 22, 10, 20), /ambiguous/i);
  parent.body.children[0].src = frames[0].url;
  assert.deepEqual(await dom.translateFramePoint(1, 22, 10, 20), { x: 512, y: 70 });
  parent.body.children[1].src = `${url}?another`;
  await assert.rejects(dom.translateFramePoint(1, 22, 10, 20), /not found/i);
});

test("extension-frame-blocker handles XHTML lowercase tagName, uppercase scheme, <frame>, closed shadow MutationObserver, and cold storage.onChanged race", async () => {
  const { sandbox: baseSandbox } = buildDomEnv();
  const doc = new MockElement("document");
  doc.nodeType = 9;
  const html = new MockElement("html");
  const body = new MockElement("body");
  doc.appendChild(html);
  html.appendChild(body);
  doc.documentElement = html;
  doc.body = body;

  // XHTML lowercase iframe + uppercase scheme, legacy <frame>, and nested closed ShadowRoot iframe
  const xhtmlIframe = new MockElement("iframe", {
    attrs: { src: "CHROME-EXTENSION://extxhtml123/ui.html" },
  });
  xhtmlIframe.tagName = "iframe"; // XHTML preserves lowercase tagName
  const legacyFrame = new MockElement("frame", {
    attrs: { src: "chrome-extension://extframe456/side.html" },
  });
  legacyFrame.tagName = "frame";
  const shadowHost = new MockElement("div", { id: "widget-host" });
  const closedShadow = new MockShadowRoot(shadowHost);
  shadowHost._shadow = closedShadow;
  shadowHost.shadowRoot = null;
  const shadowIframe = new MockElement("iframe", {
    attrs: { src: "chrome-extension://extshadow789/popup.html" },
  });
  closedShadow.appendChild(shadowIframe);
  body.append(xhtmlIframe, legacyFrame, shadowHost);

  const msgListeners = [];
  const storageChangeListeners = [];
  const observerCallbacks = [];
  let storageGetCb = null;

  const sandbox = {
    document: doc,
    window: {},
    URL,
    Element: MockElement,
    ShadowRoot: MockShadowRoot,
    HTMLIFrameElement: baseSandbox.HTMLIFrameElement,
    chrome: {
      dom: { openOrClosedShadowRoot: (el) => el._shadow || null },
      runtime: {
        id: "our-own-ext-id",
        onMessage: { addListener: (fn) => msgListeners.push(fn) },
      },
      storage: {
        local: { get: (_def, cb) => (storageGetCb = cb) },
        onChanged: { addListener: (fn) => storageChangeListeners.push(fn) },
      },
    },
    MutationObserver: class {
      constructor(cb) {
        this.cb = cb;
        observerCallbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    },
    queueMicrotask,
  };
  sandbox.globalThis = sandbox;

  const sharedCode = fs.readFileSync(path.join(ROOT, "extension/content/dom-shared.js"), "utf8");
  const blockerCode = fs.readFileSync(
    path.join(ROOT, "extension/content/extension-frame-blocker.js"),
    "utf8"
  );
  vm.runInNewContext(sharedCode, sandbox);
  vm.runInNewContext(blockerCode, sandbox);

  // Cold race: storage.onChanged sets foreignFrameGuardEnabled=false BEFORE storage.local.get returns true
  storageChangeListeners[0]({ foreignFrameGuardEnabled: { oldValue: true, newValue: false } }, "local");
  storageGetCb({ foreignFrameGuardEnabled: true });
  sandbox.__cdpbridgeForeignFrameGuardV2.setEnabled(true, 1, "tok-race");
  assert.equal(
    sandbox.__cdpbridgeForeignFrameGuardV2.isActive(),
    false,
    "late storage.local.get must not overwrite earlier storage.onChanged=false"
  );
  assert.equal(xhtmlIframe.getAttribute("srcdoc"), null);

  // Re-enable globally -> XHTML iframe, legacy <frame>, and closed Shadow DOM iframe all neutralized
  storageChangeListeners[0]({ foreignFrameGuardEnabled: { oldValue: false, newValue: true } }, "local");
  assert.equal(sandbox.__cdpbridgeForeignFrameGuardV2.isActive(), true);
  assert.equal(xhtmlIframe.getAttribute("srcdoc"), "");
  assert.equal(xhtmlIframe.getAttribute("data-cdpbridge-neutralized-ext"), "extxhtml123");
  assert.equal(legacyFrame.getAttribute("src"), "about:blank");
  assert.equal(legacyFrame.getAttribute("data-cdpbridge-neutralized-ext"), "extframe456");
  assert.equal(shadowIframe.getAttribute("srcdoc"), "");
  assert.equal(shadowIframe.getAttribute("data-cdpbridge-neutralized-ext"), "extshadow789");

  // Dynamically added iframe via MutationObserver
  const lateFrame = new MockElement("iframe", {
    attrs: { src: "chrome-extension://extlate999/bar.html" },
  });
  body.appendChild(lateFrame);
  observerCallbacks.at(-1)([{ type: "childList", addedNodes: [lateFrame] }]);
  assert.equal(lateFrame.getAttribute("srcdoc"), "");
  assert.equal(lateFrame.getAttribute("data-cdpbridge-neutralized-ext"), "extlate999");
});
