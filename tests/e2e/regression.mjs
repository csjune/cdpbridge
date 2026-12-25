import assert from "node:assert/strict";
import { before, test } from "node:test";
import { buildBridge, launch } from "./browser.mjs";
import { until } from "./fixture.mjs";

let bridge;
before(() => { bridge = buildBridge(); });

function scenario(name, options, run) {
  test(name, { timeout: 30_000 }, async (t) => {
    const browser = await launch(t, bridge, options);
    await run(browser);
  });
}

const click = (b, tabId, target) => b.call("cdpbridge_click", { tabId, target, wait: "none" });

async function pressStop(b, tabId, after = 0) {
  await b.wait("visible", after);
  // CDP temporarily changes the pill label and therefore the button's position.
  // Measure it under the same label that will be active during dispatch.
  const { result } = await b.cdp(tabId, "DOM.getDocument", { depth: -1, pierce: true });
  const queue = [result.root];
  let button;
  while (queue.length) {
    const node = queue.pop();
    if (node.attributes?.includes("cdpbridge-stop-btn")) {
      button = node;
      break;
    }
    queue.push(...(node.children || []), ...(node.shadowRoots || []));
  }
  assert.ok(button, "stop button not found");
  const box = await b.cdp(tabId, "DOM.getBoxModel", { backendNodeId: button.backendNodeId });
  const [x1, y1, , , x2, y2] = box.result.model.border;
  const mouse = (type, buttons) => b.cdp(tabId, "Input.dispatchMouseEvent", {
    type, x: (x1 + x2) / 2, y: (y1 + y2) / 2, buttons, button: "left", clickCount: 1,
  });
  await mouse("mousePressed", 1);
  // The stop also cancels the command that released the mouse button.
  await mouse("mouseReleased", 0).catch((err) => assert.match(err.message, /stopped|detached/i));
  assert.equal((await b.wait("stop-click", after)).trusted, true);
}

async function stoppedBatch(b, code) {
  const batch = b.start("cdpbridge_js_eval", { scopeId: "implicit", code }); // deliberately no tabId
  await pressStop(b, b.tabId);
  // The child cancellation can reach the caller before the kernel reset reply.
  const error = await batch.result.then(() => null, (err) => err);
  assert.ok(!b.events.some((e) => e.name === "unexpected-navigation"), "navigation reached the server after stop");
  assert.match(error?.message ?? "", /Kernel reset|stopped by user/i, "the batch resumed after stop");
  await b.wait("hidden");
  const tab = (await b.tabs()).find((t) => t.id === b.tabId);
  assert.equal(tab.debuggerAttached, false);
  assert.equal(tab.url, b.origin + "/initial");
}

scenario("stop: a trusted overlay click resets the implicit tab's JS kernel", {}, async (b) => {
  await stoppedBatch(b, "state.started = true; await browser.wait({ ms: 10000 });");
  const next = await b.call("cdpbridge_js_eval", { scopeId: "implicit", code: "return !!state.started" });
  assert.equal(next.result, false, "the stopped worker must not be reused");
});

scenario("stop: catching a cancelled wait cannot resume navigation", {}, async (b) => {
  await stoppedBatch(b, `
    try { await browser.wait({ ms: 10000 }); } catch { /* attempt to keep running */ }
    await sleep(120);
    return browser.navigate({ url: '${b.origin}/unexpected', wait: 'none' });
  `);
});

async function frameButtons(b) {
  await b.call("cdpbridge_wait", { tabId: b.tabId, selector: "#ready" });
  const { body } = await b.call("cdpbridge_read_page", {
    tabId: b.tabId, filter: "interactive", frames: true,
  });
  const buttons = Object.fromEntries(
    [...body.matchAll(/button "(left|right) target" \[(f\d+_ref_\d+)\]/g)].map(([, side, ref]) => [side, ref])
  );
  assert.ok(buttons.left && buttons.right && buttons.left !== buttons.right, body);
  return buttons;
}

async function expectHits(b, expected) {
  // postMessage from an iframe is asynchronous even after mouseReleased returns.
  const hits = await until(`frame hits: ${expected}`, async () => {
    const actual = await b.page(b.tabId, "window.hits");
    return actual.length >= expected.length && actual;
  });
  assert.deepEqual(hits, expected);
}

scenario("iframe: same origin, duplicate URL targets the requested sibling", { page: "/frames/same" }, async (b) => {
  const buttons = await frameButtons(b);
  await click(b, b.tabId, buttons.right);
  await expectHits(b, ["right"]);
  await click(b, b.tabId, buttons.left);
  await expectHits(b, ["right", "left"]);
});

for (const variant of ["duplicate", "redirect"]) {
  scenario(`iframe: cross-origin ${variant} rejects ambiguous coordinates`, { page: `/frames/${variant}` }, async (b) => {
    const buttons = await frameButtons(b);
    for (const ref of Object.values(buttons)) {
      await assert.rejects(click(b, b.tabId, ref), /ambiguous iframe/i);
    }
    await expectHits(b, []);
  });
}

scenario("iframe: a unique cross-origin URL still accepts input", { page: "/frames/unique" }, async (b) => {
  const buttons = await frameButtons(b);
  await click(b, b.tabId, buttons.right);
  await expectHits(b, ["right"]);
});

async function assertRestored(b, tabId) {
  const updates = () => b.events.filter((e) => e.name === "muted-changed" && e.tabId === tabId);
  await until("real unmute event", () => updates().at(-1)?.muted === false);
  const tab = (await b.tabs()).find((t) => t.id === tabId);
  assert.equal(tab.active, false);
  assert.equal(tab.debuggerAttached, false);
  assert.notEqual(tab.autoDiscardable, false);
}

scenario("mute: stopping background input restores the original tab audio", {}, async (b) => {
  const tabId = await b.open("/mute");
  const initial = await b.wait("muted-initial");
  assert.equal(initial.tabId, tabId);
  assert.equal(initial.active, false);
  assert.equal(initial.muted, true);
  assert.equal((await b.tabs()).find((t) => t.id === tabId).debuggerAttached, true);
  await b.call("cdpbridge_click", { tabId, target: "#ready", wait: "none" });
  const after = b.events.length;
  const wait = b.start("cdpbridge_wait", { tabId, ms: 10_000 });
  await pressStop(b, tabId, after);
  await assert.rejects(wait.result, /stopped/i);
  await assertRestored(b, tabId);
});

scenario("mute: the mute reply arrives after debugger detach", { delay: "mute" }, async (b) => {
  const tabId = await b.open("/mute-late#armed");
  const initial = await b.wait("muted-initial");
  assert.equal(initial.tabId, tabId);
  assert.equal(initial.muted, true);
  // Stop once to detach & unmute, leaving a live background unmuted tab so the next click re-mutes under hold.
  const firstStopAfter = b.events.length;
  const firstWait = b.start("cdpbridge_wait", { tabId, ms: 10_000 });
  await pressStop(b, tabId, firstStopAfter);
  await assert.rejects(firstWait.result, /stopped/i);
  await assertRestored(b, tabId);

  const beforeClickEvents = b.events.length;
  const { result: input } = b.start("cdpbridge_click", { tabId, target: "#ready", wait: "none" });
  await b.wait("held:mute", beforeClickEvents);
  await b.wait("held:stop", beforeClickEvents);
  b.release("stop");
  await b.wait("stop-click", beforeClickEvents);
  await assert.rejects(input, /stopped/i);
  await until("debugger detached before mute reply", async () =>
    (await b.tabs()).find((t) => t.id === tabId)?.debuggerAttached === false
  );
  b.release("mute");
  await assertRestored(b, tabId);
});

for (const reason of ["failure", "cancellation"]) {
  scenario(`close: partial ${reason} disarms the surviving tab's guard`, { delay: "remove" }, async (b) => {
    const first = await b.open("/first");
    const middle = await b.open("/middle");
    const survivor = await b.open("/guard");
    await b.call("cdpbridge_wait", { tabId: survivor, selector: "#ready" });
    await b.page(survivor, "document.title");
    await b.wait("guard-on");
    assert.equal((await b.tabs()).find((tab) => tab.id === survivor)?.debuggerAttached, true);
    const after = b.events.length;
    const close = b.start("cdpbridge_tabs", { action: "close", tabIds: [first, middle, survivor] });
    await b.wait("held:remove");
    assert.ok(!(await b.tabs()).some((tab) => tab.id === first));
    if (reason === "failure") {
      // Another real close wins the second tab after pre-validation.
      await b.call("cdpbridge_tabs", { action: "close", tabId: middle });
    } else {
      close.cancel();
      await b.wait("cancelled");
    }
    b.release("remove");
    if (reason === "failure") await assert.rejects(close.result, new RegExp(`No tab with id: ${middle}`));
    await b.wait("guard-off", after);
    const tabs = await b.tabs();
    assert.equal(tabs.some((tab) => tab.id === middle), reason === "cancellation");
    assert.equal(tabs.find((tab) => tab.id === survivor)?.debuggerAttached, false);
  });
}

for (const delay of [null, "overlay"]) {
  const when = delay ? "during activation" : "during a running wait";
  scenario(`overlay: MCP cancellation ${when} hides the pill and border`, { delay }, async (b) => {
    const waiting = b.start("cdpbridge_wait", { tabId: b.tabId, ms: 10_000 });
    if (delay) await b.wait("held:overlay");
    await b.wait("visible");
    const after = b.events.length;
    waiting.cancel();
    if (delay) {
      await b.wait("cancelled");
      b.release("overlay");
    }
    await b.wait("hidden", after);
  });
}

scenario("collapsed: default collapsed group loads SPA with visible state, rAF, and autoDiscardable=false", {}, async (b) => {
  const created = await b.call("cdpbridge_tabs", {
    action: "create",
    url: b.origin + "/collapsed-spa",
    groupTitle: "Collapsed SPA",
  });
  const tabId = created.tab.id;
  assert.equal(created.tab.active, false);
  assert.equal(created.groupCollapsed, true);

  await b.call("cdpbridge_wait", { tabId, selector: "#hydrated", timeoutMs: 10_000 });
  const snap = await b.call("cdpbridge_read_page", { tabId });
  assert.match(snap.body, /Hydrated:42:visible/);
  assert.equal(await b.page(tabId, "window.__bootVis"), "visible");

  const list = await b.call("cdpbridge_tabs", { action: "list" });
  const group = list.tabGroups.find((g) => g.groupId === created.groupId);
  const tab = list.tabs.find((t) => t.id === tabId);
  assert.equal(group?.collapsed, true);
  assert.equal(tab?.debuggerAttached, true);
  assert.equal(tab?.autoDiscardable, false);
  assert.notEqual(tab?.frozen, true);
});

scenario("diagnostics: initial page-load console, network, and network_body captured from cdpbridge_tabs(create)", {}, async (b) => {
  const created = await b.call("cdpbridge_tabs", {
    action: "create",
    url: b.origin + "/collapsed-spa",
    groupTitle: "Initial Diagnostics",
  });
  const tabId = created.tab.id;
  await b.call("cdpbridge_wait", { tabId, selector: "#hydrated", timeoutMs: 10_000 });

  const consoleDiag = await b.call("cdpbridge_diagnostics", { tabId, action: "console" });
  assert.equal(consoleDiag.debuggerAttached, true);
  assert.ok(
    consoleDiag.entries.some((e) => String(e.text).includes("BOOT_SPA_READY")),
    `expected BOOT_SPA_READY in console logs: ${JSON.stringify(consoleDiag.entries)}`
  );

  const netDiag = await b.call("cdpbridge_diagnostics", {
    tabId,
    action: "network",
    filter: "/api/data",
  });
  const respEntry = netDiag.entries.find((e) => e.kind === "response" && e.status === 200);
  assert.ok(respEntry?.requestId, `expected /api/data 200 response: ${JSON.stringify(netDiag.entries)}`);

  const bodyRes = await b.call("cdpbridge_diagnostics", {
    tabId,
    action: "network_body",
    requestId: respEntry.requestId,
  });
  assert.deepEqual(JSON.parse(bodyRes.body), { source: "initial-load", ok: true, count: 42 });
});

scenario("dialog: blocking confirm dialog surfaced by cdpbridge_read_page and handled via cdpbridge_diagnostics", {}, async (b) => {
  const tabId = await b.open("/dialog");
  await b.call("cdpbridge_wait", { tabId, selector: "#ask" });
  await b.call("cdpbridge_click", { tabId, target: "#ask", wait: "none" });

  await until("dialog open", async () => {
    const status = await b.call("cdpbridge_diagnostics", { tabId, action: "dialog_status" });
    return status.open === true;
  });

  const readWhileBlocked = await b.call("cdpbridge_read_page", { tabId });
  assert.equal(readWhileBlocked.dialog?.open, true);
  assert.equal(readWhileBlocked.dialog?.type, "confirm");
  assert.equal(readWhileBlocked.dialog?.message, "Proceed with delete?");

  await b.call("cdpbridge_diagnostics", { tabId, action: "dialog_handle", accept: true });
  assert.equal(await b.page(tabId, "window.__confirmed"), true);
});

scenario("emulate: viewport, dark colorScheme, and reset apply live in collapsed background tab", {}, async (b) => {
  const tabId = await b.open("/emulate");
  await b.call("cdpbridge_wait", { tabId, selector: "#ready" });

  const applied = await b.call("cdpbridge_emulate", {
    tabId,
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
    colorScheme: "dark",
    timezone: "Asia/Seoul",
  });
  assert.equal(applied.active.viewport.width, 390);
  assert.equal(applied.active.colorScheme, "dark");

  const emulated = await b.page(
    tabId,
    "({ w: window.innerWidth, dark: matchMedia('(prefers-color-scheme: dark)').matches, tz: Intl.DateTimeFormat().resolvedOptions().timeZone })"
  );
  assert.equal(emulated.w, 390);
  assert.equal(emulated.dark, true);
  assert.equal(emulated.tz, "Asia/Seoul");

  await b.call("cdpbridge_emulate", { tabId, reset: true });
  const afterReset = await b.page(
    tabId,
    "({ w: window.innerWidth, dark: matchMedia('(prefers-color-scheme: dark)').matches })"
  );
  assert.notEqual(afterReset.w, 390);
});

scenario(
  "blocked: configured sensitive domain rules block matching URLs across MCP and REPL",
  { blockedDomains: ["mybank.test", "vault.test", "corp.test/secret/*"] },
  async (b) => {
    await assert.rejects(
      b.call("cdpbridge_tabs", { action: "create", url: "https://secure.mybank.test/login" }),
      /sensitive domain policy/i
    );
    await assert.rejects(
      b.call("cdpbridge_navigate", { tabId: b.tabId, url: "https://app.vault.test/signin" }),
      /sensitive domain policy/i
    );
    await assert.rejects(
      b.call("cdpbridge_js_eval", {
        scopeId: "blocked-check",
        code: "return await browser.newTab('https://app.corp.test/secret/keys');",
      }),
      /sensitive domain policy/i
    );
  }
);
