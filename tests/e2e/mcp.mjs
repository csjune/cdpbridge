import { createInterface } from "node:readline";

// Talk to the actual bridge over newline-delimited MCP stdio. Keep multiple calls
// in flight: e.g. a stop click must reach the browser while cdpbridge_wait is running.
export function connectMcp(child) {
  const pending = new Map();
  let nextId = 0;
  let failure;

  function fail(error) {
    failure = error;
    for (const entry of pending.values()) entry.reject(error);
  }
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.on("exit", (code, signal) => fail(new Error(`MCP exited: ${signal ?? code}`)));
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const { id, error, result } = JSON.parse(line);
      const entry = pending.get(id);
      if (error) entry?.reject(new Error(error.message));
      else entry?.resolve(result);
    } catch (err) {
      fail(err);
    }
  });

  function send(method, params, id) {
    if (failure) throw failure;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  }

  function request(method, params) {
    if (failure) throw failure;
    const id = ++nextId;
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new Error(`MCP timeout: ${params.name ?? method}`)), 12_000);
    pending.set(id, { resolve, reject });
    const cleanup = () => {
      clearTimeout(timer);
      pending.delete(id);
    };
    promise.then(cleanup, cleanup);
    send(method, params, id);
    return { id, promise };
  }

  function start(name, args) {
    const { id, promise } = request("tools/call", { name, arguments: args });
    const result = promise.then(({ isError, content }) => {
      if (isError) throw new Error(content[0].text);
      const meta = JSON.parse(content[0].text);
      if (content[1]?.type === "text") meta.body = content[1].text;
      return meta;
    });
    // A stop can reject the original tool before the mouse release RPC returns.
    result.catch(() => {});
    return {
      result,
      cancel() {
        const entry = pending.get(id);
        if (!entry) throw new Error(`${name} already finished before cancellation`);
        send("notifications/cancelled", { requestId: id, reason: "E2E cancellation" });
        // MCP cancellation has no reply. Tests verify its effects in the renderer.
        entry.reject(new Error(`Cancelled ${name}`));
      },
    };
  }

  const call = (name, args) => start(name, args).result;
  return {
    async initialize() {
      await request("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "cdpbridge-e2e", version: "1" },
      }).promise;
      send("notifications/initialized", {});
    },
    start,
    call,
    tabs: async () => (await call("cdpbridge_tabs", { action: "list" })).tabs,
    page: async (tabId, code) => (await call("cdpbridge_page_eval", { tabId, world: "MAIN", code })).value,
    cdp: (tabId, method, params) => call("cdpbridge_cdp", { tabId, method, params }),
  };
}
