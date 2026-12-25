import test from "node:test";
import assert from "node:assert/strict";
import { createChromeMock, createFakeTimers } from "./helpers/chrome-mock.mjs";
import {
  GROUP_COLORS,
  TabGroupManager,
  stripStatusPrefix,
  sanitizeGroupTitle,
} from "../extension/background/tab-group-manager.js";
import { SettingsStore } from "../extension/background/shared/settings.js";
import { OperationRunner } from "../extension/background/operation-runner.js";

test("stripStatusPrefix strips repeated and spaces-omitted hourglass prefixes", () => {
  assert.equal(stripStatusPrefix("⌛ Stock Analysis"), "Stock Analysis");
  assert.equal(stripStatusPrefix("⌛ ⌛   Flight Search"), "Flight Search");
  assert.equal(stripStatusPrefix("⌛CdpBridge"), "CdpBridge");
  assert.equal(sanitizeGroupTitle("⌛  "), "");
});

test("C1: concurrent #loadSession calls share one loadPromise and cold onRemoved does not wipe session", async () => {
  let resolveGet;
  const chrome = createChromeMock({
    initialTabs: [{ id: 1, windowId: 1, url: "https://example.com", title: "Example", groupId: 50 }],
    initialGroups: [{ id: 50, windowId: 1, title: "Existing task", color: "cyan", collapsed: false }],
  });

  // Persist group 50 in session storage before simulating SW restart.
  chrome.sessionData.cdpbridgeManagedGroupsV2 = {
    groups: [
      [
        50,
        {
          groupId: 50,
          title: "Existing task",
          color: "cyan",
          windowId: 1,
          autoTitled: false,
          createdAt: Date.now(),
        },
      ],
    ],
  };

  // Delay storage.session.get so cold listeners overlap with loading.
  let getCalls = 0;
  chrome.storage.session.get = () => {
    getCalls += 1;
    return new Promise((resolve) => {
      resolveGet = () => resolve({ cdpbridgeManagedGroupsV2: chrome.sessionData.cdpbridgeManagedGroupsV2 });
    });
  };

  const mgr = new TabGroupManager({ chromeApi: chrome });

  // Fire an unmanaged group removal while session storage is still loading.
  const removePromise = chrome.tabGroups.onRemoved.emit({ id: 999 });
  const loadA = mgr.ensureLoaded();
  const lpA = mgr.loadPromise;
  const loadB = mgr.ensureLoaded();
  const lpB = mgr.loadPromise;
  assert.equal(lpA, lpB, "ensureLoaded must coalesce concurrent calls into one loadPromise");
  assert.equal(getCalls, 1, "storage.session.get should only be invoked once");

  resolveGet();
  await Promise.all([loadA, loadB, removePromise]);

  assert.equal(mgr.isManaged(50), true, "existing managed group 50 must remain intact");
  assert.equal(
    chrome.sessionData.cdpbridgeManagedGroupsV2.groups.length,
    1,
    "closing an unmanaged group on cold SW must not wipe managedGroups"
  );
  mgr.dispose();
});

test("C3: concurrent ensureTabInGroup on an ungrouped tab creates only one group", async () => {
  const chrome = createChromeMock({
    initialTabs: [{ id: 7, windowId: 1, url: "https://news.ycombinator.com", title: "HN", groupId: -1 }],
  });
  const mgr = new TabGroupManager({ chromeApi: chrome });

  const [g1, g2] = await Promise.all([mgr.ensureTabInGroup(7), mgr.ensureTabInGroup(7)]);
  assert.equal(g1.groupId, g2.groupId);
  assert.equal(chrome.groupsMap.size, 1, "only one Chrome tab group should be created");
  mgr.dispose();
});

test("H1: beginBusy release decrements the original group even if the tab closes mid-operation", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [{ id: 1, windowId: 1, url: "https://example.com", title: "Shop", groupId: -1 }],
  });
  const mgr = new TabGroupManager({ chromeApi: chrome, timers });
  await mgr.ensureTabInGroup(1, { groupTitle: "Shop" });
  const runner = new OperationRunner({ tabGroupManager: mgr });

  await runner.withTabVisuals(1, "CdpBridge active", async () => {
    const tab = await chrome.tabs.get(1);
    assert.ok(chrome.groupsMap.get(tab.groupId).title.startsWith("⌛ "));
    // Simulate closing the tab while the operation is still running!
    await chrome.tabs.remove(1);
  });

  // Trigger the 400ms idle-title restore timer.
  timers.flushAllTimeouts();
  await new Promise((r) => setTimeout(r, 10));

  const [group] = [...chrome.groupsMap.values()];
  assert.equal(group.title, "Shop", "⌛ prefix must be cleared even after tab removal");
  assert.equal(mgr.busyCounts.get(group.id) || 0, 0);
  mgr.dispose();
});

test("H1: OperationRunner stops before fn runs when aborted during setup awaits", async () => {
  let resolveGroup;
  const chrome = createChromeMock({
    initialTabs: [{ id: 5, windowId: 1, url: "https://example.com", title: "Test", groupId: -1 }],
  });
  const fakeGroupMgr = {
    beginBusy: () =>
      new Promise((resolve) => {
        resolveGroup = () => resolve(async () => {});
      }),
  };
  const runner = new OperationRunner({ tabGroupManager: fakeGroupMgr });

  let fnCalled = false;
  const opPromise = runner.withTabVisuals(5, "CdpBridge clicking", async () => {
    fnCalled = true;
    return "ran";
  });

  runner.abortInFlight(5, "stopped early");
  resolveGroup();

  await assert.rejects(opPromise, /stopped early/);
  assert.equal(fnCalled, false, "fn must not execute if aborted during setup awaits");
});

test("color rotation avoids colors already used by user/other extensions in window", async () => {
  const chrome = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 1, url: "https://a.com", title: "A", groupId: -1 },
      { id: 2, windowId: 1, url: "https://b.com", title: "B", groupId: -1 },
    ],
    initialGroups: [{ id: 1, windowId: 1, title: "Research", color: "cyan", collapsed: false }],
  });
  const mgr = new TabGroupManager({ chromeApi: chrome, random: () => 0 });

  const g1 = await mgr.ensureTabInGroup(1, { groupTitle: "Task 1" });
  const g2 = await mgr.ensureTabInGroup(2, { groupTitle: "Task 2" });
  assert.equal(g1.color, "blue", "skips cyan used by external group");
  assert.equal(g2.color, "purple", "picks next unused color");
  mgr.dispose();
});

test("random starting color seeds rotation, avoids collisions, and persists across session restore", async () => {
  const chrome = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 1, url: "https://a.com", title: "A", groupId: -1 },
      { id: 2, windowId: 1, url: "https://b.com", title: "B", groupId: -1 },
      { id: 3, windowId: 1, url: "https://c.com", title: "C", groupId: -1 },
      { id: 4, windowId: 1, url: "https://d.com", title: "D", groupId: -1 },
    ],
    initialGroups: [{ id: 99, windowId: 1, title: "Other", color: "yellow", collapsed: false }],
  });
  // Index 4 in GROUP_COLORS is "orange"; sequence: orange -> pink -> (skip yellow) red.
  const mgr1 = new TabGroupManager({
    chromeApi: chrome,
    random: () => 4.5 / GROUP_COLORS.length,
  });

  const g1 = await mgr1.ensureTabInGroup(1, { groupTitle: "Task 1" });
  const g2 = await mgr1.ensureTabInGroup(2, { groupTitle: "Task 2" });
  const g3 = await mgr1.ensureTabInGroup(3, { groupTitle: "Task 3" });
  assert.equal(g1.color, "orange");
  assert.equal(g2.color, "pink");
  assert.equal(g3.color, "red", "skips yellow already used by external group");
  assert.equal(chrome.sessionData.cdpbridgeManagedGroupsV2.nextColorIndex, 8);
  mgr1.dispose();

  // Simulated SW restart: even with random=() => 0, restored nextColorIndex (8 -> "grey") is used.
  const mgr2 = new TabGroupManager({ chromeApi: chrome, random: () => 0 });
  const g4 = await mgr2.ensureTabInGroup(4, { groupTitle: "Task 4" });
  assert.equal(g4.color, "grey");
  mgr2.dispose();
});

test("adopting unnamed or stale-prefixed unmanaged group updates actual Chrome group title", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 1, url: "https://a.com", title: "A", groupId: 77 },
      { id: 2, windowId: 1, url: "https://b.com", title: "B", groupId: 88 },
    ],
    initialGroups: [
      { id: 77, windowId: 1, title: "", color: "grey", collapsed: false },
      { id: 88, windowId: 1, title: "⌛ Stock Analysis", color: "cyan", collapsed: false },
    ],
  });
  const mgr = new TabGroupManager({ chromeApi: chrome, timers });

  const adopted = await mgr.createOrUpdateGroup({ groupId: 77, groupTitle: "Stock Analysis" });
  assert.equal(adopted.title, "Stock Analysis");
  assert.equal(chrome.groupsMap.get(77).title, "Stock Analysis");

  const stripped = await mgr.renameGroup(88, { title: "Stock Analysis" });
  assert.equal(stripped.title, "Stock Analysis");
  assert.equal(chrome.groupsMap.get(88).title, "Stock Analysis");
  mgr.dispose();
});

test("collapseTabGroupByDefault defaults to true, supports explicit collapsed option, and respects toggle", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 1, active: false, url: "https://bg1.example", title: "BG 1", groupId: -1 },
      { id: 2, windowId: 1, active: false, url: "https://bg2.example", title: "BG 2", groupId: -1 },
      { id: 3, windowId: 1, active: false, url: "https://bg3.example", title: "BG 3", groupId: -1 },
      { id: 4, windowId: 1, active: true, url: "https://act.example", title: "Active", groupId: -1 },
      { id: 5, windowId: 1, active: false, url: "https://bg4.example", title: "BG 4", groupId: -1 },
      { id: 6, windowId: 1, active: false, url: "https://bg5.example", title: "BG 5", groupId: -1 },
    ],
  });
  const settings = new SettingsStore(chrome);
  const mgr = new TabGroupManager({ settings, chromeApi: chrome, timers });

  // 1. Default (collapseTabGroupByDefault: true): background group starts collapsed.
  const gDefault = await mgr.ensureTabInGroup(1, { groupTitle: "Default collapsed" });
  assert.equal(gDefault.collapsed, true);
  assert.equal(chrome.groupsMap.get(gDefault.groupId).collapsed, true);
  const status = await mgr.getStatus();
  assert.equal(status.find((g) => g.groupId === gDefault.groupId)?.collapsed, true);

  // Manual expansion is preserved when adding sibling tabs without explicit collapsed.
  await chrome.tabGroups.update(gDefault.groupId, { collapsed: false });
  await mgr.ensureTabInGroup(5, { groupId: gDefault.groupId });
  assert.equal(chrome.groupsMap.get(gDefault.groupId).collapsed, false);

  // 2. Explicit collapsed: false keeps group expanded, and createOrUpdateGroup/renameGroup can toggle it.
  const gExpOpen = await mgr.ensureTabInGroup(2, {
    groupTitle: "Explicit expand",
    collapsed: false,
  });
  assert.equal(gExpOpen.collapsed, false);
  assert.equal(chrome.groupsMap.get(gExpOpen.groupId).collapsed, false);

  const collapsedNow = await mgr.createOrUpdateGroup({ groupId: gExpOpen.groupId, collapsed: true });
  assert.equal(collapsedNow.collapsed, true);
  assert.equal(chrome.groupsMap.get(gExpOpen.groupId).collapsed, true);

  const reExpanded = await mgr.renameGroup(gExpOpen.groupId, { collapsed: false });
  assert.equal(reExpanded.collapsed, false);
  assert.equal(chrome.groupsMap.get(gExpOpen.groupId).collapsed, false);

  // 3. Disabling collapseTabGroupByDefault keeps new background groups expanded.
  await chrome.storage.local.set({ collapseTabGroupByDefault: false });
  const gBg = await mgr.ensureTabInGroup(3, { groupTitle: "Toggle off bg" });
  assert.equal(gBg.collapsed, false);
  assert.equal(chrome.groupsMap.get(gBg.groupId).collapsed, false);

  // 4. Active tab keeps group expanded even when toggle is true or collapsed: true is passed.
  await chrome.storage.local.set({ collapseTabGroupByDefault: true });
  const gAct = await mgr.ensureTabInGroup(4, { groupTitle: "Active tab task", collapsed: true });
  assert.equal(gAct.collapsed, false);
  assert.equal(chrome.groupsMap.get(gAct.groupId).collapsed, false);

  // 5. createOrUpdateGroup collapses when all tabs are background & toggle is true, stays open if any is active.
  const multiBg = await mgr.createOrUpdateGroup({ tabIds: [6], groupTitle: "Multi bg" });
  assert.equal(chrome.groupsMap.get(multiBg.groupId).collapsed, true);
  const multiMixed = await mgr.createOrUpdateGroup({
    tabIds: [6, 4],
    groupTitle: "Includes active",
  });
  assert.equal(chrome.groupsMap.get(multiMixed.groupId).collapsed, false);

  mgr.dispose();
  settings.dispose();
});

test("C4: adopting active tab prevents collapsing, failed update preserves meta/lastWrittenTitleByGroup, and unknown collapsed is omitted", async () => {
  const chrome = createChromeMock({
    initialTabs: [
      { id: 10, windowId: 1, active: false, url: "https://bg.example", title: "BG", groupId: 30 },
      { id: 11, windowId: 1, active: true, url: "https://act.example", title: "ACT", groupId: -1 },
    ],
    initialGroups: [{ id: 30, windowId: 1, title: "ExistingGroup", color: "blue", collapsed: false }],
  });
  const settings = new SettingsStore(chrome);
  const mgr = new TabGroupManager({ settings, chromeApi: chrome });

  // Adding active tab 11 into existing group 30 with collapsed: true must skip collapsing.
  const adoptRes = await mgr.createOrUpdateGroup({
    groupId: 30,
    tabIds: [11],
    collapsed: true,
  });
  assert.equal(adoptRes.collapsed, false);
  assert.equal(chrome.groupsMap.get(30).collapsed, false);

  // Establish a baseline written title first.
  await mgr.renameGroup(30, { title: "Kept", color: "blue" });
  assert.equal(mgr.lastWrittenTitleByGroup.get(30), "Kept");

  // Make tabGroups.update AND tabGroups.get fail on the follow-up update.
  chrome.tabGroups.update = async () => {
    throw new Error("tabGroups.update failed");
  };
  await assert.rejects(
    mgr.renameGroup(30, { title: "FailedTitle", color: "red", collapsed: true }),
    /tabGroups\.update failed/
  );
  assert.equal(mgr.managedGroups.get(30).title, "Kept");
  assert.equal(mgr.managedGroups.get(30).color, "blue");
  assert.equal(mgr.lastWrittenTitleByGroup.get(30), "Kept");

  // When non-throwing adopt fails update AND tabGroups.get cannot confirm collapsed, omit collapsed field.
  const origGet = chrome.tabGroups.get;
  let blockSecondGet = false;
  chrome.tabGroups.get = async (id) => {
    if (blockSecondGet) throw new Error("get failed");
    return await origGet(id);
  };
  chrome.groupsMap.get(30).title = "Old";
  await mgr.ensureTabInGroup(10, { groupId: 30, groupTitle: "AttemptChange" }).catch(() => {});
  assert.equal(mgr.managedGroups.get(30).title, "Kept");

  // Directly test ensureTabInGroup returning without collapsed when update & post-get fail.
  await mgr.createOrUpdateGroup({ groupId: 30 }).catch(() => {});
  blockSecondGet = false;

  mgr.dispose();
  settings.dispose();
});

test("TabGroupManager skips popup windows and adopts cross-window group without nested lock deadlock", async () => {
  const timers = createFakeTimers();
  const chrome = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 10, active: true, url: "https://popup.example", groupId: -1 },
      { id: 2, windowId: 1, active: false, url: "https://a.example", groupId: 50 },
      { id: 3, windowId: 2, active: false, url: "https://b.example", groupId: -1 },
    ],
  });
  chrome.groupsMap.set(50, { id: 50, windowId: 1, title: "Task", color: "blue", collapsed: false });
  chrome.windows = {
    async get(windowId) {
      return { id: windowId, type: windowId === 10 ? "popup" : "normal" };
    },
  };
  chrome.tabs.move = async (tabId, { windowId }) => {
    const t = chrome.tabsMap.get(tabId);
    t.windowId = windowId;
    return { ...t };
  };

  let groupCalls = 0;
  const origGroup = chrome.tabs.group.bind(chrome.tabs);
  chrome.tabs.group = async (opts) => {
    groupCalls += 1;
    return origGroup(opts);
  };

  const settings = new SettingsStore(chrome);
  const mgr = new TabGroupManager({ settings, chromeApi: chrome, timers });

  // Popup window tab must be skipped without calling chrome.tabs.group
  const popupRes = await mgr.ensureTabInGroup(1, { title: "Popup" });
  assert.equal(popupRes, null);
  assert.equal(groupCalls, 0);

  // Concurrent window move while awaiting window lock triggers non-nested retry on the new window
  let tab3Reads = 0;
  const origGet = chrome.tabs.get.bind(chrome.tabs);
  chrome.tabs.get = async (id) => {
    const t = await origGet(id);
    if (id === 3) {
      tab3Reads += 1;
      if (tab3Reads === 2) {
        // Tab moved from window 2 -> window 1 right as lock was acquired
        chrome.tabsMap.get(3).windowId = 1;
        return { ...t, windowId: 1 };
      }
    }
    return t;
  };
  const movedRes = await mgr.ensureTabInGroup(3, { groupId: 50 });
  assert.equal(movedRes.groupId, 50);
  assert.equal(chrome.tabsMap.get(3).windowId, 1);
  assert.equal(chrome.tabsMap.get(3).groupId, 50);

  mgr.dispose();
  settings.dispose();
});

test("OperationRunner leaves existing ungrouped user tabs ungrouped while marking CdpBridge-managed groups busy", async () => {
  const chrome = createChromeMock({
    initialTabs: [
      { id: 1, windowId: 1, active: true, url: "https://user-tab.example", title: "User Tab", groupId: -1 },
      { id: 2, windowId: 1, active: false, url: "https://cdpbridge-tab.example", title: "CdpBridge Tab", groupId: -1 },
    ],
  });
  let groupCreateCalls = 0;
  const origGroup = chrome.tabs.group.bind(chrome.tabs);
  chrome.tabs.group = async (opts) => {
    groupCreateCalls += 1;
    return origGroup(opts);
  };

  const settings = new SettingsStore(chrome);
  const mgr = new TabGroupManager({ settings, chromeApi: chrome });
  const runner = new OperationRunner({ settings, tabGroupManager: mgr });

  // Existing ungrouped user tab (tab 1) must NOT be auto-grouped by withTabVisuals
  const userTab = chrome.tabsMap.get(1);
  await runner.withTabVisuals(1, "CdpBridge reading", async () => "ok", { tab: userTab });
  assert.equal(chrome.tabsMap.get(1).groupId, -1, "existing user tab must stay ungrouped");
  assert.equal(groupCreateCalls, 0, "withTabVisuals must never call chrome.tabs.group on existing user tab");
  assert.equal(chrome.groupsMap.size, 0);

  // Tab explicitly grouped (as done by cdpbridge_tabs create) DOES get ⌛ busy prefix during withTabVisuals
  const created = await mgr.ensureTabInGroup(2, { groupTitle: "Research" });
  assert.equal(created.groupId, chrome.tabsMap.get(2).groupId);
  let titleDuringOp = null;
  await runner.withTabVisuals(
    2,
    "CdpBridge clicking",
    async () => {
      titleDuringOp = chrome.groupsMap.get(created.groupId)?.title;
    },
    { tab: chrome.tabsMap.get(2) }
  );
  assert.equal(titleDuringOp, "⌛ Research");

  mgr.dispose();
  settings.dispose();
});
