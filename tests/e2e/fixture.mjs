import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

export async function until(description, check, timeout = 5_000) {
  const end = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await sleep(20);
  } while (performance.now() < end);
  throw new Error(`Timed out waiting for ${description}`);
}

function frames(path, otherOrigin) {
  const origin = path === "/frames/same" ? "" : otherOrigin;
  const left = path === "/frames/unique" ? "/other" : "/widget";
  const right = path === "/frames/redirect" ? "/redirect" : "/widget";
  return `<!doctype html>
    <style>iframe { position:absolute; top:90px; width:300px; height:180px; border:3px solid; }</style>
    <iframe name="left" style="left:20px" src="${origin}${left}"></iframe>
    <iframe name="right" style="left:420px" src="${origin}${right}"></iframe>
    <script>
      window.hits = [];
      addEventListener('message', e => {
        if (e.data === 'pressed') hits.push(e.source === frames.left ? 'left' : 'right');
      });
      onload = () => document.querySelector('iframe').id = 'ready';
    </script>`;
}

// Probe *new* iframes. Checking via another MCP page operation would turn the
// guard back on and invalidate the observation. srcdoc avoids loading any URL.
function probeGuard() {
  let guarded = false;
  async function check() {
    const frame = document.createElement("iframe");
    frame.src = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/probe.html";
    frame.srcdoc = "probe";
    document.body.append(frame);
    await Promise.resolve(); // allow the guard's MutationObserver to run
    const blocked = frame.hasAttribute("data-cdpbridge-neutralized-ext") && frame.srcdoc === "";
    frame.remove();
    if (blocked !== guarded) {
      navigator.sendBeacon("/event", JSON.stringify({ name: blocked ? "guard-on" : "guard-off" }));
      if (!blocked) return;
      guarded = true;
    }
    setTimeout(check, 80);
  }
  check();
}

export async function serveFixtures(page) {
  const servers = [];
  const events = [];
  const holds = new Map();
  let otherOrigin;

  function handle(req, res) {
    const path = req.url;
    res.setHeader("Cache-Control", "no-store");
    // A new Helium profile can suspend subrequests during startup, then reload
    // every open tab. Let that happen on a disposable page, not mid-scenario.
    if (path === "/warmup") {
      res.setHeader("Content-Type", "text/html");
      return res.end(`<!doctype html><script>
        setTimeout(async () => {
          await fetch('/ping');
          location.replace(${JSON.stringify(page)});
        }, 450);
      </script>`);
    }
    if (path === "/ping") return res.writeHead(204).end();
    if (path === "/event" && req.method === "POST") {
      let body = "";
      req.setEncoding("utf8").on("data", (chunk) => {
        body += chunk;
        if (body.length > 4096) req.destroy();
      });
      req.on("end", () => {
        try {
          events.push(JSON.parse(body));
          res.writeHead(204).end();
        } catch {
          res.writeHead(400).end();
        }
      });
      return;
    }
    if (path.startsWith("/hold/")) {
      // A real browser API has finished. Keep its reply pending until the test
      // has triggered the competing action, rather than racing a fixed sleep.
      const key = path.slice(6);
      holds.set(key, res);
      events.push({ name: `held:${key}` });
      return;
    }
    if (path === page) events.push({ name: "fixture-requested" });
    if (path === "/redirect") return res.writeHead(302, { Location: "/widget" }).end();
    if (path === "/unexpected") events.push({ name: "unexpected-navigation" });
    if (path === "/api/data") {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.end(JSON.stringify({ source: "initial-load", ok: true, count: 42 }));
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (path.startsWith("/frames/")) return res.end(frames(path, otherOrigin));
    if (path === "/widget" || path === "/other") {
      return res.end(`<!doctype html><button style="position:absolute; left:32px; top:30px; width:120px; height:48px"
        onclick="this.textContent='clicked'; parent.postMessage('pressed', '*')"></button>
        <script>document.querySelector('button').textContent = window.name + ' target'</script>`);
    }
    if (path === "/collapsed-spa") {
      return res.end(`<!doctype html><title>Collapsed SPA</title>
        <div id="status">loading</div>
        <script>
          console.log("BOOT_SPA_READY");
          window.__bootVis = document.visibilityState;
          fetch("/api/data")
            .then((r) => r.json())
            .then((data) => {
              requestAnimationFrame(() => {
                const btn = document.createElement("button");
                btn.id = "hydrated";
                btn.textContent = "Hydrated:" + data.count + ":" + document.visibilityState;
                document.body.appendChild(btn);
                document.getElementById("status").textContent = "done";
              });
            });
        </script>`);
    }
    if (path === "/dialog") {
      return res.end(`<!doctype html><title>Dialog Test</title>
        <button id="ask" onclick="setTimeout(() => { window.__confirmed = confirm('Proceed with delete?'); }, 0)">Open Dialog</button>`);
    }
    if (path === "/emulate") {
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Emulate Test</title><div id="ready">Ready</div>`);
    }
    res.end(`<!doctype html><title>CdpBridge E2E</title><button id="ready">Target</button>
      ${path === "/guard" ? `<script>(${probeGuard})();</script>` : ""}`);
  }

  async function listen() {
    const server = createServer(handle);
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${server.address().port}`;
  }

  function close() {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
  }

  try {
    otherOrigin = await listen();
    const origin = await listen();
    return {
      origin, events, close,
      wait(name, after = 0, timeout) {
        return until(name, () => events.slice(after).find((event) => event.name === name), timeout);
      },
      release(key) {
        const res = holds.get(key);
        if (!res) throw new Error(`No pending reply: ${key}`);
        holds.delete(key);
        res.writeHead(204).end();
      },
    };
  } catch (err) {
    close();
    throw err;
  }
}
