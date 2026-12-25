/**
 * Automatic per-task Chrome tab group isolation, auto-title refinement, and busy-state prefixing.
 */

import { retryOnTabDrag } from "./shared/async-utils.js";
import { isProtectedUrl } from "./shared/url-utils.js";

const STORAGE_KEY_ENABLED = "autoTabGroupEnabled";
const STORAGE_KEY_COLLAPSE_DEFAULT = "collapseTabGroupByDefault";
const SESSION_KEY_GROUPS = "cdpbridgeManagedGroupsV2";
const BUSY_PREFIX = "⌛ ";
export const GROUP_COLORS = [
  "cyan",
  "blue",
  "purple",
  "green",
  "orange",
  "pink",
  "yellow",
  "red",
  "grey",
];

export function stripStatusPrefix(title) {
  if (typeof title !== "string") return "";
  return title.replace(/^(?:⌛\s*)+/, "").trim();
}

export function sanitizeGroupTitle(title, maxLen = 28) {
  const clean = stripStatusPrefix(title).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function deriveTabTitleInfo(tab) {
  const rawTabUrl = typeof tab?.url === "string" ? tab.url.trim() : "";
  const rawUrl = String(
    (rawTabUrl && rawTabUrl.toLowerCase() !== "about:blank"
      ? rawTabUrl
      : tab?.pendingUrl || rawTabUrl) || ""
  ).trim();
  let urlHost = "";
  let strippedHost = "";
  if (rawUrl && /^https?:\/\//i.test(rawUrl)) {
    try {
      urlHost = new URL(rawUrl).hostname;
      strippedHost = sanitizeGroupTitle(urlHost.replace(/^(?:www|m)\./i, ""), 22);
    } catch {
      // Ignore invalid URL
    }
  }

  const rawTitle = String(tab?.title || "").replace(/\s+/g, " ").trim();
  const ignoreTitles = new Set(["New Tab", "새 탭", "about:blank", "Untitled", "Loading..."]);
  const looksLikeRawUrl =
    /^https?:\/\//i.test(rawTitle) ||
    (urlHost && (rawTitle === urlHost || rawTitle.startsWith(`${urlHost}/`)));

  if (rawTitle && !ignoreTitles.has(rawTitle) && !looksLikeRawUrl) {
    const clipped = sanitizeGroupTitle(rawTitle, 22);
    if (clipped) return { title: clipped, kind: "title" };
  }

  if (strippedHost) {
    return { title: strippedHost, kind: "domain" };
  }
  return { title: "", kind: "none" };
}

export class TabGroupManager {
  #pendingTitleEchoes = new Map();
  #onGroupRemoved = null;
  #onGroupUpdated = null;
  #onTabUpdated = null;

  constructor({
    settings = null,
    chromeApi = globalThis.chrome,
    timers = globalThis,
    random = Math.random,
  } = {}) {
    this.settings = settings;
    this.chromeApi = chromeApi;
    this.timers = timers;
    this.random = typeof random === "function" ? random : Math.random;

    this.managedGroups = new Map(); // groupId -> { groupId, title, color, windowId, autoTitled, createdAt }
    this.busyCounts = new Map(); // groupId -> count
    this.idleTimers = new Map(); // groupId -> timer
    this.inFlightByWindow = new Map(); // windowId -> tail Promise
    this.lastWrittenTitleByGroup = new Map(); // groupId -> last display title written by us
    this.nextColorIndex = null;
    this.loadPromise = null;
    this.disposed = false;

    this.#onGroupRemoved = async (group) => {
      if (this.disposed || group?.id == null) return;
      await this.ensureLoaded();
      if (this.disposed || !this.managedGroups.has(group.id)) return;
      this.#forgetGroup(group.id);
      await this.#saveSession();
    };

    this.#onGroupUpdated = async (group) => {
      if (this.disposed || group?.id == null) return;
      await this.ensureLoaded();
      if (this.disposed) return;
      const meta = this.managedGroups.get(group.id);
      if (!meta) return;

      let changed = false;
      if (typeof group.title === "string") {
        const echoes = this.#pendingTitleEchoes.get(group.id);
        const echoIdx = echoes ? echoes.indexOf(group.title) : -1;
        const expectedDisplay = this.#displayTitle(group.id, meta.title);

        if (echoIdx !== -1) {
          echoes.splice(0, echoIdx + 1);
          if (echoes.length === 0) this.#pendingTitleEchoes.delete(group.id);
        } else if (
          group.title === this.lastWrittenTitleByGroup.get(group.id) ||
          group.title === expectedDisplay
        ) {
          // Ignore delayed echo of our own title update.
        } else {
          // Genuine user rename (including clearing the group title to "").
          this.#pendingTitleEchoes.delete(group.id);
          this.lastWrittenTitleByGroup.delete(group.id);
          const incomingBase = sanitizeGroupTitle(group.title);
          if (incomingBase !== meta.title) {
            meta.title = incomingBase;
            meta.autoTitled = false;
            changed = true;
          }
        }
      }
      if (group.color && group.color !== meta.color) {
        meta.color = group.color;
        changed = true;
      }
      if (group.windowId != null && group.windowId !== meta.windowId) {
        meta.windowId = group.windowId;
        changed = true;
      }
      if (changed) {
        await this.#saveSession();
      }
    };

    this.#onTabUpdated = async (tabId, changeInfo, tab) => {
      if (this.disposed) return;
      if (!(changeInfo?.title || changeInfo?.status === "complete")) return;
      if (!tab || tab.groupId == null || tab.groupId === -1) return;
      await this.ensureLoaded();
      if (this.disposed) return;
      const meta = this.managedGroups.get(tab.groupId);
      if (meta?.autoTitled) {
        await this.maybeRefineAutoTitle(tabId, tab).catch(() => {});
      }
    };

    this.chromeApi?.tabGroups?.onRemoved?.addListener?.(this.#onGroupRemoved);
    this.chromeApi?.tabGroups?.onUpdated?.addListener?.(this.#onGroupUpdated);
    this.chromeApi?.tabs?.onUpdated?.addListener?.(this.#onTabUpdated);
  }

  #forgetGroup(groupId) {
    this.managedGroups.delete(groupId);
    this.busyCounts.delete(groupId);
    this.lastWrittenTitleByGroup.delete(groupId);
    this.#pendingTitleEchoes.delete(groupId);
    const t = this.idleTimers.get(groupId);
    if (t != null) {
      this.timers.clearTimeout(t);
      this.idleTimers.delete(groupId);
    }
  }

  async ensureLoaded() {
    if (!this.loadPromise) {
      this.loadPromise = this.#loadSession();
    }
    return await this.loadPromise;
  }

  async #loadSession() {
    try {
      const getFn = this.chromeApi?.storage?.session?.get;
      if (typeof getFn !== "function") return;
      const data = await Promise.resolve(
        getFn.call(this.chromeApi.storage.session, { [SESSION_KEY_GROUPS]: null })
      );
      const raw = data?.[SESSION_KEY_GROUPS];
      if (!raw || typeof raw !== "object" || this.disposed) return;
      if (Array.isArray(raw.groups)) {
        for (const [idKey, meta] of raw.groups) {
          const groupId = Number(idKey);
          if (Number.isFinite(groupId) && meta && typeof meta === "object") {
            const title = typeof meta.title === "string" ? sanitizeGroupTitle(meta.title) : "CdpBridge";
            this.managedGroups.set(groupId, {
              groupId,
              title: typeof meta.title === "string" ? title : "CdpBridge",
              color: GROUP_COLORS.includes(meta.color) ? meta.color : "cyan",
              windowId: Number(meta.windowId),
              autoTitled: Boolean(meta.autoTitled),
              createdAt: Number(meta.createdAt) || Date.now(),
            });
          }
        }
      }
      if (Number.isInteger(raw.nextColorIndex) && raw.nextColorIndex >= 0) {
        this.nextColorIndex = raw.nextColorIndex % GROUP_COLORS.length;
      }
    } catch {
      // Ignore session storage error
    }
  }

  async #saveSession() {
    try {
      const setFn = this.chromeApi?.storage?.session?.set;
      if (typeof setFn !== "function") return;
      await Promise.resolve(
        setFn.call(this.chromeApi.storage.session, {
          [SESSION_KEY_GROUPS]: {
            groups: [...this.managedGroups.entries()],
            nextColorIndex: this.nextColorIndex,
          },
        })
      );
    } catch {
      // Ignore session storage error
    }
  }

  async #readBooleanSetting(key, defaultValue = true) {
    if (this.settings) {
      await this.settings.ensureReady();
      const val = this.settings.get(key);
      return val !== undefined ? Boolean(val) : defaultValue;
    }
    try {
      const getFn = this.chromeApi?.storage?.local?.get;
      if (typeof getFn !== "function") return defaultValue;
      const data = await Promise.resolve(
        getFn.call(this.chromeApi.storage.local, { [key]: defaultValue })
      );
      return data?.[key] !== undefined ? Boolean(data[key]) : defaultValue;
    } catch {
      return defaultValue;
    }
  }

  async isEnabled() {
    return await this.#readBooleanSetting(STORAGE_KEY_ENABLED, true);
  }

  async shouldCollapseByDefault() {
    return await this.#readBooleanSetting(STORAGE_KEY_COLLAPSE_DEFAULT, true);
  }

  async #hasActiveTabInGroup(groupId) {
    try {
      const queryFn = this.chromeApi?.tabs?.query;
      if (typeof queryFn !== "function") return true;
      const tabs = await Promise.resolve(queryFn.call(this.chromeApi.tabs, { groupId }));
      if (!Array.isArray(tabs)) return true;
      return tabs.some((t) => Boolean(t?.active));
    } catch {
      return true;
    }
  }

  async #shouldCollapseNewGroup(tabIds, requestedCollapsed = null) {
    if (typeof requestedCollapsed === "boolean") {
      if (!requestedCollapsed) return false;
    } else if (!(await this.shouldCollapseByDefault())) {
      return false;
    }

    for (const id of tabIds || []) {
      const tab = await Promise.resolve(this.chromeApi?.tabs?.get?.(id)).catch(() => null);
      if (tab?.active) return false;
    }
    return true;
  }

  isManaged(groupId) {
    return this.managedGroups.has(groupId);
  }

  async #verifyGroup(groupId, expectedWindowId = null) {
    if (groupId == null || groupId === -1 || !Number.isFinite(groupId)) return null;
    try {
      const g = await this.chromeApi.tabGroups.get(groupId);
      if (!g || (expectedWindowId != null && g.windowId !== expectedWindowId)) {
        return null;
      }
      return g;
    } catch {
      this.#forgetGroup(groupId);
      return null;
    }
  }

  async #pickColor(windowId, requestedColor = null) {
    if (requestedColor && GROUP_COLORS.includes(requestedColor)) {
      return requestedColor;
    }
    const existing = await Promise.resolve(
      this.chromeApi?.tabGroups?.query?.({ windowId })
    ).catch(() => []);
    const usedColors = new Set((existing || []).map((g) => g.color));

    const len = GROUP_COLORS.length;
    if (!Number.isInteger(this.nextColorIndex)) {
      const r = Number(this.random());
      const normalized = Number.isFinite(r) ? Math.min(Math.max(r, 0), 0.999999999999) : 0;
      this.nextColorIndex = Math.floor(normalized * len);
    }

    const start = ((this.nextColorIndex % len) + len) % len;
    let chosenIndex = start;
    for (let offset = 0; offset < len; offset++) {
      const idx = (start + offset) % len;
      if (!usedColors.has(GROUP_COLORS[idx])) {
        chosenIndex = idx;
        break;
      }
    }
    this.nextColorIndex = (chosenIndex + 1) % len;
    return GROUP_COLORS[chosenIndex];
  }

  #displayTitle(groupId, baseTitle) {
    const busy = (this.busyCounts.get(groupId) || 0) > 0;
    const base = baseTitle ?? "CdpBridge";
    return busy ? `${BUSY_PREFIX}${base}` : base;
  }

  async #runInWindowLock(winId, fn) {
    const prev = this.inFlightByWindow.get(winId) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => fn());
    this.inFlightByWindow.set(winId, next);
    try {
      return await next;
    } finally {
      if (this.inFlightByWindow.get(winId) === next) {
        this.inFlightByWindow.delete(winId);
      }
    }
  }

  async #writeGroupUpdate(groupId, patch) {
    if (!patch || Object.keys(patch).length === 0) return null;
    let recordedTitle = null;
    const hadPrevTitle = this.lastWrittenTitleByGroup.has(groupId);
    const prevTitle = this.lastWrittenTitleByGroup.get(groupId);
    if ("title" in patch) {
      recordedTitle = patch.title;
      this.lastWrittenTitleByGroup.set(groupId, recordedTitle);
      let q = this.#pendingTitleEchoes.get(groupId);
      if (!q) {
        q = [];
        this.#pendingTitleEchoes.set(groupId, q);
      }
      q.push(recordedTitle);
      if (q.length > 16) q.shift();
    }
    try {
      return await retryOnTabDrag(
        () => this.chromeApi.tabGroups.update(groupId, patch),
        undefined,
        this.timers
      );
    } catch (err) {
      if (recordedTitle !== null) {
        if (hadPrevTitle) {
          this.lastWrittenTitleByGroup.set(groupId, prevTitle);
        } else {
          this.lastWrittenTitleByGroup.delete(groupId);
        }
        const q = this.#pendingTitleEchoes.get(groupId);
        if (q) {
          const idx = q.lastIndexOf(recordedTitle);
          if (idx !== -1) q.splice(idx, 1);
          if (q.length === 0) this.#pendingTitleEchoes.delete(groupId);
        }
      }
      throw err;
    }
  }

  async #adoptOrUpdateGroup(
    existing,
    {
      tabIds = null,
      explicitTitle = "",
      requestedColor = null,
      requestedCollapsed = null,
      throwOnUpdateError = false,
    } = {}
  ) {
    if (Array.isArray(tabIds) && tabIds.length > 0) {
      await retryOnTabDrag(
        () => this.chromeApi.tabs.group({ groupId: existing.id, tabIds }),
        undefined,
        this.timers
      );
    }

    const existingCleanTitle = sanitizeGroupTitle(existing.title);
    const existingMeta = this.managedGroups.get(existing.id);
    const meta = existingMeta
      ? { ...existingMeta }
      : {
          groupId: existing.id,
          title: existingCleanTitle || explicitTitle || "CdpBridge",
          color: existing.color || requestedColor || "cyan",
          windowId: existing.windowId,
          autoTitled: false,
          createdAt: Date.now(),
        };

    let candidateTitle = meta.title;
    let candidateAutoTitled = meta.autoTitled;
    let candidateColor = meta.color;
    const patch = {};

    if (explicitTitle) {
      const nextDisplayTitle = this.#displayTitle(existing.id, explicitTitle);
      if (explicitTitle !== meta.title || (existing.title || "") !== nextDisplayTitle) {
        candidateTitle = explicitTitle;
        candidateAutoTitled = false;
        patch.title = nextDisplayTitle;
      }
    }
    if (
      requestedColor &&
      GROUP_COLORS.includes(requestedColor) &&
      (requestedColor !== meta.color || existing.color !== requestedColor)
    ) {
      candidateColor = requestedColor;
      patch.color = requestedColor;
    }

    let effectiveCollapsed = requestedCollapsed;
    if (effectiveCollapsed === true && (await this.#hasActiveTabInGroup(existing.id))) {
      effectiveCollapsed = false;
    }
    if (
      typeof effectiveCollapsed === "boolean" &&
      Boolean(existing.collapsed) !== effectiveCollapsed
    ) {
      patch.collapsed = effectiveCollapsed;
    }

    let updated = null;
    let appliedPatch = {};
    if (Object.keys(patch).length > 0) {
      try {
        updated = await this.#writeGroupUpdate(existing.id, patch);
        appliedPatch = patch;
      } catch (err) {
        if (patch.collapsed === true) {
          const { collapsed: _drop, ...rest } = patch;
          if (Object.keys(rest).length > 0) {
            try {
              updated = await this.#writeGroupUpdate(existing.id, rest);
              appliedPatch = rest;
            } catch (e) {
              if (throwOnUpdateError) throw e;
            }
          } else if (throwOnUpdateError) {
            throw err;
          }
        } else if (throwOnUpdateError) {
          throw err;
        }
      }
    }

    if ("title" in appliedPatch) {
      meta.title = candidateTitle;
      meta.autoTitled = candidateAutoTitled;
    }
    if ("color" in appliedPatch) {
      meta.color = candidateColor;
    }
    this.managedGroups.set(existing.id, meta);

    let collapsed;
    if (typeof updated?.collapsed === "boolean") {
      collapsed = updated.collapsed;
    } else {
      const latest = await Promise.resolve(this.chromeApi?.tabGroups?.get?.(existing.id)).catch(
        () => null
      );
      if (typeof latest?.collapsed === "boolean") {
        collapsed = latest.collapsed;
      } else if (Object.keys(patch).length === 0 && typeof existing.collapsed === "boolean") {
        collapsed = existing.collapsed;
      }
    }

    await this.#saveSession();
    return {
      groupId: existing.id,
      windowId: meta.windowId,
      title: meta.title,
      color: meta.color,
      autoTitled: meta.autoTitled,
      ...(typeof collapsed === "boolean" ? { collapsed } : {}),
    };
  }

  async #findReusableGroupByTitle(winId, title) {
    if (!title) return null;
    for (const [gId, meta] of [...this.managedGroups.entries()]) {
      if (meta.windowId !== winId || meta.title !== title) continue;
      const existing = await this.#verifyGroup(gId, winId);
      if (existing) return existing;
    }
    return null;
  }

  async #createManagedGroup(
    winId,
    tabIds,
    { title, color = null, autoTitled = false, collapsed = null }
  ) {
    const finalColor = await this.#pickColor(winId, color);
    const shouldCollapse = await this.#shouldCollapseNewGroup(tabIds, collapsed);
    const newGroupId = await retryOnTabDrag(
      () =>
        this.chromeApi.tabs.group({
          createProperties: { windowId: winId },
          tabIds,
        }),
      undefined,
      this.timers
    );
    let effectiveCollapse = shouldCollapse;
    if (effectiveCollapse && (await this.#hasActiveTabInGroup(newGroupId))) {
      effectiveCollapse = false;
    }
    const meta = {
      groupId: newGroupId,
      title,
      color: finalColor,
      windowId: winId,
      autoTitled,
      createdAt: Date.now(),
    };
    this.managedGroups.set(newGroupId, meta);
    let actualCollapsed;
    try {
      const updated = await this.#writeGroupUpdate(newGroupId, {
        title: this.#displayTitle(newGroupId, title),
        color: finalColor,
        collapsed: effectiveCollapse,
      });
      if (typeof updated?.collapsed === "boolean") {
        actualCollapsed = updated.collapsed;
      }
    } catch {
      if (effectiveCollapse) {
        const fallback = await this.#writeGroupUpdate(newGroupId, {
          title: this.#displayTitle(newGroupId, title),
          color: finalColor,
        }).catch(() => null);
        if (typeof fallback?.collapsed === "boolean") {
          actualCollapsed = fallback.collapsed;
        }
      }
    }
    if (typeof actualCollapsed !== "boolean") {
      const queried = await Promise.resolve(this.chromeApi?.tabGroups?.get?.(newGroupId)).catch(
        () => null
      );
      if (typeof queried?.collapsed === "boolean") {
        actualCollapsed = queried.collapsed;
      }
    }
    await this.#saveSession();
    return {
      groupId: newGroupId,
      windowId: winId,
      title,
      color: finalColor,
      autoTitled,
      ...(typeof actualCollapsed === "boolean" ? { collapsed: actualCollapsed } : {}),
    };
  }

  async #isNormalWindow(windowId) {
    if (windowId == null) return false;
    const getWin = this.chromeApi?.windows?.get;
    if (typeof getWin !== "function") return true;
    const win = await Promise.resolve(getWin.call(this.chromeApi.windows, windowId)).catch(
      () => null
    );
    if (!win || typeof win.type !== "string") return true;
    return win.type === "normal";
  }

  async ensureTabInGroup(tabId, opts = {}) {
    if (!(await this.isEnabled())) return null;
    await this.ensureLoaded();

    const hasExplicitOpts =
      opts.groupId != null ||
      Boolean(opts.groupTitle) ||
      Boolean(opts.groupColor) ||
      Boolean(opts.newGroup) ||
      typeof opts.collapsed === "boolean";

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const candidate =
        attempt === 0 && opts.tab && opts.tab.id === tabId
          ? opts.tab
          : await Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null);
      if (!candidate || candidate.id == null) return null;
      const candidateUrl = candidate.url || candidate.pendingUrl || "";
      if (isProtectedUrl(candidateUrl, { allowAboutBlank: true })) {
        return null;
      }
      if (!hasExplicitOpts && candidate.groupId != null && candidate.groupId !== -1) {
        const meta = this.managedGroups.get(candidate.groupId);
        if (meta) {
          return {
            groupId: candidate.groupId,
            windowId: candidate.windowId,
            title: meta.title,
            color: meta.color,
            autoTitled: meta.autoTitled,
          };
        }
        return null;
      }
      if (!(await this.#isNormalWindow(candidate.windowId))) {
        return null;
      }

      const outcome = await this.#runInWindowLock(candidate.windowId, async () => {
        const latestTab = await Promise.resolve(
          this.chromeApi?.tabs?.get?.(candidate.id)
        ).catch(() => null);
        if (!latestTab || latestTab.id == null) return { done: true, result: null };
        const latestUrl = latestTab.url || latestTab.pendingUrl || "";
        if (isProtectedUrl(latestUrl, { allowAboutBlank: true })) {
          return { done: true, result: null };
        }
        if (latestTab.windowId !== candidate.windowId) {
          return { done: false, result: null };
        }
        return { done: true, result: await this.#ensureTabInGroupImpl(latestTab, opts) };
      });

      if (outcome.done) {
        return outcome.result;
      }
    }
    return null;
  }

  async #ensureTabInGroupImpl(tab, opts = {}) {
    const winId = tab.windowId;
    const explicitTitle = sanitizeGroupTitle(opts.groupTitle);
    const requestedColor =
      opts.groupColor && GROUP_COLORS.includes(opts.groupColor) ? opts.groupColor : null;
    const requestedGroupId = opts.groupId != null ? Number(opts.groupId) : null;
    const requestedCollapsed = typeof opts.collapsed === "boolean" ? opts.collapsed : null;

    if (requestedGroupId != null && Number.isFinite(requestedGroupId)) {
      const existing = await this.#verifyGroup(requestedGroupId, winId);
      if (existing) {
        return await this.#adoptOrUpdateGroup(existing, {
          tabIds: tab.groupId !== existing.id ? [tab.id] : null,
          explicitTitle,
          requestedColor,
          requestedCollapsed,
        });
      }
    }

    if (explicitTitle) {
      if (!opts.newGroup) {
        const reusable = await this.#findReusableGroupByTitle(winId, explicitTitle);
        if (reusable) {
          return await this.#adoptOrUpdateGroup(reusable, {
            tabIds: tab.groupId !== reusable.id ? [tab.id] : null,
            requestedColor,
            requestedCollapsed,
          });
        }
      }
      return await this.#createManagedGroup(winId, [tab.id], {
        title: explicitTitle,
        color: requestedColor,
        autoTitled: false,
        collapsed: requestedCollapsed,
      });
    }

    if (tab.groupId != null && tab.groupId !== -1) {
      const meta = this.managedGroups.get(tab.groupId);
      if (meta) {
        return {
          groupId: tab.groupId,
          windowId: tab.windowId,
          title: meta.title,
          color: meta.color,
          autoTitled: meta.autoTitled,
        };
      }
      return null;
    }

    const info = deriveTabTitleInfo(tab);
    const title = info.title || "CdpBridge";
    const autoTitled = info.kind !== "title";
    return await this.#createManagedGroup(winId, [tab.id], {
      title,
      color: requestedColor,
      autoTitled,
      collapsed: requestedCollapsed,
    });
  }

  async createOrUpdateGroup({
    tabIds = [],
    groupId = null,
    groupTitle = null,
    groupColor = null,
    newGroup = false,
    collapsed = null,
  } = {}) {
    await this.ensureLoaded();
    const cleanTitle = sanitizeGroupTitle(groupTitle);
    const requestedColor =
      groupColor && GROUP_COLORS.includes(groupColor) ? groupColor : null;
    const requestedCollapsed = typeof collapsed === "boolean" ? collapsed : null;
    const ids = Array.isArray(tabIds) ? tabIds.map(Number).filter(Number.isFinite) : [];

    let parsedGroupId = null;
    if (groupId != null) {
      parsedGroupId = Number(groupId);
      if (!Number.isFinite(parsedGroupId)) {
        throw new Error(`Invalid groupId: ${groupId}`);
      }
    }

    if (parsedGroupId != null && ids.length === 0) {
      return await this.renameGroup(parsedGroupId, {
        title: cleanTitle || undefined,
        color: requestedColor || undefined,
        collapsed: requestedCollapsed,
      });
    }
    if (ids.length === 0) {
      throw new Error("action='group' requires non-empty tabIds or groupId");
    }

    if (parsedGroupId != null) {
      const existing = await this.#verifyGroup(parsedGroupId);
      if (!existing) throw new Error(`Tab group ${parsedGroupId} not found`);

      return await this.#runInWindowLock(existing.windowId, async () => {
        const latest = await this.#verifyGroup(parsedGroupId);
        if (!latest) throw new Error(`Tab group ${parsedGroupId} not found`);
        const res = await this.#adoptOrUpdateGroup(latest, {
          tabIds: ids,
          explicitTitle: cleanTitle,
          requestedColor,
          requestedCollapsed,
          throwOnUpdateError: true,
        });
        return {
          groupId: res.groupId,
          title: res.title,
          color: res.color,
          tabIds: ids,
          ...(typeof res.collapsed === "boolean" ? { collapsed: res.collapsed } : {}),
        };
      });
    }

    const firstTab = await Promise.resolve(this.chromeApi?.tabs?.get?.(ids[0])).catch(() => null);
    const winId = firstTab?.windowId;
    if (winId == null) {
      throw new Error(`Tab ${ids[0]} not found`);
    }

    return await this.#runInWindowLock(winId, async () => {
      if (cleanTitle && !newGroup) {
        const reusable = await this.#findReusableGroupByTitle(winId, cleanTitle);
        if (reusable) {
          const res = await this.#adoptOrUpdateGroup(reusable, {
            tabIds: ids,
            requestedColor,
            requestedCollapsed,
          });
          return {
            groupId: res.groupId,
            title: res.title,
            color: res.color,
            tabIds: ids,
            ...(typeof res.collapsed === "boolean" ? { collapsed: res.collapsed } : {}),
          };
        }
      }

      const info = deriveTabTitleInfo(firstTab);
      const finalTitle = cleanTitle || info.title || "CdpBridge";
      const autoTitled = !cleanTitle && info.kind !== "title";
      const res = await this.#createManagedGroup(winId, ids, {
        title: finalTitle,
        color: requestedColor,
        autoTitled,
        collapsed: requestedCollapsed,
      });
      return {
        groupId: res.groupId,
        title: res.title,
        color: res.color,
        tabIds: ids,
        ...(typeof res.collapsed === "boolean" ? { collapsed: res.collapsed } : {}),
      };
    });
  }

  async renameGroup(groupId, { title, color, collapsed = null } = {}) {
    await this.ensureLoaded();
    const parsedGroupId = Number(groupId);
    if (!Number.isFinite(parsedGroupId)) {
      throw new Error(`Invalid groupId: ${groupId}`);
    }
    const existing = await this.#verifyGroup(parsedGroupId);
    if (!existing) throw new Error(`Tab group ${parsedGroupId} not found`);

    return await this.#runInWindowLock(existing.windowId, async () => {
      const latest = await this.#verifyGroup(parsedGroupId);
      if (!latest) throw new Error(`Tab group ${parsedGroupId} not found`);
      const cleanTitle = sanitizeGroupTitle(title);
      const requestedColor = color && GROUP_COLORS.includes(color) ? color : null;
      const requestedCollapsed = typeof collapsed === "boolean" ? collapsed : null;
      const res = await this.#adoptOrUpdateGroup(latest, {
        explicitTitle: cleanTitle,
        requestedColor,
        requestedCollapsed,
        throwOnUpdateError: true,
      });
      return {
        groupId: res.groupId,
        title: res.title,
        color: res.color,
        ...(typeof res.collapsed === "boolean" ? { collapsed: res.collapsed } : {}),
      };
    });
  }

  async maybeRefineAutoTitle(tabId, tab = null) {
    await this.ensureLoaded();
    const t = tab || (await Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null));
    if (!t || t.groupId == null || t.groupId === -1 || t.windowId == null) return null;
    const initialMeta = this.managedGroups.get(t.groupId);
    if (!initialMeta || !initialMeta.autoTitled) return null;

    return await this.#runInWindowLock(t.windowId, async () => {
      const meta = this.managedGroups.get(t.groupId);
      if (!meta || !meta.autoTitled) return null;

      const info = deriveTabTitleInfo(t);
      if (info.kind === "none") return null;
      if (info.kind === "domain" && meta.title !== "CdpBridge") return null;

      if (info.title === meta.title) {
        if (info.kind === "title") {
          meta.autoTitled = false;
          await this.#saveSession();
        }
        return null;
      }

      meta.title = info.title;
      meta.autoTitled = info.kind !== "title";
      await this.#writeGroupUpdate(t.groupId, {
        title: this.#displayTitle(t.groupId, info.title),
      }).catch(() => {});
      await this.#saveSession();
      return { groupId: t.groupId, title: info.title };
    });
  }

  async #acquireBusyForGroup(groupId, winId) {
    await this.#runInWindowLock(winId, async () => {
      const meta = this.managedGroups.get(groupId);
      if (!meta) return;
      const next = (this.busyCounts.get(groupId) || 0) + 1;
      this.busyCounts.set(groupId, next);

      const existingTimer = this.idleTimers.get(groupId);
      if (existingTimer != null) {
        this.timers.clearTimeout(existingTimer);
        this.idleTimers.delete(groupId);
      }

      const nextTitle = this.#displayTitle(groupId, meta.title ?? "CdpBridge");
      if (this.lastWrittenTitleByGroup.get(groupId) !== nextTitle) {
        await this.#writeGroupUpdate(groupId, { title: nextTitle }).catch(() => {});
      }
    });
  }

  async #releaseBusyForGroup(groupId, fallbackWinId) {
    const winId = this.managedGroups.get(groupId)?.windowId ?? fallbackWinId;
    if (winId == null) return;

    await this.#runInWindowLock(winId, async () => {
      const prev = this.busyCounts.get(groupId) || 0;
      const next = Math.max(0, prev - 1);
      if (next === 0) {
        this.busyCounts.delete(groupId);
      } else {
        this.busyCounts.set(groupId, next);
      }

      const existingTimer = this.idleTimers.get(groupId);
      if (existingTimer != null) {
        this.timers.clearTimeout(existingTimer);
        this.idleTimers.delete(groupId);
      }

      if (next === 0 && this.managedGroups.has(groupId) && !this.disposed) {
        const timer = this.timers.setTimeout(() => {
          this.idleTimers.delete(groupId);
          if (this.disposed) return;
          const lockWin = this.managedGroups.get(groupId)?.windowId ?? winId;
          void this.#runInWindowLock(lockWin, async () => {
            if ((this.busyCounts.get(groupId) || 0) !== 0) return;
            const meta = this.managedGroups.get(groupId);
            if (!meta) return;
            await this.#writeGroupUpdate(groupId, {
              title: meta.title ?? "CdpBridge",
            }).catch(() => {});
          });
        }, 400);
        this.idleTimers.set(groupId, timer);
      }
    });
  }

  async beginBusy(tabId, hint = null) {
    if (!(await this.isEnabled())) return async () => {};
    if (hint && hint.groupId === -1) {
      return async () => {};
    }
    await this.ensureLoaded();
    let groupId = hint?.groupId ?? null;
    let winId = hint?.windowId ?? null;
    if (groupId == null || winId == null) {
      const tab = await Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null);
      if (!tab || tab.groupId == null || tab.groupId === -1 || tab.windowId == null) {
        return async () => {};
      }
      groupId = tab.groupId;
      winId = tab.windowId;
    }
    if (!this.managedGroups.has(groupId)) {
      return async () => {};
    }

    await this.#acquireBusyForGroup(groupId, winId);
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await this.#releaseBusyForGroup(groupId, winId);
    };
  }

  async setBusy(tabId, busy) {
    if (!(await this.isEnabled())) return;
    await this.ensureLoaded();
    const tab = await Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null);
    if (!tab || tab.groupId == null || tab.groupId === -1 || tab.windowId == null) return;
    if (!this.managedGroups.has(tab.groupId)) return;

    if (busy) {
      await this.#acquireBusyForGroup(tab.groupId, tab.windowId);
    } else {
      await this.#releaseBusyForGroup(tab.groupId, tab.windowId);
    }
  }

  async resetBusy(tabId = null) {
    await this.ensureLoaded();
    const targets = new Map(); // groupId -> { baseTitle, windowId }

    if (tabId != null) {
      const tab = await Promise.resolve(this.chromeApi?.tabs?.get?.(tabId)).catch(() => null);
      if (tab && tab.groupId != null && tab.groupId !== -1 && this.managedGroups.has(tab.groupId)) {
        const meta = this.managedGroups.get(tab.groupId);
        targets.set(tab.groupId, {
          baseTitle: meta.title ?? "CdpBridge",
          windowId: meta.windowId ?? tab.windowId,
        });
      }
    } else {
      for (const [gId, meta] of this.managedGroups.entries()) {
        targets.set(gId, {
          baseTitle: meta.title ?? "CdpBridge",
          windowId: meta.windowId,
        });
      }
      const allGroups = await Promise.resolve(this.chromeApi?.tabGroups?.query?.({})).catch(
        () => []
      );
      for (const g of allGroups || []) {
        if (g.title === "⌛ CdpBridge" && !targets.has(g.id)) {
          targets.set(g.id, { baseTitle: "CdpBridge", windowId: g.windowId });
        }
      }
    }

    for (const [groupId, { baseTitle, windowId }] of targets.entries()) {
      const restore = async () => {
        this.busyCounts.delete(groupId);
        const timer = this.idleTimers.get(groupId);
        if (timer != null) {
          this.timers.clearTimeout(timer);
          this.idleTimers.delete(groupId);
        }
        await this.#writeGroupUpdate(groupId, { title: baseTitle }).catch(() => {});
      };
      if (Number.isFinite(windowId)) {
        await this.#runInWindowLock(windowId, restore);
      } else {
        await restore();
      }
    }
  }

  async ungroupTabs({ tabIds = [], groupId = null } = {}) {
    await this.ensureLoaded();
    let parsedGroupId = null;
    if (groupId != null) {
      parsedGroupId = Number(groupId);
      if (!Number.isFinite(parsedGroupId)) {
        throw new Error(`Invalid groupId: ${groupId}`);
      }
    }

    let ids = Array.isArray(tabIds) ? tabIds.map(Number).filter(Number.isFinite) : [];
    if (ids.length === 0 && parsedGroupId != null) {
      const tabs = await Promise.resolve(
        this.chromeApi?.tabs?.query?.({ groupId: parsedGroupId })
      ).catch(() => []);
      ids = (tabs || []).map((t) => t.id).filter((id) => id != null);
    }
    if (ids.length === 0) {
      return { ungroupedTabs: 0 };
    }
    await retryOnTabDrag(() => this.chromeApi.tabs.ungroup(ids), undefined, this.timers);
    if (parsedGroupId != null) {
      const remaining = await Promise.resolve(
        this.chromeApi?.tabs?.query?.({ groupId: parsedGroupId })
      ).catch(() => []);
      if ((remaining || []).length === 0) {
        this.#forgetGroup(parsedGroupId);
        await this.#saveSession();
      }
    }
    return { ungroupedTabs: ids.length, tabIds: ids };
  }

  async ungroupAll() {
    await this.ensureLoaded();
    const groupIds = new Set(this.managedGroups.keys());
    const allGroups = await Promise.resolve(this.chromeApi?.tabGroups?.query?.({})).catch(() => []);
    for (const g of allGroups || []) {
      if (g.title === "CdpBridge" || g.title === "⌛ CdpBridge") {
        groupIds.add(g.id);
      }
    }

    let ungroupedTabs = 0;
    for (const groupId of groupIds) {
      const tabs = await Promise.resolve(this.chromeApi?.tabs?.query?.({ groupId })).catch(
        () => []
      );
      const ids = (tabs || []).map((t) => t.id).filter((id) => id != null);
      if (ids.length > 0) {
        await retryOnTabDrag(() => this.chromeApi.tabs.ungroup(ids), undefined, this.timers).catch(
          () => {}
        );
        ungroupedTabs += ids.length;
      }
    }

    this.managedGroups.clear();
    this.busyCounts.clear();
    this.lastWrittenTitleByGroup.clear();
    this.#pendingTitleEchoes.clear();
    for (const timer of this.idleTimers.values()) {
      this.timers.clearTimeout(timer);
    }
    this.idleTimers.clear();
    await this.#saveSession();
    return { ungroupedTabs };
  }

  async getStatus() {
    await this.ensureLoaded();
    let changed = false;

    const groups = [];
    for (const [groupId, meta] of [...this.managedGroups.entries()]) {
      try {
        const g = await this.chromeApi.tabGroups.get(groupId);
        const tabs = await Promise.resolve(this.chromeApi?.tabs?.query?.({ groupId })).catch(
          () => []
        );
        const displayTitle = typeof g.title === "string" ? stripStatusPrefix(g.title) : meta.title;
        if (displayTitle !== meta.title || g.color !== meta.color || g.windowId !== meta.windowId) {
          meta.title = displayTitle;
          meta.color = g.color;
          meta.windowId = g.windowId;
          changed = true;
        }
        groups.push({
          groupId,
          windowId: g.windowId,
          title: meta.title,
          color: meta.color,
          collapsed: Boolean(g.collapsed),
          tabCount: (tabs || []).length,
          busy: (this.busyCounts.get(groupId) || 0) > 0,
        });
      } catch {
        this.#forgetGroup(groupId);
        changed = true;
      }
    }

    if (changed) {
      await this.#saveSession();
    }
    return groups;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.#onGroupRemoved) {
      this.chromeApi?.tabGroups?.onRemoved?.removeListener?.(this.#onGroupRemoved);
      this.#onGroupRemoved = null;
    }
    if (this.#onGroupUpdated) {
      this.chromeApi?.tabGroups?.onUpdated?.removeListener?.(this.#onGroupUpdated);
      this.#onGroupUpdated = null;
    }
    if (this.#onTabUpdated) {
      this.chromeApi?.tabs?.onUpdated?.removeListener?.(this.#onTabUpdated);
      this.#onTabUpdated = null;
    }
    for (const timer of this.idleTimers.values()) {
      this.timers.clearTimeout(timer);
    }
    this.idleTimers.clear();
    this.managedGroups.clear();
    this.busyCounts.clear();
    this.lastWrittenTitleByGroup.clear();
    this.#pendingTitleEchoes.clear();
    this.inFlightByWindow.clear();
  }
}
