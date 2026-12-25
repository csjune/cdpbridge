/**
 * MCP tool execution dispatcher (19 Chrome control handlers).
 */

import { rankFindNodes } from "./fuzzy-find.js";
import {
  clampFiniteInt,
  makeAbortError,
  raceWithTimeout,
  throwIfAborted,
} from "./shared/async-utils.js";
import { isProtectedUrl, normalizeNavigableUrl } from "./shared/url-utils.js";
import { checkUrlBlocked, createBlockedDomainError } from "./shared/domain-guard.js";
import { createDomBridge, parseFrameTarget, throwDomError } from "./dom-bridge.js";
import { OperationRunner } from "./operation-runner.js";

export function createToolExecutor({
  cdp,
  waitEngine,
  kernelBridge,
  tabGroupManager,
  domBridge = null,
  operationRunner = null,
  foreignFrameGuard = null,
  overlayClient = null,
  settings = null,
  chromeApi = globalThis.chrome,
  codeVersion = null,
  validateUploadPaths = null,
}) {
  const guard = foreignFrameGuard || cdp?.foreignFrameGuard || null;
  const overlay = overlayClient || cdp?.overlayClient || null;
  const store = settings || cdp?.settings || null;
  const dom = domBridge || createDomBridge({ chromeApi, cdp });
  const runner =
    operationRunner ||
    new OperationRunner({
      cdp,
      foreignFrameGuard: guard,
      tabGroupManager,
      overlayClient: overlay,
      settings: store,
    });

  const withTabVisuals = (tabId, label, fn, opts = {}) =>
    runner.withTabVisuals(tabId, label, fn, opts);

  const sendAttachedNoFocus = (tabId, method, cmdParams = {}, opts = {}) => {
    const mergedOpts = { focusEmulation: false, ...opts };
    return typeof cdp.sendAttachedCommand === "function"
      ? cdp.sendAttachedCommand(tabId, method, cmdParams, mergedOpts)
      : cdp.sendCommand(tabId, method, cmdParams, mergedOpts);
  };

  const isWebStoreUrl = (rawUrl) =>
    typeof rawUrl === "string" &&
    /^https?:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)(?:\/|$)/i.test(
      rawUrl
    );

  async function ensureTabLiveBestEffort(tabId, { signal = null } = {}) {
    if (tabId == null || typeof cdp?.ensureTabLive !== "function") return false;
    try {
      await cdp.ensureTabLive(tabId, { signal });
      return true;
    } catch (err) {
      if (err?.name === "AbortError" || err?.blockedDomain || signal?.aborted) throw err;
      const msg = String(err?.message || err).toLowerCase();
      if (msg.includes("no tab with") || msg.includes("no target with")) {
        throw err;
      }
      // Gracefully fall back to Zero-CDP when another debugger (e.g. DevTools) or Web Store blocks attach.
      return false;
    }
  }

  async function ensureSettingsReady() {
    if (typeof store?.ensureReady === "function") {
      await store.ensureReady();
    }
  }

  function assertUrlAllowed(url, action = "access") {
    if (!store || !url) return;
    const match = checkUrlBlocked(url, store);
    if (match.blocked) {
      throw createBlockedDomainError(match, action);
    }
  }

  async function verifyTabStillAllowed(tabId, action = "access") {
    if (!store || tabId == null) return null;
    const latest = await Promise.resolve(chromeApi?.tabs?.get?.(tabId)).catch(() => null);
    const url = effectiveTabUrl(latest);
    if (!url) return latest;
    const match = checkUrlBlocked(url, store);
    if (match.blocked) {
      await Promise.resolve(
        cdp?.detach?.(tabId, { nonRetryable: true, reason: "blocked_domain" })
      ).catch(() => {});
      throw createBlockedDomainError(match, action);
    }
    return latest;
  }

  function parseExplicitTabId(raw, fieldName = "tabId") {
    if (
      (typeof raw !== "number" && typeof raw !== "string") ||
      (typeof raw === "string" && raw.trim() === "")
    ) {
      throw new Error(`Invalid ${fieldName}: expected integer tab ID`);
    }
    const numericId = Number(raw);
    if (!Number.isInteger(numericId) || numericId < 0) {
      throw new Error(`Invalid ${fieldName}: ${raw}`);
    }
    return numericId;
  }

  function parseExplicitCloseTabIds(params = {}) {
    const ids = [];
    const seen = new Set();
    const pushId = (raw, label) => {
      const id = parseExplicitTabId(raw, label);
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    };

    if (params.tabId !== undefined && params.tabId !== null) {
      pushId(params.tabId, "tabId");
    }
    if (params.tabIds !== undefined && params.tabIds !== null) {
      if (!Array.isArray(params.tabIds)) {
        throw new Error("action='close' expects 'tabIds' to be an array of integer tab IDs");
      }
      for (const item of params.tabIds) {
        pushId(item, "tabIds[]");
      }
    }
    if (ids.length === 0) {
      throw new Error(
        "action='close' requires explicit 'tabId' or non-empty 'tabIds' (never falls back to the active tab)"
      );
    }
    return ids;
  }

  const effectiveTabUrl = (tab) => {
    const raw = typeof tab?.url === "string" ? tab.url.trim() : "";
    if (raw && raw.toLowerCase() !== "about:blank") return raw;
    return typeof tab?.pendingUrl === "string" && tab.pendingUrl.trim()
      ? tab.pendingUrl.trim()
      : raw;
  };

  async function resolveTab(tabId, { allowProtected = false, allowBlocked = false } = {}) {
    await ensureSettingsReady();
    if (tabId != null) {
      const numericId = Number(tabId);
      if (!Number.isFinite(numericId)) {
        throw new Error(`Invalid tabId: ${tabId}`);
      }
      const tab = await chromeApi.tabs.get(numericId);
      const targetUrl = effectiveTabUrl(tab);
      if (!allowProtected && isProtectedUrl(targetUrl)) {
        throw new Error(
          `Tab ${tab.id} is on a protected URL (${tab.url}). Navigate to http/https first.`
        );
      }
      if (!allowBlocked) {
        assertUrlAllowed(targetUrl, "access");
      }
      return tab;
    }

    const activeTabs = await chromeApi.tabs.query({ active: true, lastFocusedWindow: true });
    const active = activeTabs.find((t) => !isProtectedUrl(effectiveTabUrl(t))) || activeTabs[0];
    if (active && (allowProtected || !isProtectedUrl(effectiveTabUrl(active)))) {
      if (!allowBlocked) {
        assertUrlAllowed(effectiveTabUrl(active), "access");
      }
      return active;
    }

    const allTabs = await chromeApi.tabs.query({});
    const fallback = allTabs.find((t) => {
      const u = effectiveTabUrl(t);
      if (!u || !/^https?:\/\//i.test(u)) return false;
      if (!allowBlocked && store && checkUrlBlocked(u, store).blocked) return false;
      return true;
    });
    if (fallback) return fallback;

    throw new Error("No controllable http/https tab found. Open a web page or pass tabId.");
  }

  async function resolveTabOptional(tabId) {
    try {
      return (await resolveTab(tabId)).id;
    } catch {
      return null;
    }
  }

  const handlers = {
    async cdpbridge_tabs(params = {}, { signal, req } = {}) {
      const action = params.action || "list";
      if (action === "list") {
        await Promise.all([tabGroupManager.ensureLoaded(), ensureSettingsReady()]);
        throwIfAborted(signal);
        const [tabs, rawGroups, attachedIds] = await Promise.all([
          chromeApi.tabs.query({}),
          Promise.resolve(chromeApi.tabGroups?.query?.({})).catch(() => []),
          cdp.getAllAttachedTabIds(),
        ]);
        const attachedSet = new Set(attachedIds);
        return {
          ...(codeVersion ? { codeVersion } : {}),
          tabs: (tabs || []).map((t) => {
            const blockMatch = store ? checkUrlBlocked(effectiveTabUrl(t), store) : { blocked: false };
            return {
              id: t.id,
              windowId: t.windowId,
              active: t.active,
              title: t.title,
              url: t.url,
              groupId: t.groupId,
              debuggerAttached: attachedSet.has(t.id),
              ...(blockMatch.blocked ? { blocked: true, blockedRule: blockMatch.rule } : {}),
              ...(t.frozen ? { frozen: true } : {}),
              ...(t.discarded ? { discarded: true } : {}),
              ...(t.autoDiscardable === false ? { autoDiscardable: false } : {}),
            };
          }),
          tabGroups: (rawGroups || []).map((g) => ({
            groupId: g.id,
            windowId: g.windowId,
            title: g.title,
            color: g.color,
            collapsed: g.collapsed,
            managed: Boolean(tabGroupManager.isManaged(g.id)),
          })),
        };
      }

      if (action === "create") {
        throwIfAborted(signal);
        await ensureSettingsReady();
        const url = normalizeNavigableUrl(params.url, {
          allowEmptyAsBlank: true,
          blockJavascript: true,
        });
        assertUrlAllowed(url, "open");

        let targetWindowId;
        if (params.groupId != null) {
          const gid = Number(params.groupId);
          if (Number.isFinite(gid)) {
            const targetGroup = await Promise.resolve(chromeApi.tabGroups?.get?.(gid)).catch(
              () => null
            );
            if (targetGroup?.windowId != null) {
              targetWindowId = targetGroup.windowId;
            }
          }
        }
        throwIfAborted(signal);

        const active = typeof params.active === "boolean" ? params.active : false;
        const canPreAttach =
          typeof cdp?.ensureTabLive === "function" &&
          typeof chromeApi?.tabs?.update === "function" &&
          !isProtectedUrl(url, { allowAboutBlank: true }) &&
          !isWebStoreUrl(url);

        let tab = await chromeApi.tabs.create({
          url: canPreAttach ? "about:blank" : url,
          active,
          ...(targetWindowId != null ? { windowId: targetWindowId } : {}),
        });
        req?.bindTab?.(tab?.id ?? null);

        if (canPreAttach && tab?.id != null) {
          // Attach CDP + enable focus emulation (Visibility::VISIBLE) + disable auto-discard
          // BEFORE navigating and BEFORE collapsing the tab group so:
          // 1) Collapsed groups never freeze or throttle initial page load / SPA hydration.
          // 2) Initial network requests, console logs, and early JS dialogs are captured from byte 0.
          await ensureTabLiveBestEffort(tab.id, { signal });
          throwIfAborted(signal);
          if (url !== "about:blank") {
            const updatedTab = await chromeApi.tabs.update(tab.id, { url });
            if (updatedTab) tab = updatedTab;
            throwIfAborted(signal);
          }
        }

        let groupInfo = null;
        if (tab.id != null) {
          groupInfo = await tabGroupManager
            .ensureTabInGroup(tab.id, {
              groupId: params.groupId != null ? Number(params.groupId) : null,
              groupTitle: params.groupTitle || null,
              groupColor: params.groupColor || null,
              newGroup: Boolean(params.newGroup),
              collapsed: typeof params.collapsed === "boolean" ? params.collapsed : null,
              tab,
            })
            .catch(() => null);
        }

        const reportedUrl =
          tab.url && tab.url !== "about:blank"
            ? tab.url
            : url && url !== "about:blank"
              ? url
              : tab.url || url;
        const missingExplicitGroup = !params.groupTitle && params.groupId == null;
        return {
          tab: {
            id: tab.id,
            windowId: tab.windowId,
            url: reportedUrl,
            active: tab.active,
            groupId: groupInfo?.groupId ?? tab.groupId,
          },
          ...(groupInfo
            ? {
                groupId: groupInfo.groupId,
                groupTitle: groupInfo.title,
                groupColor: groupInfo.color,
                ...(typeof groupInfo.collapsed === "boolean"
                  ? { groupCollapsed: groupInfo.collapsed }
                  : {}),
                ...(missingExplicitGroup
                  ? {
                      hint: `Opened in new isolated tab group '${groupInfo.title}' (groupId=${groupInfo.groupId}). Pass groupId=${groupInfo.groupId} for sibling tabs in this same task, or rename it via cdpbridge_tabs(action='group', groupId=${groupInfo.groupId}, groupTitle='<task name>').`,
                    }
                  : {}),
              }
            : {}),
        };
      }

      if (action === "close") {
        const targetIds = parseExplicitCloseTabIds(params);
        throwIfAborted(signal);
        const tabs = await Promise.all(
          targetIds.map((id) => resolveTab(id, { allowProtected: true }))
        );
        for (const tab of tabs) {
          req?.bindTab?.(tab.id);
        }
        throwIfAborted(signal);
        const closeCleanups = tabs.map(({ id }) => guard?.captureCloseCleanup(id));
        await Promise.all(
          tabs.map((tab) =>
            raceWithTimeout(
              cdp
                .detach(tab.id, {
                  reason: "tab_closing",
                  skipTabMessaging: true,
                })
                .catch(() => {}),
              3000
            )
          )
        );
        const closedIds = [];
        try {
          for (const tab of tabs) {
            req?.bindTab?.(tab.id);
            throwIfAborted(signal);
            await chromeApi.tabs.remove(tab.id);
            closedIds.push(tab.id);
          }
        } catch (err) {
          // detach skipped content messages assuming the documents would disappear.
          // Undo that shortcut for the failed tab and all unattempted tabs, even on abort.
          await Promise.allSettled(
            closeCleanups.slice(closedIds.length).map((cleanup) => cleanup?.())
          );
          throw err;
        }
        if (closedIds.length === 1) {
          return { closedTabId: closedIds[0], closedTabIds: closedIds };
        }
        return { closedTabIds: closedIds };
      }

      if (action === "activate") {
        if (params.tabIds !== undefined && params.tabIds !== null) {
          throw new Error("action='activate' expects a single 'tabId', not 'tabIds'");
        }
        if (params.tabId === undefined || params.tabId === null) {
          throw new Error(
            "action='activate' requires explicit 'tabId' (never falls back to the active tab)"
          );
        }
        const targetId = parseExplicitTabId(params.tabId, "tabId");
        const tab = await resolveTab(targetId, { allowProtected: true });
        req?.bindTab?.(tab.id);
        throwIfAborted(signal);
        await chromeApi.tabs.update(tab.id, { active: true });
        throwIfAborted(signal);
        await Promise.resolve(chromeApi.windows?.update?.(tab.windowId, { focused: true })).catch(
          () => {}
        );
        return { activatedTabId: tab.id, windowId: tab.windowId };
      }

      if (action === "group") {
        throwIfAborted(signal);
        const ids = Array.isArray(params.tabIds) ? params.tabIds.map(Number) : [];
        if (ids.some((id) => runner.isStopping(id))) {
          throw makeAbortError("Control stopped by user in browser");
        }
        if (params.collapsed === true) {
          let wakeIds = ids.filter(Number.isFinite);
          if (wakeIds.length === 0 && params.groupId != null && Number.isFinite(Number(params.groupId))) {
            const grouped = await Promise.resolve(
              chromeApi.tabs?.query?.({ groupId: Number(params.groupId) })
            ).catch(() => []);
            wakeIds = (grouped || []).map((t) => t.id).filter(Number.isFinite);
          }
          if (wakeIds.length > 0) {
            await Promise.allSettled(
              wakeIds.map((id) => ensureTabLiveBestEffort(id, { signal }))
            );
            throwIfAborted(signal);
          }
        }
        return await tabGroupManager.createOrUpdateGroup({
          tabIds: ids,
          groupId: params.groupId ?? null,
          groupTitle: params.groupTitle || null,
          groupColor: params.groupColor || null,
          newGroup: Boolean(params.newGroup),
          collapsed: typeof params.collapsed === "boolean" ? params.collapsed : null,
        });
      }

      if (action === "ungroup") {
        throwIfAborted(signal);
        const ids = Array.isArray(params.tabIds) ? params.tabIds.map(Number) : [];
        if (ids.some((id) => runner.isStopping(id))) {
          throw makeAbortError("Control stopped by user in browser");
        }
        return await tabGroupManager.ungroupTabs({
          tabIds: ids,
          groupId: params.groupId ?? null,
        });
      }

      if (action === "browsers") {
        throw new Error(
          "cdpbridge_tabs(action='browsers') aggregates multiple browser instances in the Rust MCP bridge and cannot be called inside single-browser sandbox REPL RPC. Call MCP tool cdpbridge_tabs(action='browsers') directly instead."
        );
      }

      throw new Error(`Unknown cdpbridge_tabs action: ${action}`);
    },

    async cdpbridge_read_page(params = {}, { signal, req } = {}) {
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge reading page",
        async (opSignal) => {
          await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
          throwIfAborted(opSignal);

          const openDialog = cdp.getDialogStatus?.(tab.id);
          if (openDialog?.open) {
            return {
              tabId: tab.id,
              title: tab.title,
              url: tab.url,
              dialog: openDialog,
              elementCount: 0,
              pageContent: `[Blocked by open JavaScript ${openDialog.type} dialog: "${openDialog.message}". Use cdpbridge_diagnostics(action="dialog_handle", accept=true/false) to dismiss it.]`,
            };
          }

          const maxChars = clampFiniteInt(params.maxChars, 40000, 1, 500000);
          const parsedRef = params.refId
            ? parseFrameTarget(params.refId)
            : { frameId: 0, target: null };
          const rootFrameId = parsedRef.frameId;

          const tree = await dom.callDomEngine(
            tab.id,
            "generateTree",
            [
              {
                filter: params.filter || "interactive",
                depth: params.depth ?? 15,
                maxChars,
                refId: parsedRef.target || null,
                refPrefix: rootFrameId > 0 ? `f${rootFrameId}_` : "",
                diff: params.diff === true,
              },
            ],
            rootFrameId,
            { signal: opSignal }
          );
          if (tree?.error) {
            throw new Error(tree.error);
          }

          let content = tree.pageContent || "";
          if (
            params.frames !== false &&
            !params.refId &&
            Array.isArray(tree.iframeRefs) &&
            tree.iframeRefs.length > 0 &&
            content.length < maxChars
          ) {
            throwIfAborted(opSignal);
            const allFrames = await Promise.resolve(
              chromeApi.webNavigation?.getAllFrames?.({ tabId: tab.id })
            ).catch(() => []);
            const subFrames = (allFrames || []).filter(
              (f) => f.frameId !== 0 && f.url && /^https?:\/\//i.test(f.url)
            );
            if (subFrames.length > 0) {
              const perFrameBudget = Math.min(8000, Math.max(1, maxChars - content.length));
              const frameChunks = await Promise.all(
                subFrames.slice(0, 6).map(async (f) => {
                  const frameBlock = store ? checkUrlBlocked(f.url, store) : { blocked: false };
                  if (frameBlock.blocked) {
                    return `\n--- Child Frame ${f.frameId} [blocked sensitive domain: ${frameBlock.rule}] ---`;
                  }
                  try {
                    const sub = await dom.callDomEngine(
                      tab.id,
                      "generateTree",
                      [
                        {
                          filter: params.filter || "interactive",
                          depth: Math.min(params.depth ?? 10, 10),
                          maxChars: perFrameBudget,
                          refPrefix: `f${f.frameId}_`,
                          diff: params.diff === true,
                        },
                      ],
                      f.frameId,
                      { signal: opSignal }
                    );
                    if (!sub?.pageContent) return null;
                    if (params.diff === true && sub.pageContent.startsWith("[No changes")) {
                      return null;
                    }
                    return `\n--- Child Frame ${f.frameId} (${f.url}) ---\n${sub.pageContent}`;
                  } catch (err) {
                    if (err?.name === "AbortError") throw err;
                    return null;
                  }
                })
              );

              for (const chunk of frameChunks) {
                if (!chunk) continue;
                const remaining = maxChars - content.length;
                if (remaining <= 0) break;
                if (chunk.length <= remaining) {
                  content += chunk;
                } else {
                  const suffix = `\n[truncated at total maxChars ${maxChars}]`;
                  if (remaining > suffix.length) {
                    content += chunk.slice(0, remaining - suffix.length) + suffix;
                  }
                  break;
                }
              }
            }
          }

          const latest = await verifyTabStillAllowed(tab.id, "read_page");
          return {
            tabId: tab.id,
            title: latest?.title ?? tab.title,
            url: latest?.url ?? tab.url,
            elementCount: tree.elementCount,
            viewport: tree.viewport,
            scroll: tree.scroll,
            pageContent: content,
          };
        },
        { signal, tab }
      );
    },

    async cdpbridge_find(params = {}, { signal, req } = {}) {
      if (!params.query) throw new Error("cdpbridge_find requires 'query'");
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge finding elements",
        async (opSignal) => {
          await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
          throwIfAborted(opSignal);
          const data = await dom.callDomEngine(tab.id, "collectFindNodes", [], 0, {
            signal: opSignal,
          });
          const ranked = rankFindNodes(data?.nodes || [], params.query, params.limit ?? 20);
          return {
            tabId: tab.id,
            query: params.query,
            ...ranked,
          };
        },
        { signal, tab }
      );
    },

    async cdpbridge_click(params = {}, { signal, req } = {}) {
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge clicking",
        async (opSignal) => {
          await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
          throwIfAborted(opSignal);
          const targetInfo = await dom.resolveCoordinates(tab.id, params, "click", {
            signal: opSignal,
          });
          const { navigation } = await waitEngine.runAndWait(
            tab.id,
            () =>
              cdp.clickAt(tab.id, targetInfo.x, targetInfo.y, {
                button: params.button || "left",
                doubleClick: Boolean(params.doubleClick),
                modifiers: params.modifiers || [],
                signal: opSignal,
              }),
            { wait: params.wait || "auto", signal: opSignal }
          );
          if (navigation?.navigated) {
            await verifyTabStillAllowed(tab.id, "click navigation");
          }
          return {
            clicked: true,
            tabId: tab.id,
            ref: targetInfo.ref,
            x: targetInfo.x,
            y: targetInfo.y,
            navigation,
          };
        },
        { signal, tab }
      );
    },

    async cdpbridge_form_input(params = {}, { signal, req } = {}) {
      if (!params.target) throw new Error("cdpbridge_form_input requires 'target'");
      if (params.value === undefined) throw new Error("cdpbridge_form_input requires 'value'");
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge filling form",
        async (opSignal) => {
          await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
          throwIfAborted(opSignal);
          const parsed = parseFrameTarget(params.target);
          const res = await dom.callDomEngine(
            tab.id,
            "formInput",
            [parsed.target, params.value],
            parsed.frameId,
            { signal: opSignal }
          );
          if (!res?.ok) {
            throwDomError(res, "form_input failed");
          }
          const fullRef = parsed.frameId > 0 && res.ref ? `f${parsed.frameId}_${res.ref}` : res.ref;
          if (res.needsCdpInsert) {
            const mapped = await dom.translateFramePoint(tab.id, parsed.frameId, res.x, res.y, {
              signal: opSignal,
            });
            await cdp.clickAt(tab.id, mapped.x, mapped.y, { signal: opSignal });
            await cdp.clearFocusedInput(tab.id, { signal: opSignal });
            await cdp.insertText(tab.id, String(params.value), { signal: opSignal });
            return { ok: true, tabId: tab.id, ref: fullRef, mode: "cdp_contenteditable" };
          }
          return { ...res, ...(fullRef ? { ref: fullRef } : {}), tabId: tab.id };
        },
        { signal, tab }
      );
    },

    async cdpbridge_file_upload(params = {}, { signal, req, fromKernel = false } = {}) {
      if (!params.target || typeof params.target !== "string") {
        throw new Error("cdpbridge_file_upload requires string 'target'");
      }
      if (
        !Array.isArray(params.files) ||
        params.files.length === 0 ||
        !params.files.every((f) => typeof f === "string" && f.length > 0)
      ) {
        throw new Error("cdpbridge_file_upload requires non-empty string array 'files'");
      }
      let files = params.files;
      if (fromKernel) {
        if (typeof validateUploadPaths !== "function") {
          throw new Error("Native host file validation is unavailable");
        }
        files = await validateUploadPaths(files, { signal });
      } else if (params.__filesValidated !== true && typeof validateUploadPaths === "function") {
        files = await validateUploadPaths(files, { signal });
      }
      throwIfAborted(signal);
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge uploading files",
        async (opSignal) => {
          if (typeof cdp?.ensureTabLive === "function") {
            await cdp.ensureTabLive(tab.id, { signal: opSignal });
          } else {
            await cdp.attach(tab.id, { signal: opSignal });
          }
          throwIfAborted(opSignal);
          const parsed = parseFrameTarget(params.target);
          const prep = await dom.callDomEngine(
            tab.id,
            "prepareFileInput",
            [parsed.target, files.length],
            parsed.frameId,
            { signal: opSignal }
          );
          if (!prep?.ok || !prep.token) {
            throwDomError(prep, "file_upload failed");
          }

          const token = prep.token;
          const fullRef = parsed.frameId > 0 && prep.ref ? `f${parsed.frameId}_${prep.ref}` : prep.ref;
          const send = (method, cmdParams, opts = { signal: opSignal }) =>
            sendAttachedNoFocus(tab.id, method, cmdParams, opts);

          let objectId = null;
          let searchId = null;
          try {
            await cdp.attach(tab.id, { signal: opSignal });

            const findExpr = `(() => {
              const sel = '[data-cdpbridge-file-upload="' + ${JSON.stringify(token)} + '"]';
              const direct = document.querySelector(sel);
              if (direct) return direct;
              const walk = (root) => {
                for (const el of root.querySelectorAll('*')) {
                  if (el.shadowRoot) {
                    const m = el.shadowRoot.querySelector(sel) || walk(el.shadowRoot);
                    if (m) return m;
                  }
                }
                return null;
              };
              return walk(document);
            })()`;

            if (parsed.frameId > 0) {
              const frameInfo = await Promise.resolve(
                chromeApi.webNavigation?.getFrame?.({ tabId: tab.id, frameId: parsed.frameId })
              ).catch(() => null);
              const tree = await send("Page.getFrameTree", {});
              const childFrames = [];
              const collectFrames = (node) => {
                if (!node) return;
                if (node.frame?.id && node.frame.parentId) childFrames.push(node.frame);
                for (const c of node.childFrames || []) collectFrames(c);
              };
              collectFrames(tree?.frameTree);

              const stripHash = (u) => (typeof u === "string" ? u.split("#")[0] : "");
              const targetUrl = frameInfo?.url || "";
              const targetNoHash = stripHash(targetUrl);
              const exactMatches = targetUrl
                ? childFrames.filter(
                    (f) =>
                      f.url === targetUrl ||
                      `${f.url || ""}${f.urlFragment || ""}` === targetUrl
                  )
                : [];
              const baseMatches =
                exactMatches.length === 0 && targetNoHash
                  ? childFrames.filter((f) => stripHash(f.url) === targetNoHash)
                  : [];
              const candidateFrames =
                exactMatches.length > 0
                  ? exactMatches
                  : baseMatches.length > 0
                    ? baseMatches
                    : childFrames;

              if (candidateFrames.length === 0) {
                throw new Error(
                  `Could not resolve CDP frame for child frameId=${parsed.frameId}`
                );
              }

              for (const frame of candidateFrames) {
                const iso = await send("Page.createIsolatedWorld", {
                  frameId: frame.id,
                  worldName: "cdpbridge-file-upload",
                  grantUniveralAccess: false,
                }).catch((err) => {
                  if (err?.name === "AbortError" || err?.nonRetryable) throw err;
                  return null;
                });
                const ctxId = iso?.executionContextId;
                if (ctxId == null) continue;
                const evalRes = await send("Runtime.evaluate", {
                  expression: findExpr,
                  returnByValue: false,
                  contextId: ctxId,
                }).catch((err) => {
                  if (err?.name === "AbortError" || err?.nonRetryable) throw err;
                  return null;
                });
                if (evalRes?.result?.objectId) {
                  objectId = evalRes.result.objectId;
                  break;
                }
              }
            } else {
              const evalRes = await send("Runtime.evaluate", {
                expression: findExpr,
                returnByValue: false,
              });
              objectId = evalRes?.result?.objectId || null;
            }

            let backendNodeId = null;
            if (objectId) {
              const desc = await send("DOM.describeNode", { objectId });
              backendNodeId = desc?.node?.backendNodeId ?? null;
            } else {
              // Fallback for closed Shadow DOM: pierce via CDP DOM.performSearch.
              await send("DOM.getDocument", { depth: 0 });
              const searchRes = await send("DOM.performSearch", {
                query: `[data-cdpbridge-file-upload="${token}"]`,
                includeUserAgentShadowDOM: true,
              });
              searchId = searchRes?.searchId || null;
              if (searchId && (searchRes?.resultCount || 0) > 0) {
                const hits = await send("DOM.getSearchResults", {
                  searchId,
                  fromIndex: 0,
                  toIndex: 1,
                });
                const nodeId = hits?.nodeIds?.[0];
                if (nodeId != null) {
                  const desc = await send("DOM.describeNode", { nodeId });
                  backendNodeId = desc?.node?.backendNodeId ?? null;
                }
              }
            }

            if (backendNodeId == null) {
              throw new Error(
                `Could not resolve CDP DOM node for file input '${params.target}'.`
              );
            }

            await send("DOM.setFileInputFiles", {
              backendNodeId,
              files,
            });

            return {
              ok: true,
              tabId: tab.id,
              ref: fullRef,
              files,
              count: files.length,
              multiple: Boolean(prep.multiple),
            };
          } finally {
            const cleanupSend = (method, cmdParams) => {
              if (cdp.attachedTabs && !cdp.attachedTabs.has(tab.id)) {
                return Promise.resolve();
              }
              return typeof cdp.sendOnce === "function"
                ? cdp.sendOnce(tab.id, method, cmdParams, 1500)
                : send(method, cmdParams, { signal: null, timeoutMs: 1500 });
            };
            if (searchId) {
              await cleanupSend("DOM.discardSearchResults", { searchId }).catch(() => {});
            }
            if (objectId) {
              await cleanupSend("Runtime.releaseObject", { objectId }).catch(() => {});
            }
            await dom
              .callDomEngine(tab.id, "clearFileInputMarker", [token, prep.ref], parsed.frameId, {
                signal: null,
                timeoutMs: 2000,
              })
              .catch(() => {});
          }
        },
        { signal, tab }
      );
    },

    async cdpbridge_type(params = {}, { signal, req } = {}) {
      if (typeof params.text !== "string") throw new Error("cdpbridge_type requires string 'text'");
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge typing",
        async (opSignal) => {
          await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
          throwIfAborted(opSignal);
          if (params.target) {
            const pos = await dom.resolveCoordinates(tab.id, params, "type", {
              signal: opSignal,
            });
            await cdp.clickAt(tab.id, pos.x, pos.y, { signal: opSignal });
          } else {
            await cdp.attach(tab.id, { signal: opSignal });
            await cdp.ensureFocusEmulation(tab.id);
            throwIfAborted(opSignal);
          }
          if (params.clear) {
            await cdp.clearFocusedInput(tab.id, { signal: opSignal });
          }
          await cdp.insertText(tab.id, params.text, { signal: opSignal });
          let navigation = { navigated: false };
          if (params.submit) {
            const w = await waitEngine.runAndWait(
              tab.id,
              () => cdp.dispatchKey(tab.id, "Enter", [], { signal: opSignal }),
              { wait: "auto", signal: opSignal }
            );
            navigation = w.navigation;
          }
          return { typed: true, tabId: tab.id, length: params.text.length, navigation };
        },
        { signal, tab }
      );
    },

    async cdpbridge_key(params = {}, { signal, req } = {}) {
      if (!params.key) throw new Error("cdpbridge_key requires 'key'");
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge pressing key",
        async (opSignal) => {
          const { navigation } = await waitEngine.runAndWait(
            tab.id,
            () => cdp.dispatchKey(tab.id, params.key, params.modifiers || [], { signal: opSignal }),
            { wait: params.wait || "auto", signal: opSignal }
          );
          if (navigation?.navigated) {
            await verifyTabStillAllowed(tab.id, "key navigation");
          }
          return { pressed: true, tabId: tab.id, key: params.key, navigation };
        },
        { signal, tab }
      );
    },

    async cdpbridge_scroll(params = {}, { signal, req } = {}) {
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge scrolling",
        async (opSignal) => {
          await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
          throwIfAborted(opSignal);
          if (params.toTop || params.toBottom) {
            const toBottom = Boolean(params.toBottom);
            await dom.executeScriptBounded(
              tab.id,
              {
                target: { tabId: tab.id },
                args: [toBottom],
                func: (bottom) => {
                  window.scrollTo({
                    top: bottom ? document.documentElement.scrollHeight : 0,
                    behavior: "instant",
                  });
                },
              },
              { detail: "cdpbridge_scroll", signal: opSignal }
            );
            return { scrolled: true, tabId: tab.id, to: toBottom ? "bottom" : "top" };
          }

          let x = params.x;
          let y = params.y;
          if (params.target) {
            const pos = await dom.resolveCoordinates(tab.id, params, "scroll", {
              signal: opSignal,
            });
            x = pos.x;
            y = pos.y;
          } else if (!Number.isFinite(x) || !Number.isFinite(y)) {
            x = 300;
            y = 300;
          }
          const dx = params.deltaX ?? 0;
          const dy = params.deltaY ?? 500;
          await cdp.scrollWheel(tab.id, x, y, dx, dy, { signal: opSignal });
          return { scrolled: true, tabId: tab.id, x, y, deltaX: dx, deltaY: dy };
        },
        { signal, tab }
      );
    },

    async cdpbridge_hover(params = {}, { signal, req } = {}) {
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge hovering",
        async (opSignal) => {
          await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
          throwIfAborted(opSignal);
          const pos = await dom.resolveCoordinates(tab.id, params, "hover", { signal: opSignal });
          await cdp.hoverAt(tab.id, pos.x, pos.y, { signal: opSignal });
          return { hovered: true, tabId: tab.id, ref: pos.ref, x: pos.x, y: pos.y };
        },
        { signal, tab }
      );
    },

    async cdpbridge_navigate(params = {}, { signal, req } = {}) {
      if (!params.url) throw new Error("cdpbridge_navigate requires 'url'");
      await ensureSettingsReady();
      const raw = String(params.url).trim();
      const navAction = raw === "back" || raw === "forward" || raw === "reload" ? raw : null;
      const targetUrl = navAction
        ? null
        : normalizeNavigableUrl(raw, { allowEmptyAsBlank: false, blockJavascript: true });
      if (targetUrl) {
        assertUrlAllowed(targetUrl, "navigate");
      }

      const tab = await resolveTab(params.tabId, { allowProtected: true });
      req?.bindTab?.(tab.id);
      const wasProtected = isProtectedUrl(effectiveTabUrl(tab));

      return await withTabVisuals(
        tab.id,
        "CdpBridge navigating",
        async (opSignal) => {
          if (!wasProtected && !isWebStoreUrl(tab.url)) {
            await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
            throwIfAborted(opSignal);
          }
          const dialog = cdp.getDialogStatus(tab.id);
          if (dialog.open) {
            if (!params.force) {
              throw new Error(
                `Blocked by open ${dialog.type} dialog ("${dialog.message}"). Use cdpbridge_diagnostics(action="dialog_handle") or pass force=true.`
              );
            }
            await cdp.handleDialog(tab.id, true, undefined, { signal: opSignal }).catch(() => {});
          }

          const waitMode =
            params.wait === "load" ? "load" : params.wait === "none" ? "none" : "auto";
          const { navigation } = await waitEngine.runAndWait(
            tab.id,
            async () => {
              throwIfAborted(opSignal);
              if (navAction === "back") {
                await chromeApi.tabs.goBack(tab.id);
              } else if (navAction === "forward") {
                await chromeApi.tabs.goForward(tab.id);
              } else if (navAction === "reload") {
                await chromeApi.tabs.reload(tab.id);
              } else {
                await chromeApi.tabs.update(tab.id, { url: targetUrl });
              }
            },
            { wait: waitMode, classificationMs: 1200, timeoutMs: 15000, signal: opSignal }
          );
          throwIfAborted(opSignal);

          const updated = await chromeApi.tabs.get(tab.id);
          throwIfAborted(opSignal);
          const postBlock = store ? checkUrlBlocked(effectiveTabUrl(updated), store) : { blocked: false };
          if (postBlock.blocked) {
            await cdp
              .detach(tab.id, { nonRetryable: true, reason: "blocked_domain" })
              .catch(() => {});
            throw createBlockedDomainError(postBlock, "navigate redirect");
          }
          if (wasProtected && updated?.url && !isProtectedUrl(updated.url)) {
            if (!opSignal.aborted) {
              await ensureTabLiveBestEffort(tab.id, { signal: opSignal }).catch(() => {});
              await guard?.ensureForTab?.(tab.id).catch(() => {});
            }
          }
          if (!opSignal.aborted) {
            await tabGroupManager.maybeRefineAutoTitle(tab.id, updated).catch(() => {});
          }
          return { tabId: tab.id, url: updated.url, title: updated.title, navigation };
        },
        { signal, tab }
      );
    },

    async cdpbridge_screenshot(params = {}, { signal, req } = {}) {
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge capturing screenshot",
        async (opSignal) => {
          const img = await cdp.captureScreenshot(
            tab.id,
            {
              format: params.format || "jpeg",
              quality: params.quality ?? 80,
              fullPage: Boolean(params.fullPage),
              maxWidth: params.maxWidth || null,
              screencast: Boolean(params.screencast),
              signal: opSignal,
            },
            (resizeParams) => {
              throwIfAborted(opSignal);
              return kernelBridge.resizeImage(resizeParams, { signal: opSignal });
            }
          );
          return {
            tabId: tab.id,
            title: tab.title,
            url: tab.url,
            ...(img.width ? { width: img.width, height: img.height } : {}),
            _images: [{ data: img.data, mimeType: img.mimeType }],
          };
        },
        { signal, tab, deferOverlay: true }
      );
    },

    async cdpbridge_get_text(params = {}, { signal, req } = {}) {
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge reading text",
        async (opSignal) => {
          await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
          throwIfAborted(opSignal);
          const parsed = params.selector
            ? parseFrameTarget(params.selector)
            : { frameId: 0, target: null };
          const res = await dom.callDomEngine(
            tab.id,
            "extractText",
            [{ selector: parsed.target || null, maxChars: params.maxChars ?? 50000 }],
            parsed.frameId,
            { signal: opSignal }
          );
          if (!res?.ok) throw new Error(res?.error || "extractText failed");
          return {
            tabId: tab.id,
            title: res.title,
            url: res.url,
            text: res.text,
          };
        },
        { signal, tab }
      );
    },

    async cdpbridge_wait(params = {}, { signal, req } = {}) {
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge waiting",
        async (opSignal) => {
          await ensureTabLiveBestEffort(tab.id, { signal: opSignal });
          throwIfAborted(opSignal);
          const res = await waitEngine.waitForCondition(tab.id, params, { signal: opSignal });
          return { tabId: tab.id, ...res };
        },
        { signal, tab }
      );
    },

    async cdpbridge_js_eval(params = {}, { signal, req } = {}) {
      const scopeId = params.scopeId || "default";
      if (params.reset) {
        throwIfAborted(signal);
        await kernelBridge.reset(scopeId);
        if (!params.code) return { scopeId, reset: true };
      }
      if (!params.code) throw new Error("cdpbridge_js_eval requires 'code'");

      const hasExplicitTabId = params.tabId != null;
      const defaultTabId = hasExplicitTabId
        ? (await resolveTab(params.tabId)).id
        : await resolveTabOptional(null);
      const visualTabId = hasExplicitTabId ? defaultTabId : null;
      req?.bindTab?.(visualTabId);
      const timeoutMs = clampFiniteInt(params.timeoutMs, 30000, 1000, 300000);

      return await withTabVisuals(
        visualTabId,
        "CdpBridge running script",
        async (opSignal) => {
          const out = await kernelBridge.execute({
            scopeId,
            code: params.code,
            defaultTabId,
            recordDefaultTab: hasExplicitTabId,
            timeoutMs,
            signal: opSignal,
          });
          if (!out.ok) {
            const logTail =
              Array.isArray(out.logs) && out.logs.length > 0
                ? `\nLogs:\n${out.logs.join("\n")}`
                : "";
            throw new Error(`${out.error || "sandbox REPL execution failed"}${logTail}`);
          }
          return {
            scopeId,
            elapsedMs: out.elapsedMs,
            result: out.result,
            ...(Array.isArray(out.logs) && out.logs.length > 0 ? { logs: out.logs } : {}),
            ...(Array.isArray(out.images) && out.images.length > 0 ? { _images: out.images } : {}),
          };
        },
        { signal }
      );
    },

    async cdpbridge_page_eval(params = {}, { signal, req } = {}) {
      if (!params.code) throw new Error("cdpbridge_page_eval requires 'code'");
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge evaluating JS",
        async (opSignal) => {
          const world = params.world === "MAIN" ? "MAIN" : "ISOLATED";
          if (typeof cdp?.ensureTabLive === "function") {
            await cdp.ensureTabLive(tab.id, { signal: opSignal });
          } else {
            await cdp.attach(tab.id, { signal: opSignal });
          }
          throwIfAborted(opSignal);
          const send = (method, cmdParams) =>
            sendAttachedNoFocus(tab.id, method, cmdParams, { signal: opSignal });

          let contextId;
          if (world === "ISOLATED") {
            let frameId = cdp.mainFrameIds?.get?.(tab.id) || null;
            let iso = null;
            if (frameId) {
              try {
                iso = await send("Page.createIsolatedWorld", {
                  frameId,
                  worldName: "cdpbridge-isolated-eval",
                  grantUniveralAccess: false,
                });
              } catch (err) {
                if (err?.name === "AbortError" || err?.nonRetryable) throw err;
                frameId = null;
              }
            }
            if (!frameId) {
              const tree = await send("Page.getFrameTree", {});
              frameId = tree?.frameTree?.frame?.id;
              if (!frameId) {
                throw new Error("Could not determine main frame ID for ISOLATED world evaluation");
              }
              cdp.mainFrameIds?.set?.(tab.id, frameId);
              iso = await send("Page.createIsolatedWorld", {
                frameId,
                worldName: "cdpbridge-isolated-eval",
                grantUniveralAccess: false,
              });
            }
            contextId = iso?.executionContextId;
            if (contextId == null) {
              throw new Error("Failed to create ISOLATED execution context");
            }
          }

          const rawCode = String(params.code);
          const compileBase = {
            sourceURL: "cdpbridge-page-eval.js",
            persistScript: false,
            ...(world === "ISOLATED" ? { executionContextId: contextId } : {}),
          };

          const exprCode = `(async () => { return (\n${rawCode}\n); })()`;
          let chosenExpr = null;
          let compileErrorDetails = null;

          const c1 = await send("Runtime.compileScript", {
            ...compileBase,
            expression: exprCode,
          });
          if (!c1?.exceptionDetails) {
            chosenExpr = exprCode;
          } else {
            compileErrorDetails = c1.exceptionDetails;
            const trimmedEnd = rawCode.trimEnd();
            if (trimmedEnd.endsWith(";")) {
              const stripped = trimmedEnd.replace(/;+$/, "");
              if (stripped.trim().length > 0) {
                const exprCodeNoSemi = `(async () => { return (\n${stripped}\n); })()`;
                const c2 = await send("Runtime.compileScript", {
                  ...compileBase,
                  expression: exprCodeNoSemi,
                });
                if (!c2?.exceptionDetails) {
                  chosenExpr = exprCodeNoSemi;
                }
              }
            }
            if (!chosenExpr) {
              const blockExpr = `(async () => {\n${rawCode}\n})()`;
              const c3 = await send("Runtime.compileScript", {
                ...compileBase,
                expression: blockExpr,
              });
              if (!c3?.exceptionDetails) {
                chosenExpr = blockExpr;
              } else {
                compileErrorDetails = c3.exceptionDetails;
              }
            }
          }

          if (!chosenExpr) {
            const msg =
              compileErrorDetails?.exception?.description ||
              compileErrorDetails?.text ||
              "SyntaxError in page evaluation code";
            throw new Error(msg);
          }

          const res = await send("Runtime.evaluate", {
            expression: chosenExpr,
            awaitPromise: true,
            returnByValue: true,
            ...(contextId !== undefined ? { contextId } : {}),
          });

          if (res?.exceptionDetails) {
            const msg =
              res.exceptionDetails.exception?.description ||
              res.exceptionDetails.text ||
              "Page evaluation exception";
            throw new Error(msg);
          }

          const resultObj = res?.result;
          const value =
            resultObj?.value !== undefined
              ? resultObj.value
              : resultObj?.unserializableValue !== undefined
                ? resultObj.unserializableValue
                : resultObj &&
                    resultObj.type !== "undefined" &&
                    resultObj.subtype !== "null" &&
                    resultObj.description !== undefined
                  ? resultObj.description
                  : null;

          return {
            tabId: tab.id,
            world,
            value,
          };
        },
        { signal, tab }
      );
    },

    async cdpbridge_diagnostics(params = {}, { signal, req } = {}) {
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      throwIfAborted(signal);
      const action = params.action;
      if (action === "console") {
        await ensureTabLiveBestEffort(tab.id, { signal });
        throwIfAborted(signal);
        const debuggerAttached = await cdp.isAttached(tab.id);
        return {
          tabId: tab.id,
          debuggerAttached,
          entries: cdp.getConsoleLogs(tab.id, {
            level: params.level || "all",
            filter: params.filter || "",
            clear: Boolean(params.clear),
          }),
        };
      }
      if (action === "network") {
        await ensureTabLiveBestEffort(tab.id, { signal });
        throwIfAborted(signal);
        const debuggerAttached = await cdp.isAttached(tab.id);
        return {
          tabId: tab.id,
          debuggerAttached,
          entries: cdp.getNetworkLogs(tab.id, {
            filter: params.filter || "",
            clear: Boolean(params.clear),
          }),
        };
      }
      if (action === "network_body") {
        const maxChars = clampFiniteInt(params.maxChars, 50000, 1, 500000);
        const bodyRes = await cdp.getNetworkResponseBody(tab.id, params.requestId, {
          maxChars,
          signal,
        });
        return {
          tabId: tab.id,
          ...bodyRes,
        };
      }
      if (action === "dialog_status") {
        await ensureTabLiveBestEffort(tab.id, { signal });
        throwIfAborted(signal);
        const debuggerAttached = await cdp.isAttached(tab.id);
        return { tabId: tab.id, debuggerAttached, ...cdp.getDialogStatus(tab.id) };
      }
      if (action === "dialog_handle") {
        const res = await cdp.handleDialog(
          tab.id,
          params.accept !== false,
          params.promptText,
          { signal }
        );
        const debuggerAttached = await cdp.isAttached(tab.id);
        return { ...res, debuggerAttached };
      }
      throw new Error(`Unknown cdpbridge_diagnostics action: ${action}`);
    },

    async cdpbridge_emulate(params = {}, { signal, req } = {}) {
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge applying emulation",
        async (opSignal) => {
          return await cdp.emulate(tab.id, params, { signal: opSignal });
        },
        { signal, tab }
      );
    },

    async cdpbridge_cdp(params = {}, { signal, req } = {}) {
      if (!params.method) throw new Error("cdpbridge_cdp requires 'method'");
      const tab = await resolveTab(params.tabId);
      req?.bindTab?.(tab.id);
      return await withTabVisuals(
        tab.id,
        "CdpBridge running CDP",
        async (opSignal) => {
          const result = await cdp.sendCommand(tab.id, params.method, params.params || {}, {
            signal: opSignal,
          });
          return { tabId: tab.id, method: params.method, result };
        },
        { signal, tab }
      );
    },
  };

  return {
    async call(method, params, execOpts = {}) {
      const fn = handlers[method];
      if (!fn) {
        throw new Error(`Unknown tool/method: ${method}`);
      }
      const p = params || {};
      const parsedTabId = p.tabId != null && Number.isFinite(Number(p.tabId)) ? Number(p.tabId) : null;
      const req = runner.beginRequest({
        tabId: parsedTabId,
        signal: execOpts?.signal || null,
        onTabBound: execOpts?.onTabBound,
      });
      try {
        return await fn(p, {
          signal: req.signal,
          req,
          fromKernel: Boolean(execOpts?.fromKernel),
        });
      } finally {
        req.finish();
      }
    },
    abortInFlight(tabId = null, reason = "Control stopped by user in browser") {
      runner.abortInFlight(tabId, reason);
    },
  };
}
