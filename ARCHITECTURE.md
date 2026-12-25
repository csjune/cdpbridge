# CdpBridge Architecture & Execution Flow

[English](ARCHITECTURE.md) | [한국어](ARCHITECTURE.ko.md)

> Baseline version: **Extension `v0.4.0`** / **Rust Bridge `v0.4.0`** (Rust Edition 2024 · Linux / macOS / Windows)

`cdpbridge` is a hybrid browser-control system that connects a **single-binary Rust bridge** and a **Chrome MV3 extension** directly in 1 hop—without an external Node.js server or a double WebSocket relay. On tab creation and control entry, it immediately attaches CDP with **`Emulation.setFocusEmulationEnabled(true)`** and **`autoDiscardable: false`** so collapsed background tabs stay live without freezing. Reads, element search, and standard form inputs run through the pre-injected **`dom-engine`**, input/upload/screenshots/diagnostics (`network_body`)/emulation (`cdpbridge_emulate`) run via **Thin-CDP**, and multi-step flows batch inside a **persistent sandbox REPL**.

---

## 1. Process Topology & Module Architecture

```mermaid
flowchart TB
  CLIENT["MCP Client (AI Agent / CLI)"]

  subgraph RUST["Single Rust Binary (cdpbridge, Edition 2024 · Linux/macOS/Windows)"]
    MCP["mcp_server.rs\n(JSON-RPC stdio · 2.5s host cache · upload path pre-validation)"]
    REG["registry.rs + ipc.rs\n(Unix Socket / Windows Named Pipe parallel scan · browserId routing)"]
    NH1["native_host.rs #1\n(Chrome instance A)"]
    NH2["native_host.rs #2\n(Brave / profile B)"]
    MCP --> REG
    REG -->|"Local IPC #1"| NH1
    REG -.->|"Local IPC #2 (parallel)"| NH2
  end

  subgraph SW["Chrome MV3 Service Worker (extension/background/)"]
    NC["NativeClient\n(chunk reassembly · per-request AbortController)"]
    TOOLS["tools.js (19 handlers)\n+ domain-guard.js (sensitive domain blocklist) + OperationRunner"]
    DOMB["DomBridge + FuzzyFind\n(pre-injected DOM RPC · instant dialog/frozen detection)"]
    CDP["CdpManager + cdp/*\n(eager live attach · focus/non-discardable · emulation · 180s idle detach)"]
    WAIT["WaitEngine\n(250ms nav classification · MutationObserver · hash SPA)"]
    UX["TabGroupManager / OverlayClient / ForeignFrameGuard\n(task groups · ping-free overlay · foreign extension iframe blocker)"]
    KB["KernelBridge\n(Offscreen port · execController · kernel:abort)"]

    NC --> TOOLS
    TOOLS --> DOMB
    TOOLS --> CDP
    TOOLS --> WAIT
    TOOLS --> UX
    TOOLS --> KB
  end

  subgraph KERNEL["Offscreen & MV3 Sandbox"]
    OFF["offscreen.js\n(session pool · deadlineAt queue · OffscreenCanvas resize)"]
    WK["sandbox-worker.js\n(persistent Blob Worker · state · tab/browser SDK)"]
    OFF <-->|"MessageChannel"| WK
  end

  subgraph PAGE["Target Web Page (Tab / Frames)"]
    CS_DOM["dom-engine / a11y / selectors / shared\n(document_start · WeakRef ref_N · Shadow DOM)"]
    CS_UX["visual-overlay + extension-frame-blocker\n(on-demand controlled-tab injection · closed Shadow DOM)"]
    BLINK["Blink / V8 Engine\n(CDP 1.3 Target)"]
  end

  CLIENT <-->|"MCP JSON-RPC 2.0 (stdio)"| MCP
  NH1 <-->|"Native Messaging\n(4B LE · >700KB auto-chunking)"| NC
  KB <-->|"chrome.runtime.Port"| OFF
  WK -.->|"Internal tool RPC"| KB
  DOMB <-->|"executeScript (Zero-CDP)"| CS_DOM
  UX <-->|"sendMessage(frameId:0) / executeScript"| CS_UX
  CDP <-->|"chrome.debugger (CDP 1.3)"| BLINK
```

### Layer Responsibilities

| Layer | Key Modules | Transport | Core Responsibilities |
| --- | --- | --- | --- |
| **1. MCP Client** | AI Agent / CLI | Line-delimited JSON-RPC 2.0 (`stdio`) | Invokes 19 tools, routes across browsers in parallel via `browser`, sends `notifications/cancelled` |
| **2. Single Rust Bridge** | `mcp_server.rs`, `registry.rs`, `ipc.rs`, `native_host.rs`, `protocol.rs`, `tools.rs`, `install.rs` | `stdio` ↔ Unix Socket (Linux/macOS) / Owner-ACL Named Pipe (Windows) ↔ Native Messaging (`4B LE`) | Cross-platform IPC, parent-browser detection (`/proc` / `libproc` / `Toolhelp32`), installer (JSON + Windows HKCU Registry), host discovery (2.5s TTL cache), >700KB auto-chunking, local upload file validation, `cancel` propagation on client EOF/timeout |
| **3. MV3 Service Worker** | `service-worker.js`, `native-client.js`, `tools.js`, `shared/domain-guard.js`, `operation-runner.js`, `dom-bridge.js`, `cdp-manager.js`, `wait-engine.js`, `tab-group-manager.js`, `overlay-client.js`, `foreign-frame-guard.js`, `kernel-bridge.js` | Chrome Extension APIs, `chrome.debugger` (CDP 1.3), `chrome.runtime.Port` | Routes all 19 tools, enforces user-configured sensitive domain blocklist (immediate detach on redirects), propagates per-request `AbortController` cancellations, eagerly wakes collapsed tab groups (`ensureTabLive` + `autoDiscardable: false`), captures initial-load console/network/dialogs, handles `cdpbridge_emulate` and 180s idle detach |
| **4. Offscreen & Sandbox** | `offscreen.js`, `sandbox-host.js`, `sandbox-worker.js`, `popup.js` | `chrome.runtime.Port` ↔ `MessageChannel` ↔ Blob Web Worker | Persistent REPL sessions per `scopeId` (retains `state`), expires stale queued runs via `deadlineAt`, adaptive screenshot resizing via `OffscreenCanvas` |
| **5. Target Web Page** | `dom-{shared,a11y,selectors,engine}.js`, `visual-overlay.js`, `extension-frame-blocker.js` | `document_start` (`all_frames`) / on-demand injection on controlled tabs | Zero-CDP AX/DOM tree snapshots, compact `diff`, React/Vue form input, file-input preparation, closed Shadow DOM status overlay, preemptive foreign extension iframe neutralization |

---

## 2. Execution Paths by Tool Category

Depending on tool requirements, requests branch across three execution paths—**Fast DOM**, **Thin-CDP**, and **Local File Upload**—to minimize unnecessary `chrome.debugger` work and round-trip latency.

```mermaid
flowchart LR
  REQ["MCP Tool Call"] --> PRE{"cdpbridge_file_upload?"}
  PRE -->|"Yes"| F1["mcp_server pre-validation\n(~/ expand · canonicalize · File::open)"] --> CACHE
  PRE -->|"No"| CACHE{"Host Cache\n(2.5s TTL · generation guard)"}

  CACHE -->|"Hit (single immediate connect)"| NH["native_host → SW"]
  CACHE -->|"Miss / stale connect failure"| PROBE["__bridge_status\nparallel probe & refresh"] --> NH

  NH --> OR["OperationRunner\n(tab-group busy ∥ ping-free overlay in parallel)"]

  OR -->|"Read / search / standard forms\n(read_page / find / form_input / get_text / wait)"| Z1["ensureTabLive (thaw frozen · Zero-CDP fallback on DevTools)\n→ DomBridge → dom-engine (instant dialog detection)"]

  OR -->|"Click / key / screenshot / emulate\n(click / key / type / hover / screenshot / emulate)"| C1["ensureTabLive (0ms warm fast-path) → dom-selectors coords"]
  C1 --> C2["CdpManager CDP execution\n(focus emulation · auto-mute · non-discardable · emulation)"]
  C2 --> C3["CDP input / capture / diagnostics\n→ WaitEngine 250ms nav check"]

  OR -->|"Local file upload\n(cdpbridge_file_upload / tab.uploadFiles)"| F2["If unvalidated / REPL path:\nnative_host validate_upload_paths RPC"]
  F2 --> F3["dom-engine prepareFileInput\n(hidden input · own ShadowRoot · label unwrap)"]
  F3 --> F4["CDP DOM.setFileInputFiles\n(same-origin iframe #hash candidate scan)\n→ finally cleanup marker & objectId"]
```

### Path Optimizations

1. **Fast DOM Path (`cdpbridge_read_page`, `cdpbridge_find`, `cdpbridge_form_input`, `cdpbridge_get_text`, `cdpbridge_wait`)**
   - On entry, `ensureTabLiveBestEffort` acquires `chrome.debugger` + `Emulation.setFocusEmulationEnabled(true)` + `autoDiscardable: false` to thaw collapsed or frozen tabs (`Visibility::VISIBLE`), then invokes the pre-injected `__cdpbridgeDomEngine` (`document_start`, all frames) via `chrome.scripting.executeScript`. Warm tabs take a 0ms fast path; tabs with DevTools already attached or Chrome Web Store pages automatically fall back to Zero-CDP.
   - `DomBridge` and `WaitEngine` share `dialogGuard` to detect open JS `alert`/`confirm`/`prompt` dialogs before or during execution instead of stalling for 20s, and `cdpbridge_read_page` immediately returns a synthetic dialog summary.
   - Under `filter="interactive"`, non-interactive nodes skip `getBoundingClientRect`; `collectFindNodes` prunes empty non-interactive layout wrappers and hidden (`display: none`, `aria-hidden="true"`) subtrees. Hidden leaf nodes and `<svg>` elements without `<foreignObject>` skip `queryAllDeep` in O(1), while preserving `<input type="file">` inside hidden wrappers (including the root's own `ShadowRoot`). `innerText`, per-pass `label[for]` maps (`buildLabelForMap`), and `WeakMap`-backed `containerContext` are cached and shared per pass.
   - Standard CSS selectors (`resolveTarget`, `extractText`, `queryWait`) share `matchSelectorPreferVisible`, skipping full Shadow DOM scans when a visible Light DOM match exists. `cdpbridge_read_page(diff=true)` propagates `diff: true` to child iframes and omits unchanged `[No changes...]` chunks.

2. **Thin-CDP, Diagnostics & Emulation Path (`cdpbridge_tabs(create)`, `cdpbridge_click`, `cdpbridge_type`, `cdpbridge_key`, `cdpbridge_hover`, `cdpbridge_scroll`, `cdpbridge_navigate`, `cdpbridge_screenshot`, `cdpbridge_page_eval`, `cdpbridge_diagnostics`, `cdpbridge_emulate`, `cdpbridge_cdp`)**
   - When opening a web URL, `cdpbridge_tabs(action="create")` first opens `about:blank`, immediately runs `ensureTabLive` (`Emulation.setFocusEmulationEnabled(true)` → enable CDP domains → `autoDiscardable: false` + temporary background mute), then navigates to the target URL and collapses the group (`collapsed: true` by default). Console logs, network traffic, initial JS dialogs, and foreign-frame guards are captured from byte 0 while SPA hydration, `rAF`, and `MutationObserver` run at foreground speed.
   - `cdpbridge_diagnostics` automatically attaches CDP when reading `console`, `network`, or `dialog_status`, and `action="network_body"` (`Network.getResponseBody`) retrieves full XHR/fetch response bodies.
   - `cdpbridge_emulate` manages per-tab viewport/mobile overrides (`Emulation.setDeviceMetricsOverride`), color scheme / `reducedMotion` / media (`setEmulatedMedia`), geolocation, timezone, locale, User-Agent, offline/network presets (`slow-3g`/`fast-3g`/`4g`), URL blocking (`setBlockedURLs`), extra HTTP headers (`setExtraHTTPHeaders`), and `reset: true`.
   - Element coordinates are resolved in pre-injected `dom-selectors`, sending only the final input/capture commands over CDP 1.3. For child iframes, the frame's position is measured directly via `window.frameElement` in the target `frameId`. For inaccessible cross-origin iframes, coordinate translation is allowed only when the target's final URL is unique across sibling frames and matches a single `iframe.src`; duplicates or mismatches abort input.
   - `CdpManager.ensureTabLive`/`attach` skips `chrome.debugger.getTargets()` and redundant domain setup on warm tabs (`#clearLocalAttachState` clears all per-tab state atomically on silent detach). `ForeignFrameGuard.ensureForTab` caches confirmed active tabs in `guardedTabs`, and `cdpbridge_screenshot` uses `deferOverlay: true` to avoid hide/show overlay ping-pong.
   - `OperationRunner.withTabVisuals` leaves existing user tabs untouched, applies `tabGroupManager.beginBusy` only to managed groups (sharing tab/group hints), runs `overlayClient.setState` in parallel via `Promise.all`, and races setup against `stopPromise` for immediate cancellation. `OverlayClient` sends messages directly to `frameId: 0` via `#sendWithLazyInject` without a preceding `CDPBRIDGE_OVERLAY_PING` (injecting only on miss) and dispatches compensating `active: false` messages if cancelled mid-activation.
   - During clicks, `visual-overlay.js` `moveCursorTo` handles floating-pill avoidance (`dodgePillIfNeeded`) within the same message, and `offscreen.js` `resizeImage` reuses same-size canvases and checks `Blob.size` before Base64 encoding.

3. **Local File Upload Path (`cdpbridge_file_upload` / `tab.uploadFiles`)**
   - Direct `cdpbridge_file_upload` calls are validated in `mcp_server.rs` before IPC; `cdpbridge_js_eval` calls (`tab.uploadFiles` / `browser.fileUpload`) invoke `native_host.rs` `validate_upload_paths` RPC. Both run shared `protocol::validate_local_upload_files` inside `tokio::task::spawn_blocking`: `~/` expansion (blocking `~//...` root escape) → `canonicalize` → regular-file check → `File::open` readability verification.
   - `dom-engine.js` `prepareFileInput` locates hidden `<input type="file">`, `<label>`, or single-input wrappers (including the element's own `ShadowRoot`, preferring enabled inputs) without visibility restrictions, checks `multiple`, and attaches a temporary `data-cdpbridge-file-upload` marker.
   - `tools.js` resolves the input in the main frame or a same-origin child iframe (`f<frameId>_ref_N`, iterating `url` + `urlFragment` and duplicate-URL candidates) via `Runtime.evaluate` (falling back to `DOM.performSearch` for closed Shadow DOM) → `DOM.describeNode` → `DOM.setFileInputFiles`, without triggering an OS file picker. In `finally`, cleanup runs only when `attachedTabs.has(tabId)` (`sendOnce(1500ms)` + `clearFileInputMarker(2000ms)`) so detached tabs are never re-attached.

---

## 3. Single-Turn Sandbox REPL & End-to-End Cancellation

```mermaid
sequenceDiagram
  autonumber
  participant Agent as MCP Client
  participant Bridge as Rust Bridge (mcp_server + native_host)
  participant SW as Service Worker (NativeClient + KernelBridge)
  participant Kernel as Offscreen + Sandbox REPL Worker
  participant Tab as Target Tab (DOM / CDP)

  Note over Agent,Tab: A. cdpbridge_js_eval single-turn multi-step batch
  Agent->>Bridge: cdpbridge_js_eval(scopeId, code, timeoutMs)
  Bridge->>SW: Forward Native Messaging request
  SW->>SW: Create KernelBridge child execController & compute deadlineAt
  SW->>Kernel: kernel:exec(reqId, code, deadlineAt)
  loop N steps in 1 turn (no LLM round-trips)
    Kernel->>SW: kernel:rpc(execReqId, tab.click / readPage / uploadFiles)
    SW->>Tab: Execute Fast DOM or Thin-CDP (with execController.signal)
    Tab-->>SW: Step result
    SW-->>Kernel: kernel:rpc-result
  end
  Kernel-->>SW: kernel:exec-done(result, logs, images)
  SW->>SW: execController.abort() cancels any floating child RPCs
  SW-->>Bridge: Response (auto-chunked if >700KB)
  Bridge-->>Agent: Return text + image blocks in one response

  Note over Agent,Tab: B. Cancellation / client disconnect / user stop propagation
  Agent-xBridge: notifications/cancelled (or socket EOF / timeout)
  Bridge->>SW: { type: "cancel", id, reason }
  SW->>SW: NativeClient AbortController.abort() suppresses late replies
  SW->>Kernel: kernel:abort(reqId, scopeId)
  Note right of Kernel: Reject immediately if initializing\nDrop without reset if queued\nTerminate worker iframe if running
  SW->>Tab: Abort active WaitEngine / Screencast / child RPCs
```

- **Escaped-timer & floating-RPC isolation**: `sandbox-worker.js` tracks `setTimeout`, `setInterval`, and `sleep` per execution `reqId`, clearing timers and rejecting unresolved `pendingRpc` calls in `finally` while ignoring callbacks where `ownerReqId !== activeExecReqId`. `KernelBridge` rejects any RPC without an active `execReqId` so leftover timers or promises from prior scripts cannot poison or hang subsequent turns.
- **Client crash & cancellation propagation**: `mcp_server.rs` watches stdout pipe peer closure (via `AsyncFd` on Unix) to immediately abort in-flight tasks and propagate `{ type: "cancel" }` through `native_host.rs` to Chrome. `OperationRunner` separates user-initiated stop (`stoppedByBrowser`) from external cancellation (`abortedBySignal`) and races setup against `stopPromise`, hiding the overlay immediately on completion or cancellation (or restoring the outer label for nested ops). When `tabId` is omitted in `cdpbridge_js_eval`, no overlay or guard is attached to the active tab upfront; as soon as a child tool binds a tab via `bindTab`, it is synchronously registered in the execution scope so a stop cancels the entire batch even before the first RPC finishes.
- **User browser stop (`CDPBRIDGE_USER_STOP` / `canceled_by_user`)**: Clicking the overlay's Stop button or dismissing Chrome's debugger banner triggers `service-worker.js` inside an `OperationRunner.beginStop`–`endStop` window, running `cdp.detach` (with parallel guard disarm and overlay hide), `TabGroupManager.resetBusy`, and `KernelBridge.resetForTab` (synchronously aborting `execController`) via `Promise.all` to block debugger re-attachment during reset.

---

## 4. Multi-Browser Routing & 2.5s Host Cache

```mermaid
flowchart LR
  subgraph INSTANCES["Running Browser Instances"]
    B1["Google Chrome\nchrome-3756-4119.sock"]
    B2["Brave Browser\nbrave-8120-9b20.sock"]
    B3["Chrome Profile 2\nchrome-9012-7c4a.sock"]
  end

  DIR["Local IPC Dir\n(XDG_RUNTIME_DIR / /tmp/cdpbridge-<uid> / LOCALAPPDATA)"]
  B1 --- DIR
  B2 --- DIR
  B3 --- DIR

  DIR -->|"cdpbridge_tabs(browsers/list)\nor cache miss: JoinSet parallel probe"| REG["registry.rs\n(peer UID / DACL check · stale cleanup · dedup)"]
  REG -->|"Store when started_at + generation match"| HC["HOST_CACHE\n(2.5s TTL per DiscoveryTarget)"]

  CALL["Tool Call"] --> HC
  HC -->|"Cache hit"| CONN{"connect_bridge_stream_once\n(single immediate connect)"}
  CONN -->|"Success"| RPC["Send tool RPC\n(invalidate cache on transport error)"]
  CONN -->|"Failure (exited/restarted)"| INV["invalidate_host_cache\n(generation++) → 1 fresh rescan"] --> REG
```

- **Per-instance isolation**: Each browser/profile `native_host` binds its own endpoint (`<browser>-<pid>-<rand4>.sock` on Linux/macOS, or an owner-ACL Named Pipe with a 160-bit random name and JSON descriptor on Windows), preventing collisions across browsers or profiles.
- **Fast failover & race protection**: Dead cached non-legacy endpoints fail immediately via `connect_bridge_stream_once` instead of waiting on backoff retries, triggering a fresh rescan in <5ms. `generation` and `started_at` guards prevent slower probes from overwriting newer cache entries.
- **Compact multi-browser tab listing**: `cdpbridge_tabs(action="list")` aggregates tabs across all connected browsers in parallel while omitting duplicate `tabs`/`tabGroups` arrays from each `browsers[i]` summary (retaining `tabCount`/`tabGroupCount`), cutting payload size by roughly 50%.

---

## 5. Background-First Control & Chrome Runtime Safeguards

`cdpbridge` defaults to **background tabs (`active: false`) inside collapsed tab groups (`collapsed: true`)** so automation does not interrupt active browsing, while using CDP `Emulation.setFocusEmulationEnabled(true)` and `autoDiscardable: false` to prevent Chromium's collapsed-group freezing, tab discarding, and background throttling.

| Area | Chrome Behavior / Constraint | Implementation |
| --- | --- | --- |
| **Collapsed tab-group freezing** | Chromium's `TabGroupsCollapseFreezing` freezes inactive tabs inside collapsed groups (`collapsed: true`) | `ensureTabLive` runs on `cdpbridge_tabs(create)`, `group(collapsed=true)`, and tool entry, enabling `Emulation.setFocusEmulationEnabled(true)` first to keep `WebContents` at `Visibility::VISIBLE` (`CannotFreezeReason::kVisible`) and thaw already-frozen tabs; sets `autoDiscardable: false` and restores it on detach |
| **Background rAF / timer throttling** | Tabs with `document.hidden === true` heavily throttle `rAF` and renderer `setTimeout` (≥1000ms) | `Emulation.setFocusEmulationEnabled(true)` keeps `document.hidden === false` so `MutationObserver` DOM quiet, `rAF`, and SPA hydration run normally; Zero-CDP fallbacks (e.g., when DevTools is open) retain `document.hidden`-aware fallback paths |
| **JS dialogs & frozen-tab hangs** | Open `alert`/`confirm`/`prompt` dialogs or frozen renderers can hang `executeScript`/CDP calls for 20–300s | Shared `dialogGuard` interrupts `DomBridge`/`WaitEngine` in 0ms and returns a synthetic dialog summary from `cdpbridge_read_page`; shared 2s `frozen`/`discarded` fast-fail (`nonRetryable`), 1.2s bounds on `OverlayClient`/`ForeignFrameGuard`, and parallel pre-validation + detach (`skipTabMessaging: true`) on `cdpbridge_tabs(close)` |
| **Foreign extensions & DevTools conflicts** | Injected `chrome-extension://` iframes force debugger detach; tabs with DevTools reject attach | `ForeignFrameGuard` activates dynamically on controlled tabs from initial navigation; 180s idle timeout auto-detaches CDP and restores mute/`autoDiscardable`; read/find/form tools fall back cleanly to Zero-CDP when DevTools or Chrome Web Store blocks attach |
| **MV3 Service Worker restarts** | In-memory caches (`mainFrameIds`, `initializedTabs`, `controlledTabs`) reset when Chrome suspends the SW | Reconstructs CDP domains via `chrome.debugger.getTargets()` + `initializedTabs`, persists `ForeignFrameGuard.controlledTabs`, `mutedByUsTabs`, `nonDiscardableByUsTabs`, and `managedGroups` in `chrome.storage.session`, and reconciles orphans on startup/watchdog |
| **Sensitive domain protection** | Risk of touching banking, password-manager, or cloud-console tabs in signed-in browsers | `shared/domain-guard.js` enforces user-defined rules (domain/subdomain, wildcards, `=exact`, path, port) across tab creation, navigation, tool calls, and child iframes, immediately detaching CDP on redirects or newly added popup rules |
| **Partial multi-browser uninstall** | Running `uninstall --browser brave` could otherwise delete shared MCP/Skill configuration | Preserves shared MCP config and `SKILL.md` whenever other browser manifests (or Windows registry keys) remain, removing them only when the last browser host is uninstalled |
