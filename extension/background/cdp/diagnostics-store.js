/**
 * Per-tab ring-buffered CDP console, network, and JS dialog state store.
 */

export const MAX_LOGS_PER_TAB = 200;

export class DiagnosticsStore {
  constructor({ maxLogsPerTab = MAX_LOGS_PER_TAB } = {}) {
    this.maxLogsPerTab = maxLogsPerTab;
    this.consoleLogs = new Map();
    this.networkLogs = new Map();
    this.dialogsByTab = new Map();
  }

  #pushRing(map, tabId, entry) {
    let arr = map.get(tabId);
    if (!arr) {
      arr = [];
      map.set(tabId, arr);
    }
    arr.push(entry);
    if (arr.length > this.maxLogsPerTab) {
      arr.splice(0, arr.length - this.maxLogsPerTab);
    }
  }

  onDebuggerEvent(tabId, method, params) {
    if (tabId == null) return;

    if (method === "Page.javascriptDialogOpening") {
      this.dialogsByTab.set(tabId, {
        open: true,
        type: params?.type || "alert",
        message: params?.message || "",
        defaultPrompt: params?.defaultPrompt || "",
        url: params?.url || "",
      });
    } else if (method === "Page.javascriptDialogClosed") {
      this.dialogsByTab.delete(tabId);
    } else if (method === "Runtime.consoleAPICalled") {
      const text = (params?.args || [])
        .map((a) => a.value ?? a.description ?? a.type)
        .join(" ");
      this.#pushRing(this.consoleLogs, tabId, {
        ts: Date.now(),
        level: params?.type || "log",
        text,
      });
    } else if (method === "Runtime.exceptionThrown") {
      const details = params?.exceptionDetails;
      this.#pushRing(this.consoleLogs, tabId, {
        ts: Date.now(),
        level: "error",
        text: details?.exception?.description || details?.text || "Uncaught exception",
      });
    } else if (method === "Network.requestWillBeSent") {
      const reqId = params?.requestId;
      const reqUrl = params?.request?.url;
      if (reqId && reqUrl) {
        if (!this.requestUrlsByTab) this.requestUrlsByTab = new Map();
        let urlMap = this.requestUrlsByTab.get(tabId);
        if (!urlMap) {
          urlMap = new Map();
          this.requestUrlsByTab.set(tabId, urlMap);
        }
        urlMap.set(reqId, reqUrl);
        if (urlMap.size > 400) {
          const oldestKey = urlMap.keys().next().value;
          if (oldestKey !== undefined) urlMap.delete(oldestKey);
        }
      }
      const reqObj = params?.request;
      const postData =
        typeof reqObj?.postData === "string" && reqObj.postData.length > 0
          ? reqObj.postData.length > 500
            ? `${reqObj.postData.slice(0, 500)}…`
            : reqObj.postData
          : undefined;
      this.#pushRing(this.networkLogs, tabId, {
        ts: Date.now(),
        kind: "request",
        requestId: reqId,
        method: reqObj?.method,
        url: reqUrl,
        type: params?.type,
        ...(reqObj?.hasPostData ? { hasPostData: true } : {}),
        ...(postData !== undefined ? { postData } : {}),
      });
    } else if (method === "Network.responseReceived") {
      const resp = params?.response;
      this.#pushRing(this.networkLogs, tabId, {
        ts: Date.now(),
        kind: "response",
        requestId: params?.requestId,
        status: resp?.status,
        ...(resp?.statusText ? { statusText: resp.statusText } : {}),
        url: resp?.url,
        mimeType: resp?.mimeType,
        ...(params?.type ? { type: params.type } : {}),
      });
    } else if (method === "Network.loadingFailed") {
      const reqId = params?.requestId;
      const resolvedUrl = reqId ? this.requestUrlsByTab?.get(tabId)?.get(reqId) : undefined;
      if (reqId) {
        this.requestUrlsByTab?.get(tabId)?.delete(reqId);
      }
      this.#pushRing(this.networkLogs, tabId, {
        ts: Date.now(),
        kind: "failed",
        requestId: reqId,
        ...(resolvedUrl ? { url: resolvedUrl } : {}),
        errorText: params?.errorText,
        ...(params?.canceled ? { canceled: true } : {}),
        ...(params?.blockedReason ? { blockedReason: params.blockedReason } : {}),
      });
    }
  }

  getConsoleLogs(tabId, { level = "all", filter = "", clear = false } = {}) {
    const all = this.consoleLogs.get(tabId) || [];
    const needle = String(filter || "").toLowerCase();
    const out = all.filter((entry) => {
      if (level !== "all" && entry.level !== level) return false;
      if (needle && !String(entry.text || "").toLowerCase().includes(needle)) return false;
      return true;
    });
    if (clear) this.consoleLogs.set(tabId, []);
    return out;
  }

  getNetworkLogs(tabId, { filter = "", clear = false } = {}) {
    const all = this.networkLogs.get(tabId) || [];
    const needle = String(filter || "").toLowerCase();
    const out = all.filter((entry) => {
      if (!needle) return true;
      return (
        String(entry.url || "").toLowerCase().includes(needle) ||
        String(entry.errorText || "").toLowerCase().includes(needle)
      );
    });
    if (clear) this.networkLogs.set(tabId, []);
    return out;
  }

  getDialogStatus(tabId) {
    return this.dialogsByTab.get(tabId) || { open: false };
  }

  clearDialog(tabId) {
    this.dialogsByTab.delete(tabId);
  }

  clearTab(tabId, { preserveLogs = false } = {}) {
    this.dialogsByTab.delete(tabId);
    this.requestUrlsByTab?.delete(tabId);
    if (!preserveLogs) {
      this.consoleLogs.delete(tabId);
      this.networkLogs.delete(tabId);
    }
  }

  getOpenDialogsObject() {
    return Object.fromEntries(this.dialogsByTab);
  }
}
