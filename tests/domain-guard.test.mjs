import test from "node:test";
import assert from "node:assert/strict";

import {
  checkUrlBlocked,
  countEffectiveRules,
  normalizeDomainRule,
  sanitizeDomainList,
} from "../extension/background/shared/domain-guard.js";
import { createServiceWorker } from "../extension/background/service-worker.js";
import { createChromeMock, createFakeTimers } from "./helpers/chrome-mock.mjs";

test("normalizeDomainRule parses domains, wildcards, exact hosts, paths, ports, and pasted URLs", () => {
  assert.equal(normalizeDomainRule("  MyBank.COM. "), "mybank.com");
  assert.equal(normalizeDomainRule("*.internal.corp"), "*.internal.corp");
  assert.equal(normalizeDomainRule("=Exact.Example.Com"), "=exact.example.com");
  assert.equal(normalizeDomainRule("github.com/settings/*"), "github.com/settings/*");
  assert.equal(normalizeDomainRule("localhost:8443/admin/"), "localhost:8443/admin");
  assert.equal(
    normalizeDomainRule("https://Mail.Example.Com/mail/u/0/?tab=rm#inbox"),
    "mail.example.com/mail/u/0"
  );
  assert.equal(normalizeDomainRule("https://vault.example.org/"), "vault.example.org");

  // Invalid or overly broad rules are rejected.
  for (const bad of [
    "",
    "   ",
    "# comment",
    "*",
    "*.*",
    ".",
    "=*.bad.com",
    "javascript:alert(1)",
    "bad host.com",
    "host:99999",
  ]) {
    assert.equal(normalizeDomainRule(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test("sanitizeDomainList deduplicates and ignores comments and invalid rules", () => {
  const list = sanitizeDomainList(`
    # My corporate domains
    https://Admin.Corp.Example/
    admin.corp.example
    *.staging.corp.example, mybank.com
    *
  `);
  assert.deepEqual(list, ["admin.corp.example", "*.staging.corp.example", "mybank.com"]);
});

test("checkUrlBlocked enforces domain, wildcard, exact host, path glob, port, and master toggle", () => {
  const emptyPolicy = { enabled: true, domains: [] };
  assert.equal(checkUrlBlocked("https://example.com/", emptyPolicy).blocked, false);
  assert.equal(countEffectiveRules(emptyPolicy), 0);

  const policy = {
    enabled: true,
    domains: [
      "mybank.com",
      "*.gov",
      "=exact.example.com",
      "localhost:9443",
      "github.com/settings/*",
      "corp.internal/secret/*",
    ],
  };

  // Root domain rule blocks apex and subdomains.
  const bank = checkUrlBlocked("https://secure.mybank.com/dashboard", policy);
  assert.equal(bank.blocked, true);
  assert.equal(bank.rule, "mybank.com");
  assert.equal(checkUrlBlocked("https://mybank.com/", policy).blocked, true);

  // Wildcard TLD rule blocks matching domains without false-matching unrelated hosts.
  assert.equal(checkUrlBlocked("https://www.irs.gov/payments", policy).blocked, true);
  assert.equal(checkUrlBlocked("https://evilgov.com/", policy).blocked, false);

  // Path glob blocks only matching subpath.
  assert.equal(checkUrlBlocked("https://github.com/settings/tokens", policy).blocked, true);
  assert.equal(checkUrlBlocked("https://github.com/csjune/cdpbridge", policy).blocked, false);

  // Exact host & port rules.
  assert.equal(checkUrlBlocked("https://exact.example.com/a", policy).blocked, true);
  assert.equal(checkUrlBlocked("https://sub.exact.example.com/a", policy).blocked, false);
  assert.equal(checkUrlBlocked("http://localhost:9443/api", policy).blocked, true);
  assert.equal(checkUrlBlocked("http://localhost:3000/api", policy).blocked, false);
  assert.equal(checkUrlBlocked("https://app.corp.internal/secret/keys", policy).blocked, true);
  assert.equal(checkUrlBlocked("https://app.corp.internal/public", policy).blocked, false);

  // Regular sites & chrome:// schemes are allowed.
  assert.equal(checkUrlBlocked("https://example.com/docs", policy).blocked, false);
  assert.equal(checkUrlBlocked("chrome://extensions", policy).blocked, false);

  // Master toggle OFF allows everything.
  assert.equal(
    checkUrlBlocked("https://secure.mybank.com/", { ...policy, enabled: false }).blocked,
    false
  );
  assert.equal(countEffectiveRules({ ...policy, enabled: false }), 0);
  assert.equal(countEffectiveRules(policy), 6);
});

test("ServiceWorker + Tools block configured domains across tabs, navigation, redirects, child iframes, and live policy updates", async () => {
  const chrome = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 1, active: true, url: "https://example.com/", title: "Example", groupId: -1 },
      { id: 2, windowId: 1, active: false, url: "https://secure.mybank.test/login", title: "MyBank", groupId: -1 },
    ],
  });
  await chrome.storage.local.set({
    blockedDomains: ["mybank.test", "vault.test", "pay.test"],
  });
  const timers = createFakeTimers();
  const sw = createServiceWorker({ chromeApi: chrome, timers });

  try {
    await sw.settings.ensureReady();

    // 1. cdpbridge_tabs(list) annotates blocked tabs without breaking listing.
    const listed = await sw.tools.call("cdpbridge_tabs", { action: "list" });
    const tab1 = listed.tabs.find((t) => t.id === 1);
    const tab2 = listed.tabs.find((t) => t.id === 2);
    assert.equal(tab1.blocked, undefined);
    assert.equal(tab2.blocked, true);
    assert.equal(tab2.blockedRule, "mybank.test");

    // 2. Opening, navigating to, reading, or closing a blocked domain tab is rejected.
    await assert.rejects(
      sw.tools.call("cdpbridge_tabs", { action: "create", url: "https://app.vault.test/signin" }),
      /sensitive domain policy/i
    );
    await assert.rejects(
      sw.tools.call("cdpbridge_read_page", { tabId: 2 }),
      /sensitive domain policy/i
    );
    await assert.rejects(
      sw.tools.call("cdpbridge_navigate", { tabId: 1, url: "https://secure.mybank.test/" }),
      /sensitive domain policy/i
    );
    await assert.rejects(
      sw.tools.call("cdpbridge_tabs", { action: "close", tabId: 2 }),
      /sensitive domain policy/i
    );

    // 3. Child iframe on a blocked domain is skipped in cdpbridge_read_page instead of injected.
    chrome.webNavigation.getAllFrames = async () => [
      { frameId: 0, parentFrameId: -1, url: "https://example.com/" },
      { frameId: 5, parentFrameId: 0, url: "https://checkout.pay.test/embed" },
    ];
    chrome.scripting.executeScript = async (inj) => {
      chrome.executeScriptCalls.push(inj);
      return [
        {
          frameId: inj.target?.frameIds?.[0] ?? 0,
          result: {
            pageContent: 'button "Pay" [ref_1]',
            elementCount: 1,
            iframeRefs: ["ref_iframe_1"],
          },
        },
      ];
    };
    const page = await sw.tools.call("cdpbridge_read_page", { tabId: 1, frames: true });
    assert.match(page.pageContent, /blocked sensitive domain: pay\.test/i);
    assert.ok(
      !chrome.executeScriptCalls.some((c) => c.target?.frameIds?.includes(5)),
      "must not inject scripts into blocked child iframe"
    );

    // 4. Popup status & policy update + automatic detach when active controlled tab becomes blocked.
    await sw.cdp.attach(1);
    assert.equal(chrome.attachedTargets.has(1), true);

    const statusBefore = await sw.messageHandlers.POPUP_GET_STATUS();
    assert.equal(statusBefore.activeTab.hostname, "example.com");
    assert.equal(statusBefore.activeTab.blocked, false);
    assert.equal(statusBefore.effectiveBlockedCount, 3);

    // Adding a path rule appends to existing rules.
    const updated = await sw.messageHandlers.POPUP_UPDATE_DOMAIN_POLICY({
      addRule: "https://example.com/anything",
    });
    assert.ok(updated.blockedDomains.includes("example.com/anything"));

    // Adding root domain blocks tab 1 and triggers reactive detach.
    await sw.messageHandlers.POPUP_UPDATE_DOMAIN_POLICY({ addRule: "example.com" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(chrome.attachedTargets.has(1), false, "newly blocked attached tab must detach");

    await assert.rejects(
      sw.tools.call("cdpbridge_read_page", { tabId: 1 }),
      /sensitive domain policy/i
    );

    // Invalid rule from popup throws cleanly.
    await assert.rejects(
      sw.messageHandlers.POPUP_UPDATE_DOMAIN_POLICY({ addRule: "*" }),
      /valid domain/i
    );

    // Disabling blocklist allows accessing previously blocked tab.
    await sw.messageHandlers.POPUP_UPDATE_DOMAIN_POLICY({ enabled: false });
    const afterOff = await sw.tools.call("cdpbridge_read_page", { tabId: 1, frames: false });
    assert.equal(afterOff.tabId, 1);

    // Clear all empties the blocklist cleanly.
    await sw.messageHandlers.POPUP_UPDATE_DOMAIN_POLICY({ enabled: true });
    const cleared = await sw.messageHandlers.POPUP_UPDATE_DOMAIN_POLICY({ clearAll: true });
    assert.deepEqual(cleared.blockedDomains, []);
    assert.equal(cleared.effectiveBlockedCount, 0);

    // 5. Redirect into a blocked domain mid-session triggers immediate CDP detach.
    await sw.messageHandlers.POPUP_UPDATE_DOMAIN_POLICY({ addRule: "sso.example.test" });
    await sw.cdp.attach(1);
    assert.equal(chrome.attachedTargets.has(1), true);
    chrome.tabsMap.get(1).url = "https://sso.example.test/signin";
    chrome.tabs.onUpdated.emit(1, { url: "https://sso.example.test/signin" }, chrome.tabsMap.get(1));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      chrome.attachedTargets.has(1),
      false,
      "redirect to blocked domain must immediately detach debugger"
    );
  } finally {
    sw.dispose();
  }
});
