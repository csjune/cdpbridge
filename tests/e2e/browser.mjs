import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serveFixtures, until } from "./fixture.mjs";
import { connectMcp } from "./mcp.mjs";
import { holdReply, recordMute, recordOverlay } from "./probes.mjs";

const project = resolve(import.meta.dirname, "../..");
const extension = join(project, "extension");
const extensionId = "liginbgdpecmjdockkkjlplmphllhkea";
const { version } = JSON.parse(readFileSync(join(extension, "manifest.json"), "utf8"));

export function buildBridge() {
  // Cargo reports the actual path even with a non-default target directory.
  const args = ["build", "--release", "--locked", "--message-format=json-render-diagnostics"];
  const output = execFileSync("cargo", args, {
    cwd: join(project, "bridge"),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const artifact = output.trim().split("\n")
    .map((line) => JSON.parse(line))
    .find((item) => item.executable && item.target.name === "cdpbridge");
  assert.ok(artifact, "Cargo did not produce the bridge executable");
  return artifact.executable;
}

function prepare(root, bridge, origin, delay, blockedDomains) {
  const profile = join(root, "profile");
  const config = join(root, "config");
  const env = {
    ...process.env,
    HOME: root,
    TMPDIR: root, // includes Chromium's out-of-profile singleton socket directory
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: join(root, "cache"),
    CDPBRIDGE_SOCKET: join(root, "bridge.sock"),
  };
  for (const dir of [profile, join(config, "chromium"), join(config, "net.imput.helium")]) {
    const hosts = join(dir, "NativeMessagingHosts");
    mkdirSync(hosts, { recursive: true });
    writeFileSync(join(hosts, "com.cdpbridge.host.json"), JSON.stringify({
      name: "com.cdpbridge.host", description: "CdpBridge E2E", type: "stdio", path: bridge,
      allowed_origins: [`chrome-extension://${extensionId}/`],
    }));
  }

  const observer = join(root, "observer");
  mkdirSync(observer);
  const matches = ["http://127.0.0.1/*"];
  writeFileSync(join(observer, "manifest.json"), JSON.stringify({
    manifest_version: 3, name: "Local E2E observer", version: "1.0",
    permissions: ["tabs"], host_permissions: matches,
    background: { service_worker: "worker.js" },
    content_scripts: [{ matches, js: ["overlay.js"], run_at: "document_start" }],
  }));
  writeFileSync(join(observer, "worker.js"), `(${recordMute})(${JSON.stringify(origin)});`);
  writeFileSync(join(observer, "overlay.js"), `(${recordOverlay})(${JSON.stringify(origin)});`);

  let source = extension;
  if (delay || blockedDomains) {
    source = join(root, "instrumented");
    cpSync(extension, source, { recursive: true });
    const entry = join(source, "background/service-worker.js");
    let prefix = "";
    if (delay) {
      prefix += `(${holdReply})(${JSON.stringify(origin)}, ${JSON.stringify(delay)});\n`;
    }
    if (blockedDomains) {
      prefix += `chrome.storage.local.set({ blockedDomains: ${JSON.stringify(blockedDomains)} });\n`;
    }
    writeFileSync(entry, prefix + readFileSync(entry, "utf8"));
  }
  return { env, profile, extensions: `${source},${observer}` };
}

async function terminate(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 2500);
  await exit.finally(() => clearTimeout(timer));
}

// A fresh sandbox per test prevents a failed stop, a leftover kernel or an
// attached debugger from turning the next scenario into a false positive.
export async function launch(t, bridge, { page = "/initial", delay, blockedDomains } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cdpbridge-e2e-"));
  let browser, child, fixture;
  let log = "";
  function capture(chunk) {
    log = (log + chunk).slice(-3000);
  }
  let cleanup;
  async function dispose() {
    fixture?.close();
    try {
      await Promise.all([terminate(child), terminate(browser)]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  const close = () => (cleanup ??= dispose());
  const interrupt = () => close().finally(() => process.exit(1));
  process.once("SIGTERM", interrupt);
  process.once("SIGINT", interrupt);
  t.after(async () => {
    await close();
    process.off("SIGTERM", interrupt);
    process.off("SIGINT", interrupt);
    if (t.error) {
      if (fixture) t.diagnostic(`Observed: ${fixture.events.map((e) => e.name).join(", ")}`);
      if (log) t.diagnostic(log);
    }
  });

  fixture = await serveFixtures(page);
  const { origin } = fixture;
  const { env, profile, extensions } = prepare(root, bridge, origin, delay, blockedDomains);
  browser = spawn(process.env.CDPBRIDGE_E2E_BROWSER || "helium", [
    "--headless=new", "--window-size=1200,850", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-sync", "--disable-component-update",
    "--disable-default-apps", "--password-store=basic", "--disk-cache-size=16777216",
    `--user-data-dir=${profile}`, `--load-extension=${extensions}`,
    `--disable-extensions-except=${extensions}`, origin + "/warmup",
  ], { env, cwd: root, stdio: ["ignore", "ignore", "pipe"] });
  browser.stderr.on("data", capture);
  await once(browser, "spawn");
  child = spawn(bridge, ["mcp"], { env, cwd: root, stdio: "pipe" });
  child.stderr.on("data", capture);
  const mcp = connectMcp(child);
  await mcp.initialize();
  const host = await until("isolated Helium native host", async () => {
    if (browser.exitCode !== null || browser.signalCode) throw new Error(`Helium exited: ${log}`);
    const { browsers } = await mcp.call("cdpbridge_tabs", { action: "browsers" });
    return browsers.find((b) => b.extensionId);
  }, 10_000);
  assert.equal(host.socketPath, env.CDPBRIDGE_SOCKET);
  assert.equal(host.parentPid, browser.pid, "native host must belong to this browser");
  assert.equal(host.extensionId, extensionId);
  assert.equal(host.codeVersion, version);
  assert.equal(host.extensionVersion, version);
  await fixture.wait("fixture-requested", 0, 10_000);
  const current = await until("local startup tab", async () =>
    (await mcp.tabs()).find((tab) => tab.active && tab.url === origin + page)
  );
  async function open(path) {
    const { tab } = await mcp.call("cdpbridge_tabs", { action: "create", url: origin + path, active: false });
    assert.equal(tab.active, false);
    return tab.id;
  }
  return { ...fixture, ...mcp, open, tabId: current.id };
}
