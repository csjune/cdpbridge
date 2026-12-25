(() => {
  "use strict";

  const MAX_LOGS = 500;
  const MAX_IMAGES = 16;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const NATIVE_SET_TIMEOUT =
    typeof globalThis.setTimeout === "function" ? globalThis.setTimeout.bind(globalThis) : null;
  const NATIVE_CLEAR_TIMEOUT =
    typeof globalThis.clearTimeout === "function" ? globalThis.clearTimeout.bind(globalThis) : null;
  const NATIVE_SET_INTERVAL =
    typeof globalThis.setInterval === "function" ? globalThis.setInterval.bind(globalThis) : null;
  const NATIVE_CLEAR_INTERVAL =
    typeof globalThis.clearInterval === "function"
      ? globalThis.clearInterval.bind(globalThis)
      : null;

  function formatArg(v) {
    if (typeof v === "string") return v;
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`;
    if (v instanceof URL) return v.href;
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }

  function sanitizeForPost(val, seen = new WeakSet(), depth = 0) {
    if (val === null || val === undefined) return null;
    const t = typeof val;
    if (t === "boolean" || t === "number" || t === "string") return val;
    if (t === "bigint") return val.toString();
    if (t === "function" || t === "symbol") return undefined;
    if (depth > 16) return "[MaxDepth]";
    if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
    if (val instanceof RegExp) return val.toString();
    if (val instanceof URL) return val.href;
    if (val instanceof Error) {
      return { name: val.name, message: val.message, stack: val.stack };
    }
    if (typeof val === "object") {
      if (seen.has(val)) return "[Circular]";
      seen.add(val);
      try {
        if (Array.isArray(val)) {
          return val.map((item) => {
            const cleaned = sanitizeForPost(item, seen, depth + 1);
            return cleaned === undefined ? null : cleaned;
          });
        }
        if (val instanceof Map) {
          const obj = {};
          for (const [k, v] of val.entries()) {
            const cleaned = sanitizeForPost(v, seen, depth + 1);
            if (cleaned !== undefined) obj[String(k)] = cleaned;
          }
          return obj;
        }
        if (val instanceof Set) {
          return Array.from(val, (item) => {
            const cleaned = sanitizeForPost(item, seen, depth + 1);
            return cleaned === undefined ? null : cleaned;
          });
        }
        const out = {};
        for (const [k, v] of Object.entries(val)) {
          const cleaned = sanitizeForPost(v, seen, depth + 1);
          if (cleaned !== undefined) out[k] = cleaned;
        }
        return out;
      } finally {
        seen.delete(val);
      }
    }
    return String(val);
  }

  function parseDataUrl(str) {
    const trimmed = str.trim();
    if (!trimmed) return null;
    const m = /^data:([^;,]+)(?:;[^;,]+)*;base64,([\s\S]+)$/i.exec(trimmed);
    if (m) {
      const data = m[2].trim();
      if (!data) return null;
      return { data, mimeType: m[1].toLowerCase() };
    }
    return { data: trimmed, mimeType: "image/jpeg" };
  }

  function parseDisplayImage(img) {
    if (!img) return [];
    if (Array.isArray(img._images)) {
      const out = [];
      for (const x of img._images) {
        out.push(...parseDisplayImage(x));
      }
      return out;
    }
    if (typeof img === "string") {
      const parsed = parseDataUrl(img);
      return parsed ? [parsed] : [];
    }
    if (typeof img === "object" && typeof img.data === "string") {
      const trimmed = img.data.trim();
      if (!trimmed) return [];
      const dataUrlMatch = /^data:([^;,]+)(?:;[^;,]+)*;base64,([\s\S]+)$/i.exec(trimmed);
      if (dataUrlMatch) {
        const data = dataUrlMatch[2].trim();
        return data ? [{ data, mimeType: dataUrlMatch[1].toLowerCase() }] : [];
      }
      return [
        {
          data: trimmed,
          mimeType: typeof img.mimeType === "string" && img.mimeType ? img.mimeType : "image/jpeg",
        },
      ];
    }
    return [];
  }

  function makeCapturedConsole(log) {
    const timers = new Map();
    return {
      log: (...a) => log(...a),
      info: (...a) => log(...a),
      warn: (...a) => log("[warn]", ...a),
      error: (...a) => log("[error]", ...a),
      debug: (...a) => log("[debug]", ...a),
      dir: (obj) => log(formatArg(obj)),
      table: (data) => log(formatArg(data)),
      assert: (cond, ...a) => {
        if (!cond) {
          log("[assert]", ...(a.length > 0 ? a : ["Assertion failed"]));
        }
      },
      time: (label = "default") => {
        timers.set(String(label), Date.now());
      },
      timeEnd: (label = "default") => {
        const key = String(label);
        const start = timers.get(key);
        if (start === undefined) {
          log(`[warn] Timer '${key}' does not exist`);
          return;
        }
        timers.delete(key);
        log(`${key}: ${Date.now() - start}ms`);
      },
    };
  }

  function createKernelRuntime(customPort = null, customTimers = null) {
    const state = Object.create(null);
    const runtimeTag = Math.random().toString(36).slice(2, 10);
    let sessionGroupId = null;
    let hostPort = customPort;
    let rpcSeq = 0;
    const pendingRpc = new Map();
    const execTimers = new Map();
    let execQueue = Promise.resolve();

    function getTimerFn(customFn, nativeFn, globalName) {
      if (typeof customFn === "function") return customFn;
      if (typeof nativeFn === "function") return nativeFn;
      const g = globalThis[globalName];
      return typeof g === "function" ? g.bind(globalThis) : null;
    }

    function safePost(payload) {
      if (!hostPort || typeof hostPort.postMessage !== "function") return false;
      try {
        hostPort.postMessage(payload);
        return true;
      } catch {
        return false;
      }
    }

    let activeExecReqId = null;

    function getOrCreateTimerBucket(reqId) {
      let bucket = execTimers.get(reqId);
      if (!bucket) {
        bucket = { timeouts: new Set(), intervals: new Set() };
        execTimers.set(reqId, bucket);
      }
      return bucket;
    }

    function scopedClearTimeout(id) {
      for (const bucket of execTimers.values()) {
        bucket.timeouts.delete(id);
      }
      const ct = getTimerFn(customTimers?.clearTimeout, NATIVE_CLEAR_TIMEOUT, "clearTimeout");
      if (ct) ct(id);
    }

    function scopedClearInterval(id) {
      for (const bucket of execTimers.values()) {
        bucket.intervals.delete(id);
      }
      const ci = getTimerFn(customTimers?.clearInterval, NATIVE_CLEAR_INTERVAL, "clearInterval");
      if (ci) ci(id);
    }

    function clearExecTimers(reqId) {
      const bucket = execTimers.get(reqId);
      if (!bucket) return;
      execTimers.delete(reqId);
      const ct = getTimerFn(customTimers?.clearTimeout, NATIVE_CLEAR_TIMEOUT, "clearTimeout");
      const ci = getTimerFn(customTimers?.clearInterval, NATIVE_CLEAR_INTERVAL, "clearInterval");
      for (const id of bucket.timeouts) {
        try {
          if (ct) ct(id);
        } catch {
          // Ignore timer clear error
        }
      }
      for (const id of bucket.intervals) {
        try {
          if (ci) ci(id);
        } catch {
          // Ignore timer clear error
        }
      }
    }

    function scopedSetTimeout(fn, delay, ...args) {
      const st = getTimerFn(customTimers?.setTimeout, NATIVE_SET_TIMEOUT, "setTimeout");
      if (!st) throw new Error("setTimeout is not available");
      const ownerReqId = activeExecReqId;
      if (ownerReqId === null) {
        return 0;
      }
      let handle;
      let firedSync = false;
      const wrapped = () => {
        firedSync = true;
        if (handle !== undefined) {
          execTimers.get(ownerReqId)?.timeouts.delete(handle);
        }
        if (ownerReqId !== activeExecReqId) {
          return;
        }
        if (typeof fn === "function") {
          return fn(...args);
        }
        if (typeof fn === "string") {
          return new Function(fn)();
        }
      };
      handle = st(wrapped, delay);
      if (!firedSync) {
        getOrCreateTimerBucket(ownerReqId).timeouts.add(handle);
      }
      return handle;
    }

    function scopedSetInterval(fn, delay, ...args) {
      const si = getTimerFn(customTimers?.setInterval, NATIVE_SET_INTERVAL, "setInterval");
      if (!si) throw new Error("setInterval is not available");
      const ownerReqId = activeExecReqId;
      if (ownerReqId === null) {
        return 0;
      }
      let handle;
      const wrapped = () => {
        if (ownerReqId !== activeExecReqId) {
          if (handle !== undefined) {
            scopedClearInterval(handle);
          }
          return;
        }
        if (typeof fn === "function") {
          return fn(...args);
        }
        if (typeof fn === "string") {
          return new Function(fn)();
        }
      };
      handle = si(wrapped, delay);
      getOrCreateTimerBucket(ownerReqId).intervals.add(handle);
      return handle;
    }

    function rpc(method, params) {
      if (!hostPort) return Promise.reject(new Error("Kernel RPC port not connected"));
      const rpcId = "rpc_" + runtimeTag + "_" + ++rpcSeq;
      return new Promise((resolve, reject) => {
        pendingRpc.set(rpcId, { resolve, reject });
        try {
          hostPort.postMessage({
            type: "cdpbridge-repl:rpc",
            rpcId,
            execReqId: activeExecReqId,
            method,
            params: params || {},
          });
        } catch (err) {
          pendingRpc.delete(rpcId);
          reject(err);
        }
      });
    }

    function makeLocator(tabId, selector) {
      return {
        click(opts = {}) {
          return rpc("cdpbridge_click", { ...opts, tabId, target: selector });
        },
        dblclick(opts = {}) {
          return rpc("cdpbridge_click", { ...opts, tabId, target: selector, doubleClick: true });
        },
        fill(value) {
          return rpc("cdpbridge_form_input", { tabId, target: selector, value });
        },
        type(text, opts = {}) {
          return rpc("cdpbridge_type", { ...opts, tabId, target: selector, text });
        },
        hover() {
          return rpc("cdpbridge_hover", { tabId, target: selector });
        },
        scroll(opts = {}) {
          return rpc("cdpbridge_scroll", { ...opts, tabId, target: selector });
        },
        wait(opts = {}) {
          return rpc("cdpbridge_wait", { ...opts, tabId, selector });
        },
        text(opts = {}) {
          return rpc("cdpbridge_get_text", { ...opts, tabId, selector });
        },
        uploadFiles(files) {
          return rpc("cdpbridge_file_upload", {
            tabId,
            target: selector,
            files: Array.isArray(files) ? files : [files],
          });
        },
      };
    }

    function makeTabHandle(tabId) {
      return {
        get id() {
          return tabId;
        },
        readPage(opts = {}) {
          return rpc("cdpbridge_read_page", { ...opts, tabId });
        },
        find(query, opts = {}) {
          return rpc("cdpbridge_find", { ...opts, tabId, query });
        },
        click(target, opts = {}) {
          const payload =
            typeof target === "string" ? { ...opts, target } : { ...opts, ...(target || {}) };
          return rpc("cdpbridge_click", { ...payload, tabId });
        },
        formInput(target, value) {
          return rpc("cdpbridge_form_input", { tabId, target, value });
        },
        uploadFiles(target, files) {
          return rpc("cdpbridge_file_upload", {
            tabId,
            target,
            files: Array.isArray(files) ? files : [files],
          });
        },
        type(text, opts = {}) {
          return rpc("cdpbridge_type", { ...opts, tabId, text });
        },
        key(key, opts = {}) {
          return rpc("cdpbridge_key", { ...opts, tabId, key });
        },
        scroll(opts = {}) {
          return rpc("cdpbridge_scroll", { ...opts, tabId });
        },
        hover(target, opts = {}) {
          const payload =
            typeof target === "string" ? { ...opts, target } : { ...opts, ...(target || {}) };
          return rpc("cdpbridge_hover", { ...payload, tabId });
        },
        navigate(url, opts = {}) {
          return rpc("cdpbridge_navigate", { ...opts, tabId, url });
        },
        screenshot(opts = {}) {
          return rpc("cdpbridge_screenshot", { ...opts, tabId });
        },
        getText(opts = {}) {
          return rpc("cdpbridge_get_text", { ...opts, tabId });
        },
        wait(opts = {}) {
          return rpc("cdpbridge_wait", { ...opts, tabId });
        },
        eval(code, worldOrOpts = "ISOLATED") {
          const world =
            typeof worldOrOpts === "string"
              ? worldOrOpts
              : worldOrOpts &&
                  typeof worldOrOpts === "object" &&
                  typeof worldOrOpts.world === "string"
                ? worldOrOpts.world
                : "ISOLATED";
          return rpc("cdpbridge_page_eval", { tabId, code, world });
        },
        diagnostics(action, opts = {}) {
          return rpc("cdpbridge_diagnostics", { ...opts, tabId, action });
        },
        emulate(opts = {}) {
          return rpc("cdpbridge_emulate", { ...opts, tabId });
        },
        cdp(method, params = {}) {
          return rpc("cdpbridge_cdp", { tabId, method, params });
        },
        locator(selector) {
          return makeLocator(tabId, selector);
        },
      };
    }

    const browser = {
      tabs(action = "list", opts = {}) {
        return rpc("cdpbridge_tabs", { ...opts, action });
      },
      listTabs() {
        return rpc("cdpbridge_tabs", { action: "list" });
      },
      newTab(url, optsOrActive = undefined) {
        const opts =
          typeof optsOrActive === "object" && optsOrActive !== null
            ? { ...optsOrActive }
            : typeof optsOrActive === "boolean"
              ? { active: optsOrActive }
              : {};
        if (opts.groupId == null && !opts.groupTitle && !opts.newGroup && sessionGroupId != null) {
          opts.groupId = sessionGroupId;
        }
        return rpc("cdpbridge_tabs", { action: "create", url, ...opts }).then((res) => {
          if (res?.groupId != null) sessionGroupId = res.groupId;
          return res;
        });
      },
      closeTab(tabIdOrIds) {
        if (Array.isArray(tabIdOrIds)) {
          return rpc("cdpbridge_tabs", { action: "close", tabIds: tabIdOrIds });
        }
        return rpc("cdpbridge_tabs", { action: "close", tabId: tabIdOrIds });
      },
      closeTabs(tabIds) {
        return rpc("cdpbridge_tabs", { action: "close", tabIds });
      },
      activateTab(tabId) {
        return rpc("cdpbridge_tabs", { action: "activate", tabId });
      },
      groupTabs(tabIds, groupTitle, groupColor, opts = {}) {
        return rpc("cdpbridge_tabs", { action: "group", tabIds, groupTitle, groupColor, ...opts }).then(
          (res) => {
            if (res?.groupId != null) sessionGroupId = res.groupId;
            return res;
          }
        );
      },
      renameGroup(groupId, groupTitle, groupColor, opts = {}) {
        return rpc("cdpbridge_tabs", { action: "group", groupId, groupTitle, groupColor, ...opts });
      },
      ungroupTabs(opts = {}) {
        return rpc("cdpbridge_tabs", { action: "ungroup", ...opts }).then(async (res) => {
          if (sessionGroupId != null) {
            if (
              opts.groupId === sessionGroupId ||
              (opts.groupId != null && Number(opts.groupId) === sessionGroupId)
            ) {
              sessionGroupId = null;
            } else {
              const listRes = await rpc("cdpbridge_tabs", { action: "list" }).catch(() => null);
              if (listRes && Array.isArray(listRes.tabs)) {
                const remaining = listRes.tabs.filter((t) => t.groupId === sessionGroupId);
                if (remaining.length === 0) {
                  sessionGroupId = null;
                }
              }
            }
          }
          return res;
        });
      },
      tab(tabId) {
        return makeTabHandle(tabId);
      },
      readPage(opts = {}) {
        return rpc("cdpbridge_read_page", opts);
      },
      find(query, opts = {}) {
        return rpc("cdpbridge_find", { ...opts, query });
      },
      click(opts = {}) {
        return rpc("cdpbridge_click", opts);
      },
      formInput(opts = {}) {
        return rpc("cdpbridge_form_input", opts);
      },
      fileUpload(opts = {}) {
        return rpc("cdpbridge_file_upload", opts);
      },
      type(opts = {}) {
        return rpc("cdpbridge_type", opts);
      },
      key(opts = {}) {
        return rpc("cdpbridge_key", opts);
      },
      scroll(opts = {}) {
        return rpc("cdpbridge_scroll", opts);
      },
      hover(opts = {}) {
        return rpc("cdpbridge_hover", opts);
      },
      navigate(opts = {}) {
        return rpc("cdpbridge_navigate", opts);
      },
      screenshot(opts = {}) {
        return rpc("cdpbridge_screenshot", opts);
      },
      getText(opts = {}) {
        return rpc("cdpbridge_get_text", opts);
      },
      wait(opts = {}) {
        return rpc("cdpbridge_wait", opts);
      },
      pageEval(opts = {}) {
        return rpc("cdpbridge_page_eval", opts);
      },
      diagnostics(opts = {}) {
        return rpc("cdpbridge_diagnostics", opts);
      },
      emulate(opts = {}) {
        return rpc("cdpbridge_emulate", opts);
      },
      cdp(opts = {}) {
        return rpc("cdpbridge_cdp", opts);
      },
    };

    function handleExec(msg) {
      const { reqId, code, defaultTabId } = msg;
      const run = async () => {
        const started = Date.now();
        const logs = [];
        const images = [];
        const sleep = (ms) => new Promise((r) => scopedSetTimeout(r, ms));
        const log = (...args) => {
          if (logs.length >= MAX_LOGS) logs.shift();
          logs.push(args.map(formatArg).join(" "));
        };
        const capturedConsole = makeCapturedConsole(log);
        const displayImage = (img) => {
          for (const entry of parseDisplayImage(img)) {
            if (images.length >= MAX_IMAGES) break;
            images.push(entry);
          }
        };

        try {
          const tab = makeTabHandle(defaultTabId);
          const fn = new AsyncFunction(
            "browser",
            "tab",
            "state",
            "sleep",
            "log",
            "displayImage",
            "console",
            "setTimeout",
            "clearTimeout",
            "setInterval",
            "clearInterval",
            code
          );
          activeExecReqId = reqId;
          const result = await fn(
            browser,
            tab,
            state,
            sleep,
            log,
            displayImage,
            capturedConsole,
            scopedSetTimeout,
            scopedClearTimeout,
            scopedSetInterval,
            scopedClearInterval
          );
          const payload = {
            type: "cdpbridge-repl:done",
            reqId,
            ok: true,
            result: sanitizeForPost(result),
            logs,
            images,
            elapsedMs: Date.now() - started,
          };
          try {
            hostPort.postMessage(payload);
          } catch (postErr) {
            safePost({
              type: "cdpbridge-repl:done",
              reqId,
              ok: false,
              error: `Failed to post result: ${postErr?.message || String(postErr)}`,
              logs,
              images,
              elapsedMs: Date.now() - started,
            });
          }
        } catch (err) {
          safePost({
            type: "cdpbridge-repl:done",
            reqId,
            ok: false,
            error: err && err.stack ? err.stack : String(err),
            logs,
            images,
            elapsedMs: Date.now() - started,
          });
        } finally {
          clearExecTimers(reqId);
          abortPendingRpc("Parent cdpbridge_js_eval execution ended");
          if (activeExecReqId === reqId) {
            activeExecReqId = null;
          }
        }
      };

      const next = execQueue.then(run, run);
      execQueue = next.catch(() => {});
      return next;
    }

    function abortPendingRpc(reason = "Kernel RPC aborted") {
      for (const [rpcId, p] of pendingRpc.entries()) {
        pendingRpc.delete(rpcId);
        p.reject(new Error(reason));
      }
    }

    function handlePortMessage(inner) {
      if (!inner || typeof inner !== "object") return;
      if (inner.type === "cdpbridge-repl:exec") {
        void handleExec(inner);
      } else if (inner.type === "cdpbridge-repl:rpc-result") {
        const p = pendingRpc.get(inner.rpcId);
        if (!p) return;
        pendingRpc.delete(inner.rpcId);
        if (inner.ok) p.resolve(inner.result);
        else p.reject(new Error(inner.error || "RPC failed"));
      } else if (inner.type === "cdpbridge-repl:rpc-abort") {
        abortPendingRpc(inner.reason || "Kernel RPC aborted");
      }
    }

    function attachPort(port) {
      hostPort = port;
    }

    return {
      attachPort,
      handlePortMessage,
      exec: handleExec,
      abortPendingRpc,
      getSessionGroupId: () => sessionGroupId,
      setTimeout: scopedSetTimeout,
      clearTimeout: scopedClearTimeout,
      setInterval: scopedSetInterval,
      clearInterval: scopedClearInterval,
      state,
      browser,
      makeTabHandle,
      makeLocator,
    };
  }

  if (
    typeof self !== "undefined" &&
    typeof WorkerGlobalScope !== "undefined" &&
    self instanceof WorkerGlobalScope
  ) {
    const runtime = createKernelRuntime();
    self.setTimeout = runtime.setTimeout;
    self.clearTimeout = runtime.clearTimeout;
    self.setInterval = runtime.setInterval;
    self.clearInterval = runtime.clearInterval;
    self.addEventListener("unhandledrejection", (event) => {
      if (event?.reason?.message === "Parent cdpbridge_js_eval execution ended") {
        event.preventDefault?.();
      }
    });
    self.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "cdpbridge-repl:worker-port" && event.ports?.[0]) {
        const port = event.ports[0];
        runtime.attachPort(port);
        port.onmessage = (e) => {
          runtime.handlePortMessage(e.data);
        };
      }
    });
  }

  globalThis.__cdpbridgeKernelWorkerTest = {
    MAX_LOGS,
    MAX_IMAGES,
    sanitizeForPost,
    parseDisplayImage,
    formatArg,
    makeCapturedConsole,
    createKernelRuntime,
  };
})();
