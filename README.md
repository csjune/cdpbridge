# CdpBridge

[English](README.md) | [한국어](README.ko.md)

Chrome MV3 extension and single-binary Rust MCP bridge (`cdpbridge`) for controlling live Chromium browsers over stdio.

<img src="docs/popup.png" alt="CdpBridge extension settings" width="348">

Architecture and execution details are documented in [ARCHITECTURE.md](ARCHITECTURE.md).

## Overview

- Single Rust binary combining Native Messaging, local IPC (Unix socket on Linux/macOS, Named Pipe on Windows), and a stdio MCP server.
- Connects to existing Chromium browser profiles (Chrome, Helium, Brave, Edge, Vivaldi, Opera, Chromium, Arc) and routes across instances via `browser`.
- Opens agent tabs in collapsed background tab groups with CDP focus emulation and `autoDiscardable: false`, leaving user tabs untouched.
- Pre-injected DOM engine for page snapshots, diffs, fuzzy search, and form input, plus a sandboxed JS worker (`cdpbridge_js_eval`) for multi-step flows.
- Popup-configurable sensitive domain blocklist, controlled-tab foreign iframe blocking, instant-stop overlay, and 3-minute idle detach.

## Install

### Linux / macOS

```bash
curl -fsSL https://raw.githubusercontent.com/csjune/cdpbridge/main/scripts/install.sh | bash
```

Pass installer options via `bash -s --` (e.g., `--browser all`, `--mcp`, `--mcp-config ~/.cursor/mcp.json`).

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/csjune/cdpbridge/main/scripts/install.ps1 | iex
```

### Build from source

```bash
git clone https://github.com/csjune/cdpbridge.git
cd cdpbridge/bridge
cargo build --release --locked
./target/release/cdpbridge install --browser auto
./target/release/cdpbridge status
```

### Load the extension

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `extension/` (`~/.local/share/cdpbridge/extension` on Linux, `~/Library/Application Support/CdpBridge/extension` on macOS, `%LOCALAPPDATA%\CdpBridge\extension` on Windows, or `<repo>/extension`).
3. Verify the extension ID is `liginbgdpecmjdockkkjlplmphllhkea` and the badge shows `ON`.

### MCP client configuration

```json
{
  "mcpServers": {
    "cdpbridge": {
      "command": "cdpbridge",
      "args": ["mcp"]
    }
  }
}
```

Use an absolute binary path (`~/.local/bin/cdpbridge` or `%LOCALAPPDATA%\CdpBridge\bin\cdpbridge.exe`) if the client does not inherit `PATH`.

## Tools

All 19 tools accept an optional `browser` selector (`browserId`, browser slug, profile alias, or `<browser>:<profile>`).

| Tool | Description |
| --- | --- |
| `cdpbridge_tabs` | List browsers/tabs, create background task groups, close, activate, group, ungroup |
| `cdpbridge_read_page` | AX/DOM snapshot (`interactive` / `viewport` / `all`, `diff`, child iframes, open JS dialogs) |
| `cdpbridge_find` | Local fuzzy element search (top 20 `ref_N` matches) |
| `cdpbridge_click` | Click by `ref_N`, selector (`CSS`, `text=`, `role=`, `label=`, `placeholder=`, `xpath=`), or `(x, y)` |
| `cdpbridge_form_input` | Set `input`, `textarea`, `select`, `checkbox`, `radio` values (CDP fallback for `contenteditable`) |
| `cdpbridge_file_upload` | Attach validated local files to `<input type="file">` (hidden inputs, Shadow DOM, same-origin iframes) |
| `cdpbridge_type` | Insert text via CDP `Input.insertText` (`target`, `clear`, `submit`) |
| `cdpbridge_key` | Send keyboard keys and shortcuts |
| `cdpbridge_scroll` | Wheel scroll at element/coordinates or `toTop`/`toBottom` |
| `cdpbridge_hover` | Hover element or coordinates |
| `cdpbridge_navigate` | Navigate to URL, `back`, `forward`, `reload` |
| `cdpbridge_screenshot` | Capture JPEG/PNG/WebP with resize and optional `screencast` |
| `cdpbridge_get_text` | Extract visible text from a page or selector |
| `cdpbridge_wait` | Wait for `text`, `textGone`, `selector`, `url`, DOM `quiet`, or `ms` |
| `cdpbridge_js_eval` | Run multi-step async JS in the persistent Sandbox Worker REPL |
| `cdpbridge_page_eval` | Evaluate JS in `ISOLATED` or `MAIN` world via CDP |
| `cdpbridge_diagnostics` | Read console logs, network logs, `network_body`, and inspect/handle JS dialogs |
| `cdpbridge_emulate` | Set viewport/mobile, color scheme, reduced motion, geolocation, timezone, locale, UA, network throttling, blocked URLs, extra headers |
| `cdpbridge_cdp` | Send a raw CDP command (`Target.exposeDevToolsProtocol` blocked) |

## Development

```bash
cd bridge && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test --locked
cd .. && node --test tests/*.test.mjs
node --test tests/e2e/regression.mjs
```

When changing `extension/`, keep `extension/manifest.json` (`version`), `extension/background/service-worker.js` (`CODE_VERSION`), and `bridge/Cargo.toml` (`version`) in sync.

Uninstall with `cdpbridge uninstall` (or `cdpbridge uninstall --browser <name>`).

## License

[MIT](LICENSE)
