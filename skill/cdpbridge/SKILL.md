---
name: cdpbridge
description: Fast live-Chrome control via CdpBridge (`cdpbridge` MCP). Prefer this over Playwright MCP for user-authenticated live browser tabs, non-freezing collapsed task groups, multi-step DOM scripting (`cdpbridge_js_eval`), fast AX snapshots (`cdpbridge_read_page`), local fuzzy search (`cdpbridge_find`), full diagnostics (`network_body`), and CDP emulation (`cdpbridge_emulate`).
---

# CdpBridge Usage Guide

When the `cdpbridge` MCP server is enabled, prefer it over Playwright MCP for faster, more reliable control of live Chromium-based browsers.

## 1. Core Principles (Speed & Token Efficiency)

0. **Multi-browser / multi-profile selection & parallel control**:
   - Multiple Chromium browsers (Chrome, Chrome Beta/Dev, Helium, Brave, Edge, Vivaldi, etc.) or multiple profiles may be open at the same time.
   - Call `cdpbridge_tabs(action="browsers")` or `cdpbridge_tabs(action="list")` first to discover connected instances with their `browserId` (e.g. `helium-a3f1`, `brave-9b20`) and `profileName`.
   - When 2 or more browsers/profiles are connected, pass the `browser` parameter (`browserId`, a unique browser slug, or the profile alias set in the popup) on every tool call to control multiple browsers/profiles **in parallel**. (Omit `browser` when only one browser is connected.)
1. **Isolate each task in its own tab group (required workflow)**:
   - When starting a new browser task, open the first tab with `cdpbridge_tabs(action="create", url=..., groupTitle="<short task name>")` using a descriptive task title (e.g. `"Flight Search"`, `"PR Review"`, `"Inbox Cleanup"`) rather than a generic name like `"CdpBridge"`.
   - By default, `cdpbridge_tabs(action="create")` opens tabs in the background (`active: false`) inside a collapsed tab group (`collapsed: true`). It attaches CDP on `about:blank` with `Emulation.setFocusEmulationEnabled(true)` and `autoDiscardable: false` before navigating, so collapsed tabs stay live without freezing and run SPA hydration, `requestAnimationFrame`, and initial console/network/dialog capture identically to foreground tabs. Pass `active: true` only when the user wants the tab focused, and `collapsed: false` (or `cdpbridge_tabs(action="group", groupId=..., collapsed=false/true)`) only when you want the group expanded.
   - Pass the returned `groupId` (or the same `groupTitle`) to `cdpbridge_tabs(action="create", url=..., groupId=...)` for sibling tabs in the same task so related tabs stay grouped together.
   - When working with an already-open user tab, leave its existing group state untouched unless the user explicitly asks to group or move it.
   - Always pass an explicit `tabId` or `tabIds` to `cdpbridge_tabs(action="close", ...)` (omitting them returns an error instead of falling back to the active tab).
   - Inside `cdpbridge_js_eval`, use `browser.newTab(url, { groupTitle: "..." })` or `browser.newTab(url, { groupId })`.
2. **Use `cdpbridge_read_page` with `filter="interactive"` by default**:
   - Calls the `document_start`-injected DOM engine (`dom-shared` / `dom-a11y` / `dom-selectors` / `dom-engine`) directly for millisecond responses. Automatically wakes collapsed/frozen tabs via CDP focus emulation and gracefully falls back to zero-CDP mode if DevTools is already attached.
   - If a blocking JS `alert`/`confirm`/`prompt` dialog is open, returns immediately with the `dialog` field instead of hanging until timeout.
   - Pass `diff: true` after a prior read to receive only `+` / `-` changes and save tokens.
3. **Use `cdpbridge_find` to locate controls and `cdpbridge_click` for direct clicks**:
   - `cdpbridge_find`: Local fuzzy matcher returns top 20 `ref_N` candidates in milliseconds with role synonyms (English & Korean) and 1-character typo tolerance.
   - `cdpbridge_click`: Supports `ref_N`, CSS selectors, `text=`, `role=`, `label=`, `placeholder=`, `xpath=`, or `(x, y)` coordinates.
4. **Use `cdpbridge_form_input` for forms and `cdpbridge_file_upload` for file inputs**:
   - `cdpbridge_form_input`: Updates `<input>`, `<textarea>`, `<select>`, `checkbox`, and `radio` elements without CDP using React/Vue-compatible native value setters plus `input`/`change` events (automatically falls back to CDP `Input.insertText` for `contenteditable`).
   - `cdpbridge_file_upload(target, files)`: Attaches local files directly via CDP `DOM.setFileInputFiles` without opening an OS file dialog, after verifying path existence, canonicalization, and read permissions in the Rust bridge. Supports hidden `<input type="file">`, `<label>` wrappers, dropzone containers, Shadow DOM, and same-origin child iframes (`f<frameId>_ref_N`; cross-origin OOPIFs are not supported). `tab.uploadFiles(target, files)` and `tab.locator(sel).uploadFiles(files)` inside `cdpbridge_js_eval` go through the same Rust path validation.
5. **Batch 2+ step flows, loops, and branching in a single `cdpbridge_js_eval` turn**:
   - Runs inside a sandboxed Blob Web Worker (`sandbox-worker.js`) with `browser`, `tab`, `tab.locator()`, `state`, `sleep`, `log`, `displayImage`, and `console` to complete multi-step clicks, form fills, waits, and scraping in one turn.
   - `state` persists across calls sharing the same `scopeId` (default `"default"`).
   - Supports both `tab.eval(code, "MAIN")` and `tab.eval(code, { world: "MAIN" })`.
6. **Wait strategy**:
   - `cdpbridge_click` and `cdpbridge_key` return immediately when no navigation starts within 250 ms, so extra sleeps are usually unnecessary.
   - Use `cdpbridge_wait(text=..., selector=..., quiet=true)` only when waiting for asynchronous rendering.
7. **Diagnostics & emulation (`cdpbridge_diagnostics`, `cdpbridge_emulate`)**:
   - Console logs, network requests, and JS dialogs are captured immediately from `cdpbridge_tabs(create)` and `cdpbridge_navigate`. Use a `requestId` from `cdpbridge_diagnostics(action="network")` with `cdpbridge_diagnostics(action="network_body", requestId=...)` to inspect XHR/fetch response bodies.
   - Use `cdpbridge_emulate` (or `tab.emulate(...)` in `cdpbridge_js_eval`) for per-tab viewport/mobile emulation, `colorScheme`, `reducedMotion`, `geolocation`, timezone/locale, `userAgent`, offline/`networkPreset` (`slow-3g`/`fast-3g`/`4g`), `blockedUrls`, and `extraHeaders`, and pass `reset: true` to restore defaults.

## 2. `cdpbridge_js_eval` Cheat Sheet

```js
// Fill form, submit, wait for results, extract text, and capture a screenshot in one turn
await tab.formInput('placeholder="Search"', "rust async");
await tab.click('button[type="submit"]');
await tab.wait({ selector: ".results" });
const text = await tab.getText({ selector: ".results", maxChars: 8000 });
const shot = await tab.screenshot({ maxWidth: 1024 });
displayImage(shot);
return { preview: text.text.slice(0, 500) };
```

## 3. Troubleshooting

- **Connection errors**: Verify a Chromium browser is running and the `CdpBridge` extension badge shows `ON`. Run `cdpbridge status` in a terminal to inspect connected instances.
- **Foreign extension iframe guard & automatic debugger detach**: `foreign-frame-guard` and `extension-frame-blocker` are enabled only on CdpBridge-controlled tabs. After 3 minutes (180 s) of inactivity, `chrome.debugger` detaches automatically and restores temporary tab muting and `autoDiscardable`. If you need a password manager popup inside a controlled tab, toggle off **Block foreign extension iframes (controlled tabs only)** in the extension popup (new iframes stop being blocked immediately; already neutralized iframes recover on reload).
- **Blocking JS `alert`/`confirm`/`prompt` dialogs**: `cdpbridge_read_page` reports open dialogs immediately. Inspect with `cdpbridge_diagnostics(action="dialog_status")` and dismiss with `cdpbridge_diagnostics(action="dialog_handle", accept=true)`.
- **Sensitive domain blocklist (`sensitive domain policy`)**: CdpBridge blocks access, creation, and navigation for domain/URL rules the user configured in the popup. Do not attempt to bypass this error; instruct the user to temporarily disable the blocklist or edit the rule under **Sensitive Domain Blocklist** in the CdpBridge extension popup.
