export function makeEvent() {
  const listeners = new Set();
  return {
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    emit(...args) {
      for (const fn of [...listeners]) {
        fn(...args);
      }
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

export function createFakeTimers() {
  let seq = 0;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    timeouts,
    intervals,
    setTimeout(fn, ms) {
      const id = ++seq;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    setInterval(fn, ms) {
      const id = ++seq;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    runTimeout(id) {
      const entry = timeouts.get(id);
      if (!entry) return false;
      timeouts.delete(id);
      entry.fn();
      return true;
    },
    flushAllTimeouts() {
      for (const [id, entry] of [...timeouts.entries()]) {
        timeouts.delete(id);
        entry.fn();
      }
    },
  };
}

export function createChromeMock({
  initialTabs = [],
  initialGroups = [],
  localStorage = {},
  sessionStorage = {},
} = {}) {
  let nextTabId = 100;
  let nextGroupId = 10;

  const tabsMap = new Map(initialTabs.map((t) => [t.id, { ...t }]));
  const groupsMap = new Map(initialGroups.map((g) => [g.id, { ...g }]));
  const localData = { ...localStorage };
  const sessionData = { ...sessionStorage };
  const attachedTargets = new Set();

  const onStorageChanged = makeEvent();
  const onTabRemoved = makeEvent();
  const onTabUpdated = makeEvent();
  const onGroupRemoved = makeEvent();
  const onGroupUpdated = makeEvent();
  const onDebuggerEvent = makeEvent();
  const onDebuggerDetach = makeEvent();
  const onBeforeNavigate = makeEvent();
  const onDOMContentLoaded = makeEvent();
  const onCompleted = makeEvent();
  const onHistoryStateUpdated = makeEvent();
  const onErrorOccurred = makeEvent();
  const onCommitted = makeEvent();
  const onRuntimeMessage = makeEvent();
  const onRuntimeConnect = makeEvent();

  const sentMessages = [];
  const executeScriptCalls = [];
  const cdpCalls = [];
  const badgeTexts = [];
  const badgeColors = [];
  const createdPorts = [];

  const chrome = {
    tabsMap,
    groupsMap,
    localData,
    sessionData,
    attachedTargets,
    sentMessages,
    executeScriptCalls,
    cdpCalls,
    badgeTexts,
    badgeColors,
    createdPorts,

    runtime: {
      id: "liginbgdpecmjdockkkjlplmphllhkea",
      lastError: null,
      getManifest: () => ({ version: "0.2.5" }),
      getURL: (p) => `chrome-extension://liginbgdpecmjdockkkjlplmphllhkea/${p}`,
      onMessage: onRuntimeMessage,
      onConnect: onRuntimeConnect,
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
      connectNative: () => {
        const onMsg = makeEvent();
        const onDisc = makeEvent();
        const port = {
          posted: [],
          disconnected: false,
          onMessage: onMsg,
          onDisconnect: onDisc,
          postMessage(msg) {
            if (port.disconnected) throw new Error("Attempting to use a disconnected port object");
            port.posted.push(msg);
          },
          disconnect() {
            port.disconnected = true;
          },
          simulateMessage(msg) {
            onMsg.emit(msg);
          },
          simulateDisconnect(errMsg = null) {
            chrome.runtime.lastError = errMsg ? { message: errMsg } : null;
            port.disconnected = true;
            onDisc.emit();
            chrome.runtime.lastError = null;
          },
        };
        createdPorts.push(port);
        return port;
      },
    },

    action: {
      async setBadgeText(details) {
        badgeTexts.push(details.text);
      },
      async setBadgeBackgroundColor(details) {
        badgeColors.push(details.color);
      },
    },

    storage: {
      onChanged: onStorageChanged,
      local: {
        async get(defaults) {
          if (typeof defaults === "string") return { [defaults]: localData[defaults] };
          const out = {};
          for (const [k, def] of Object.entries(defaults || {})) {
            out[k] = k in localData ? localData[k] : def;
          }
          return out;
        },
        async set(items) {
          const changes = {};
          for (const [k, v] of Object.entries(items)) {
            changes[k] = { oldValue: localData[k], newValue: v };
            localData[k] = v;
          }
          onStorageChanged.emit(changes, "local");
        },
      },
      session: {
        async get(defaults) {
          const out = {};
          for (const [k, def] of Object.entries(defaults || {})) {
            out[k] = k in sessionData ? sessionData[k] : def;
          }
          return out;
        },
        async set(items) {
          Object.assign(sessionData, items);
        },
      },
    },

    tabs: {
      onRemoved: onTabRemoved,
      onUpdated: onTabUpdated,
      async get(tabId) {
        const tab = tabsMap.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        return { ...tab };
      },
      async query(filter = {}) {
        return [...tabsMap.values()]
          .filter((t) => {
            if (filter.active !== undefined && Boolean(t.active) !== filter.active) return false;
            if (filter.groupId !== undefined && t.groupId !== filter.groupId) return false;
            if (filter.windowId !== undefined && t.windowId !== filter.windowId) return false;
            return true;
          })
          .map((t) => ({ ...t }));
      },
      async create(props = {}) {
        const id = nextTabId++;
        const tab = {
          id,
          windowId: props.windowId ?? 1,
          active: props.active !== false,
          url: props.url || "about:blank",
          title: props.title || "",
          groupId: -1,
          autoDiscardable: true,
          mutedInfo: { muted: false },
        };
        tabsMap.set(id, tab);
        return { ...tab };
      },
      async update(tabId, patch) {
        const tab = tabsMap.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        if ("url" in patch) tab.url = patch.url;
        if ("active" in patch) tab.active = patch.active;
        if ("muted" in patch) tab.mutedInfo = { muted: Boolean(patch.muted) };
        if ("autoDiscardable" in patch) tab.autoDiscardable = Boolean(patch.autoDiscardable);
        if ("title" in patch) tab.title = patch.title;
        return { ...tab };
      },
      async remove(tabId) {
        tabsMap.delete(tabId);
        attachedTargets.delete(tabId);
        onTabRemoved.emit(tabId);
      },
      async group({ groupId, createProperties, tabIds }) {
        let gid = groupId;
        if (gid == null) {
          gid = nextGroupId++;
          const first = tabsMap.get(tabIds[0]);
          groupsMap.set(gid, {
            id: gid,
            windowId: createProperties?.windowId ?? first?.windowId ?? 1,
            title: "",
            color: "grey",
            collapsed: false,
          });
        } else if (!groupsMap.has(gid)) {
          throw new Error(`No group with id: ${gid}`);
        }
        for (const tid of tabIds) {
          const tab = tabsMap.get(tid);
          if (tab) tab.groupId = gid;
        }
        return gid;
      },
      async ungroup(tabIds) {
        for (const tid of tabIds) {
          const tab = tabsMap.get(tid);
          if (tab) tab.groupId = -1;
        }
      },
      async sendMessage(tabId, msg) {
        sentMessages.push({ tabId, msg });
        return { ok: true };
      },
    },

    tabGroups: {
      onRemoved: onGroupRemoved,
      onUpdated: onGroupUpdated,
      async get(groupId) {
        const g = groupsMap.get(groupId);
        if (!g) throw new Error(`No group with id: ${groupId}`);
        return { ...g };
      },
      async query(filter = {}) {
        return [...groupsMap.values()]
          .filter((g) => (filter.windowId !== undefined ? g.windowId === filter.windowId : true))
          .map((g) => ({ ...g }));
      },
      async update(groupId, patch) {
        const g = groupsMap.get(groupId);
        if (!g) throw new Error(`No group with id: ${groupId}`);
        Object.assign(g, patch);
        onGroupUpdated.emit({ ...g });
        return { ...g };
      },
    },

    windows: {
      async get(windowId) {
        return { id: windowId, focused: false, state: "normal" };
      },
      async update() {},
    },

    debugger: {
      onEvent: onDebuggerEvent,
      onDetach: onDebuggerDetach,
      async getTargets() {
        return [...attachedTargets].map((tabId) => ({ tabId, attached: true, type: "page" }));
      },
      attach({ tabId }, _ver, cb) {
        attachedTargets.add(tabId);
        cb?.();
      },
      async detach({ tabId }) {
        attachedTargets.delete(tabId);
      },
      sendCommand({ tabId }, method, params, cb) {
        cdpCalls.push({ tabId, method, params });
        cb?.({});
      },
    },

    scripting: {
      async executeScript(injection) {
        executeScriptCalls.push(injection);
        return [{ frameId: injection.target?.frameIds?.[0] ?? 0, result: { ok: true } }];
      },
    },

    webNavigation: {
      onBeforeNavigate,
      onDOMContentLoaded,
      onCompleted,
      onHistoryStateUpdated,
      onErrorOccurred,
      onCommitted,
      async getAllFrames() {
        return [];
      },
      async getFrame() {
        return null;
      },
    },

    alarms: {
      async get() {
        return null;
      },
      async create() {},
      onAlarm: makeEvent(),
    },
  };

  return chrome;
}
