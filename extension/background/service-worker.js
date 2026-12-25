/**
 * Extension MV3 Service Worker entry point: dependency wiring, popup/stop RPC routing,
 * watchdog alarm setup, and clean lifecycle teardown.
 */

import { SettingsStore } from "./shared/settings.js";
import {
  checkUrlBlocked,
  countEffectiveRules,
  normalizeDomainRule,
  sanitizeDomainList,
} from "./shared/domain-guard.js";
import { OverlayClient } from "./overlay-client.js";
import { ForeignFrameGuard } from "./foreign-frame-guard.js";
import { CdpManager } from "./cdp-manager.js";
import { createDomBridge } from "./dom-bridge.js";
import { WaitEngine } from "./wait-engine.js";
import { TabGroupManager } from "./tab-group-manager.js";
import { OperationRunner } from "./operation-runner.js";
import { KernelBridge } from "./kernel-bridge.js";
import { createToolExecutor } from "./tools.js";
import { NativeClient } from "./native-client.js";

export const CODE_VERSION = "0.4.0";

const WATCHDOG_ALARM_NAME = "cdpbridge-watchdog";

export function createServiceWorker({
  chromeApi = globalThis.chrome,
  timers = globalThis,
} = {}) {
  const settings = new SettingsStore(chromeApi);
  const overlayClient = new OverlayClient({ settings, chromeApi, timers });
  const foreignFrameGuard = new ForeignFrameGuard({ settings, chromeApi, timers });
  const cdp = new CdpManager({
    settings,
    foreignFrameGuard,
    overlayClient,
    chromeApi,
    timers,
  });
  const domBridge = createDomBridge({ chromeApi, timers, cdp });
  const waitEngine = new WaitEngine({
    cdp,
    ensureDomEngine: domBridge.ensureDomEngine,
    chromeApi,
    timers,
  });
  const tabGroupManager = new TabGroupManager({ settings, chromeApi, timers });
  const operationRunner = new OperationRunner({
    cdp,
    foreignFrameGuard,
    tabGroupManager,
    overlayClient,
    settings,
  });
  const kernelBridge = new KernelBridge({ chromeApi, timers });
  const tools = createToolExecutor({
    cdp,
    waitEngine,
    kernelBridge,
    tabGroupManager,
    domBridge,
    operationRunner,
    foreignFrameGuard,
    overlayClient,
    settings,
    chromeApi,
    codeVersion: CODE_VERSION,
    validateUploadPaths: (files, opts) => nativeClient.validateUploadPaths(files, opts),
  });
  kernelBridge.setToolExecutor(tools);

  const nativeClient = new NativeClient({
    onRequest: (method, params, opts) => tools.call(method, params, opts),
    codeVersion: CODE_VERSION,
    settings,
    chromeApi,
    timers,
  });

  const unsubCdpDetach = cdp.onDetachEvent((tabId, reason) => {
    if (reason === "canceled_by_user" || reason === "blocked_domain") {
      const stopMsg =
        reason === "blocked_domain"
          ? "Control stopped by sensitive domain blocklist"
          : "Control cancelled by user from Chrome debugger banner";
      operationRunner.beginStop(tabId, stopMsg);
      void Promise.allSettled([
        tabGroupManager.resetBusy(tabId).catch(() => {}),
        kernelBridge.resetForTab(tabId).catch(() => {}),
      ]).finally(() => {
        operationRunner.endStop(tabId);
      });
    }
  });

  const unsubSettings = settings.subscribe(({ changed }) => {
    if (!("blockedDomainsEnabled" in changed) && !("blockedDomains" in changed)) {
      return;
    }
    void (async () => {
      const [attachedIds, controlledIds] = await Promise.all([
        cdp.getAllAttachedTabIds(),
        foreignFrameGuard.getControlledTabIdsAsync(),
      ]);
      const targets = [...new Set([...attachedIds, ...controlledIds])];
      await Promise.allSettled(
        targets.map(async (tabId) => {
          const tab = await Promise.resolve(chromeApi?.tabs?.get?.(tabId)).catch(() => null);
          const url = tab?.url || tab?.pendingUrl || "";
          if (url && checkUrlBlocked(url, settings).blocked) {
            await stopControlForTab(tabId);
          }
        })
      );
    })();
  });

  async function stopControlForTab(tabId) {
    operationRunner.beginStop(tabId, "Control stopped by user in browser");

    try {
      if (tabId != null) {
        const [detachRes, groupResetOk, kernelReset] = await Promise.all([
          cdp
            .detach(tabId, {
              nonRetryable: true,
              reason: "manual_stop",
              isManualStop: true,
              detailed: true,
            })
            .catch((err) => ({
              ok: false,
              status: "failed",
              detached: false,
              error: err?.message || String(err),
            })),
          tabGroupManager.resetBusy(tabId).then(() => true, () => false),
          kernelBridge
            .resetForTab(tabId)
            .catch((err) => ({ ok: false, error: err?.message || String(err) })),
        ]);

        const ok = Boolean(detachRes?.ok) && kernelReset?.ok !== false;
        const error =
          detachRes?.error ||
          (kernelReset?.ok === false
            ? kernelReset.error || kernelReset.failedScopes?.[0]?.error || "Kernel reset failed"
            : null);

        return {
          ok,
          tabId,
          detach: detachRes,
          groupResetOk,
          kernelReset,
          ...(error ? { error } : {}),
        };
      }

      const [attachedIds, controlledIds] = await Promise.all([
        cdp.getAllAttachedTabIds(),
        foreignFrameGuard.getControlledTabIdsAsync(),
      ]);
      const allTargetIds = [...new Set([...attachedIds, ...controlledIds])];

      const [settledDetaches, _overlayHide, groupResetOk, kernelReset] = await Promise.all([
        Promise.allSettled(
          allTargetIds.map(async (targetId) => {
            const res = await cdp.detach(targetId, {
              nonRetryable: true,
              reason: "manual_stop",
              isManualStop: true,
              detailed: true,
            });
            return { tabId: targetId, ...res };
          })
        ),
        // Include cold activations not yet in knownTabs. detach hides its own targets.
        overlayClient.hideAll([], { exceptTabIds: allTargetIds }).catch(() => {}),
        tabGroupManager.resetBusy(null).then(() => true, () => false),
        kernelBridge
          .resetAll()
          .catch((err) => ({ ok: false, error: err?.message || String(err) })),
      ]);

      const results = settledDetaches.map((entry, idx) =>
        entry.status === "fulfilled"
          ? entry.value
          : {
              tabId: allTargetIds[idx],
              ok: false,
              status: "failed",
              detached: false,
              error: entry.reason?.message || String(entry.reason),
            }
      );

      const failedDetach = results.find((r) => !r.ok);
      const ok = !failedDetach && kernelReset?.ok !== false;
      const error =
        failedDetach?.error ||
        (kernelReset?.ok === false ? kernelReset.error || "Kernel reset failed" : null);

      return {
        ok,
        results,
        groupResetOk,
        kernelReset,
        ...(error ? { error } : {}),
      };
    } finally {
      operationRunner.endStop(tabId);
    }
  }

  const messageHandlers = {
    CDPBRIDGE_SW_HEARTBEAT() {
      nativeClient.ensureConnected();
      return { ok: true };
    },
    async CDPBRIDGE_USER_STOP(msg, sender) {
      const targetTabId = msg.tabId ?? sender?.tab?.id ?? null;
      return await stopControlForTab(targetTabId);
    },
    async POPUP_GET_STATUS() {
      await settings.ensureReady();
      const currentSettings = settings.getAll();
      const [tabs, activeTabs, tabGroups, attachedIds] = await Promise.all([
        chromeApi.tabs.query({}),
        Promise.resolve(chromeApi.tabs.query({ active: true, lastFocusedWindow: true })).catch(
          () => []
        ),
        tabGroupManager.getStatus(),
        cdp.getAllAttachedTabIds(),
        foreignFrameGuard.controlledReady,
      ]);
      const tabMap = Object.fromEntries(
        (tabs || []).map((t) => [t.id, { title: t.title, url: t.url }])
      );
      const activeRaw = (activeTabs && activeTabs[0]) || (tabs || []).find((t) => t.active) || null;
      let activeTab = null;
      if (activeRaw?.url) {
        let hostname = "";
        try {
          const u = new URL(activeRaw.url);
          if (u.protocol === "http:" || u.protocol === "https:") {
            hostname = u.hostname.toLowerCase();
          }
        } catch {
          // Ignore unparseable URL
        }
        const blockMatch = hostname ? checkUrlBlocked(activeRaw.url, currentSettings) : { blocked: false };
        activeTab = {
          id: activeRaw.id,
          url: activeRaw.url,
          hostname,
          blocked: Boolean(blockMatch.blocked),
          blockedRule: blockMatch.rule || null,
        };
      }
      const cdpSummary = cdp.getStatusSummary();
      cdpSummary.attachedTabIds = attachedIds;
      const nativeStatus = nativeClient.getStatus();

      return {
        ok: true,
        extensionId: chromeApi.runtime.id,
        version: chromeApi.runtime.getManifest().version,
        codeVersion: CODE_VERSION,
        nativeConnected: nativeStatus.connected,
        hostInfo: nativeStatus.hostInfo || null,
        profileId: currentSettings.profileId || "",
        profileName: currentSettings.profileName || "",
        lastNativeError: nativeStatus.lastNativeError,
        lastConnectedAt: nativeStatus.lastConnectedAt,
        foreignFrameGuardEnabled: currentSettings.foreignFrameGuardEnabled !== false,
        autoTabGroupEnabled: currentSettings.autoTabGroupEnabled !== false,
        collapseTabGroupByDefault: Boolean(currentSettings.collapseTabGroupByDefault),
        visualOverlayEnabled: currentSettings.visualOverlayEnabled !== false,
        blockedDomainsEnabled: currentSettings.blockedDomainsEnabled !== false,
        blockedDomains: currentSettings.blockedDomains,
        effectiveBlockedCount: countEffectiveRules(currentSettings),
        activeTab,
        tabGroups,
        cdp: cdpSummary,
        tabMap,
      };
    },
    async POPUP_UPDATE_DOMAIN_POLICY(msg) {
      await settings.ensureReady();
      const patch = {};
      if ("enabled" in msg) {
        patch.blockedDomainsEnabled = Boolean(msg.enabled);
      }
      if ("addRule" in msg) {
        const normalized = normalizeDomainRule(String(msg.addRule ?? ""));
        if (!normalized) {
          throw new Error("Enter a valid domain or URL pattern (e.g. mybank.com, *.internal.corp)");
        }
        const existing = settings.get("blockedDomains") || [];
        patch.blockedDomains = sanitizeDomainList([...existing, normalized]);
      } else if ("removeRule" in msg) {
        const target = normalizeDomainRule(String(msg.removeRule ?? "")) || String(msg.removeRule ?? "").trim();
        const existing = settings.get("blockedDomains") || [];
        patch.blockedDomains = existing.filter((r) => r !== target);
      } else if ("domains" in msg) {
        patch.blockedDomains = sanitizeDomainList(msg.domains);
      } else if (msg.clearAll === true) {
        patch.blockedDomains = [];
      }
      if (Object.keys(patch).length > 0) {
        await chromeApi.storage.local.set(patch);
      }
      const next = settings.getAll();
      return {
        ok: true,
        blockedDomainsEnabled: next.blockedDomainsEnabled,
        blockedDomains: next.blockedDomains,
        effectiveBlockedCount: countEffectiveRules(next),
      };
    },
    POPUP_RECONNECT() {
      const ok = nativeClient.reconnect();
      return { ok };
    },
    async POPUP_DETACH_TAB(msg) {
      const tabId = Number(msg.tabId);
      if (!Number.isFinite(tabId)) {
        throw new Error(`Invalid tabId: ${msg.tabId}`);
      }
      return await stopControlForTab(tabId);
    },
    async POPUP_UNGROUP_ALL() {
      const res = await tabGroupManager.ungroupAll();
      return { ok: true, ...res };
    },
    async POPUP_STOP_ALL() {
      return await stopControlForTab(null);
    },
    async POPUP_RESET_KERNEL() {
      await kernelBridge.resetAll();
      return { ok: true };
    },
  };

  async function ensureWatchdogAlarm() {
    try {
      const getFn = chromeApi?.alarms?.get;
      const createFn = chromeApi?.alarms?.create;
      if (typeof createFn !== "function") return;
      const existing =
        typeof getFn === "function"
          ? await Promise.resolve(getFn.call(chromeApi.alarms, WATCHDOG_ALARM_NAME))
          : null;
      if (!existing) {
        await Promise.resolve(
          createFn.call(chromeApi.alarms, WATCHDOG_ALARM_NAME, { periodInMinutes: 1 })
        );
      }
    } catch {
      // Ignore alarm registration errors
    }
  }

  const onMessage = (msg, sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;
    const handler = messageHandlers[msg.type];
    if (!handler) return false;
    try {
      const result = handler(msg, sender);
      if (result && typeof result.then === "function") {
        result.then(
          (res) => sendResponse(res),
          (err) => sendResponse({ ok: false, error: err?.message || String(err) })
        );
        return true;
      }
      sendResponse(result);
      return false;
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
      return false;
    }
  };

  const onAlarm = (alarm) => {
    if (alarm?.name === WATCHDOG_ALARM_NAME) {
      nativeClient.ensureConnected();
      void kernelBridge.ensureOffscreen().catch(() => {});
      void cdp.checkIdleDetaches().catch(() => {});
      void cdp.restoreOrphanedMutes().catch(() => {});
      void cdp.restoreOrphanedNonDiscardables().catch(() => {});
    }
  };

  const onInstalled = () => {
    nativeClient.connect();
    void kernelBridge.ensureOffscreen().catch(() => {});
    void cdp.restoreOrphanedMutes().catch(() => {});
    void cdp.restoreOrphanedNonDiscardables().catch(() => {});
    void ensureWatchdogAlarm();
  };

  const onStartup = () => {
    nativeClient.connect();
    void kernelBridge.ensureOffscreen().catch(() => {});
    void cdp.restoreOrphanedMutes().catch(() => {});
    void cdp.restoreOrphanedNonDiscardables().catch(() => {});
    void ensureWatchdogAlarm();
  };

  chromeApi?.runtime?.onMessage?.addListener?.(onMessage);
  chromeApi?.alarms?.onAlarm?.addListener?.(onAlarm);
  chromeApi?.runtime?.onInstalled?.addListener?.(onInstalled);
  chromeApi?.runtime?.onStartup?.addListener?.(onStartup);

  function boot() {
    nativeClient.connect();
    void kernelBridge.ensureOffscreen().catch(() => {});
    void cdp.restoreOrphanedMutes().catch(() => {});
    void cdp.restoreOrphanedNonDiscardables().catch(() => {});
    void ensureWatchdogAlarm();
  }

  function dispose() {
    chromeApi?.runtime?.onMessage?.removeListener?.(onMessage);
    chromeApi?.alarms?.onAlarm?.removeListener?.(onAlarm);
    chromeApi?.runtime?.onInstalled?.removeListener?.(onInstalled);
    chromeApi?.runtime?.onStartup?.removeListener?.(onStartup);
    unsubCdpDetach?.();
    unsubSettings?.();
    nativeClient.dispose();
    kernelBridge.dispose();
    tabGroupManager.dispose();
    waitEngine.dispose();
    cdp.dispose();
    foreignFrameGuard.dispose();
    overlayClient.dispose();
    settings.dispose();
  }

  return {
    settings,
    overlayClient,
    foreignFrameGuard,
    cdp,
    domBridge,
    waitEngine,
    tabGroupManager,
    operationRunner,
    kernelBridge,
    tools,
    nativeClient,
    messageHandlers,
    stopControlForTab,
    boot,
    dispose,
  };
}

let defaultRuntime = null;
if (globalThis.chrome?.runtime?.onMessage) {
  defaultRuntime = createServiceWorker();
  defaultRuntime.boot();
}

export async function stopControlForTab(tabId) {
  if (!defaultRuntime) return;
  return await defaultRuntime.stopControlForTab(tabId);
}
