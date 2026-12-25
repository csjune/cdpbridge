use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{Value, json};

pub const TOOL_NAMES: [&str; 19] = [
    "cdpbridge_tabs",
    "cdpbridge_read_page",
    "cdpbridge_find",
    "cdpbridge_click",
    "cdpbridge_form_input",
    "cdpbridge_file_upload",
    "cdpbridge_type",
    "cdpbridge_key",
    "cdpbridge_scroll",
    "cdpbridge_hover",
    "cdpbridge_navigate",
    "cdpbridge_screenshot",
    "cdpbridge_get_text",
    "cdpbridge_wait",
    "cdpbridge_js_eval",
    "cdpbridge_page_eval",
    "cdpbridge_diagnostics",
    "cdpbridge_emulate",
    "cdpbridge_cdp",
];

static TOOL_DEFINITIONS: OnceLock<Value> = OnceLock::new();

pub fn definitions() -> &'static Value {
    TOOL_DEFINITIONS.get_or_init(build_definitions)
}

pub fn is_known_tool(name: &str) -> bool {
    TOOL_NAMES.contains(&name)
}

pub fn extract_timeout_ms(params: &Value) -> Option<u64> {
    let val = params.get("timeoutMs")?;
    if let Some(ms) = val.as_u64() {
        return Some(ms);
    }
    val.as_f64()
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| {
            let rounded = v.round();
            if rounded >= u64::MAX as f64 {
                u64::MAX
            } else {
                rounded as u64
            }
        })
}

pub fn host_timeout(method: &str, params: &Value) -> Duration {
    let explicit_ms = extract_timeout_ms(params);
    match method {
        "cdpbridge_js_eval" | "cdpbridge_wait" | "cdpbridge_navigate" => {
            let ms = explicit_ms
                .map_or(60_000, |ms| ms.saturating_add(20_000))
                .clamp(5_000, 320_000);
            Duration::from_millis(ms)
        }
        _ => {
            let ms = explicit_ms
                .map_or(45_000, |ms| ms.saturating_add(15_000))
                .clamp(5_000, 180_000);
            Duration::from_millis(ms)
        }
    }
}

pub fn client_timeout(method: &str, params: &Value) -> Duration {
    if method == "__bridge_status" {
        return Duration::from_secs(5);
    }
    host_timeout(method, params) + Duration::from_secs(15)
}

fn attach_browser_param(defs: &mut Value) {
    let browser_prop = json!({
        "type": "string",
        "description": "Target browser/profile selector for multi-browser setups (e.g. browserId 'chrome-a3f1', unique browser slug 'chrome'/'brave'/'edge'/'vivaldi', or profile alias). Omit when only one browser is connected or for cdpbridge_tabs(action='browsers' or 'list')."
    });
    if let Some(arr) = defs.as_array_mut() {
        for tool in arr {
            if let Some(props) = tool
                .get_mut("inputSchema")
                .and_then(|s| s.get_mut("properties"))
                .and_then(Value::as_object_mut)
            {
                props.insert("browser".to_string(), browser_prop.clone());
            }
        }
    }
}

fn build_definitions() -> Value {
    let mut defs = json!([
        {
            "name": "cdpbridge_tabs",
            "description": "List connected browsers/tabs, or create, close, activate, group/rename, or ungroup browser tabs in live Chromium browsers (Chrome, Brave, Edge, Vivaldi, Chromium, multi-profile). Call action='browsers' (or action='list' without 'browser') to see all active browser instances with their browserId, then pass 'browser' on multi-browser setups. ALWAYS isolate each task/conversation into its own Chrome tab group: pass groupTitle (short descriptive task name, e.g. 'Flight Search', 'PR Review') to action='create' on the first tab, and pass the returned groupId (or exact same groupTitle) when opening sibling tabs for that same task.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "browsers", "create", "close", "activate", "group", "ungroup"] },
                    "tabId": { "type": "integer", "description": "Target tab ID for action='close' (single tab) or action='activate' (required for activate; close requires explicit tabId or tabIds and never falls back to the active tab)" },
                    "url": { "type": "string", "description": "URL for action=create" },
                    "active": { "type": "boolean", "description": "Focus newly created tab (default false so tabs open in the background without stealing focus; pass true only when explicitly requested)" },
                    "collapsed": { "type": "boolean", "description": "Set tab group collapsed state for action='create' or action='group' (default true; tabs are kept live via CDP Emulation.setFocusEmulationEnabled + autoDiscardable=false so collapsed background groups load and run without freezing; ignored when an active tab is in the group)" },
                    "tabIds": { "type": "array", "items": { "type": "integer" }, "description": "Tab IDs for action='close' (multiple tabs), action='group', or action='ungroup'" },
                    "groupId": { "type": "integer", "description": "Existing task groupId returned from cdpbridge_tabs(create) to keep related tabs in this conversation's group, or to rename/ungroup." },
                    "groupTitle": { "type": "string", "description": "REQUIRED when starting a new browser task: short descriptive task group title (e.g. 'Flight Search', 'PR Review'). Used by action='create' and action='group'." },
                    "groupColor": { "type": "string", "enum": ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] },
                    "newGroup": { "type": "boolean", "description": "Force creating a brand-new tab group even if one with the same title already exists" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "cdpbridge_read_page",
            "description": "Fast accessibility/DOM snapshot with WeakRef ref_N IDs using pre-injected document_start engine (auto-wakes collapsed/frozen tabs via CDP focus emulation and immediately reports blocking JS dialogs); supports viewport/interactive filtering and compact diff.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "integer" },
                    "filter": { "type": "string", "enum": ["interactive", "viewport", "all"], "default": "interactive" },
                    "depth": { "type": "integer", "default": 15 },
                    "maxChars": { "type": "integer", "default": 40000 },
                    "refId": { "type": "string", "description": "Focus subtree rooted at ref_N" },
                    "diff": { "type": "boolean", "description": "Return compact +/- diff against last read_page snapshot" },
                    "frames": { "type": "boolean", "description": "Include child iframe snapshots (default true)" }
                }
            }
        },
        {
            "name": "cdpbridge_find",
            "description": "Millisecond local fuzzy search over page elements (handles typos, Korean/English role synonyms, labels, containers) returning up to 20 ranked ref_N matches.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "tabId": { "type": "integer" },
                    "limit": { "type": "integer", "default": 20 }
                },
                "required": ["query"]
            }
        },
        {
            "name": "cdpbridge_click",
            "description": "Click an element (ref_N, CSS selector, text=..., role=..., label=..., placeholder=..., xpath=...) or raw (x, y) coordinates via thin CDP with rAF rect stability check and 250ms navigation classification wait.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "ref_N or selector" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "tabId": { "type": "integer" },
                    "button": { "type": "string", "enum": ["left", "right", "middle"], "default": "left" },
                    "doubleClick": { "type": "boolean", "default": false },
                    "modifiers": { "type": "array", "items": { "type": "string", "enum": ["Alt", "Control", "Meta", "Shift"] } },
                    "wait": { "type": "string", "enum": ["auto", "none", "load"], "default": "auto" }
                }
            }
        },
        {
            "name": "cdpbridge_form_input",
            "description": "Zero-CDP React/Vue-compatible form value setter (input, textarea, select, checkbox, radio). Automatically falls back to CDP insertText for contenteditable. For <input type='file'>, use cdpbridge_file_upload instead.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "ref_N or selector" },
                    "value": { "description": "String for input/select/textarea or boolean for checkbox/radio" },
                    "tabId": { "type": "integer" }
                },
                "required": ["target", "value"]
            }
        },
        {
            "name": "cdpbridge_file_upload",
            "description": "Upload one or more local files to an <input type='file'> element (works on hidden file inputs, <label> wrappers, Shadow DOM, and same-origin iframes) via CDP DOM.setFileInputFiles after validating and canonicalizing paths on disk.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string", "description": "ref_N or selector targeting <input type='file'> (or a <label>/container wrapping a single file input); supports f<frameId>_ref_N prefix for same-origin child iframes (cross-origin OOPIFs are not supported)" },
                    "files": { "type": "array", "items": { "type": "string" }, "minItems": 1, "description": "One or more local file paths to attach (supports ~/ expansion; validated on disk before upload)" },
                    "tabId": { "type": "integer" }
                },
                "required": ["target", "files"]
            }
        },
        {
            "name": "cdpbridge_type",
            "description": "Type text using CDP Input.insertText (optionally focusing target and clearing first or submitting Enter).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string" },
                    "target": { "type": "string" },
                    "tabId": { "type": "integer" },
                    "clear": { "type": "boolean", "default": false },
                    "submit": { "type": "boolean", "default": false }
                },
                "required": ["text"]
            }
        },
        {
            "name": "cdpbridge_key",
            "description": "Dispatch a keyboard key or shortcut via CDP Input.dispatchKeyEvent.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "key": { "type": "string", "description": "e.g. Enter, Escape, Tab, ArrowDown, Backspace, a" },
                    "modifiers": { "type": "array", "items": { "type": "string", "enum": ["Alt", "Control", "Meta", "Shift"] } },
                    "tabId": { "type": "integer" },
                    "wait": { "type": "string", "enum": ["auto", "none", "load"], "default": "auto" }
                },
                "required": ["key"]
            }
        },
        {
            "name": "cdpbridge_scroll",
            "description": "Scroll the page or a target element/coordinates via CDP mouseWheel or scrollIntoView/top/bottom.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "deltaY": { "type": "number", "default": 500 },
                    "deltaX": { "type": "number", "default": 0 },
                    "target": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "toTop": { "type": "boolean" },
                    "toBottom": { "type": "boolean" },
                    "tabId": { "type": "integer" }
                }
            }
        },
        {
            "name": "cdpbridge_hover",
            "description": "Hover over a target element or (x, y) coordinates via CDP mouseMoved.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "tabId": { "type": "integer" }
                }
            }
        },
        {
            "name": "cdpbridge_navigate",
            "description": "Navigate to a URL or 'back'/'forward'/'reload' with fast DOMContentLoaded/SPA wait and beforeunload dialog safety.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "URL, 'back', 'forward', or 'reload'" },
                    "tabId": { "type": "integer" },
                    "wait": { "type": "string", "enum": ["domcontentloaded", "load", "none"], "default": "domcontentloaded" },
                    "force": { "type": "boolean", "default": false }
                },
                "required": ["url"]
            }
        },
        {
            "name": "cdpbridge_screenshot",
            "description": "Fast screenshot capture using optimizeForSpeed, background compositor wake-up, optional Page.startScreencast, and adaptive compression.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "integer" },
                    "format": { "type": "string", "enum": ["jpeg", "png", "webp"], "default": "jpeg" },
                    "quality": { "type": "integer", "default": 80 },
                    "fullPage": { "type": "boolean", "default": false },
                    "maxWidth": { "type": "integer", "description": "Optional resize max width in px" },
                    "screencast": { "type": "boolean", "default": false, "description": "Prefer Page.startScreencast single-frame capture" }
                }
            }
        },
        {
            "name": "cdpbridge_get_text",
            "description": "Extract clean visible text from the page or a target selector (ref_N, text=..., role=..., label=..., placeholder=..., xpath=..., or CSS selector) without full AX tree overhead.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "integer" },
                    "selector": { "type": "string", "description": "Target selector: ref_N, text=..., role=..., label=..., placeholder=..., xpath=..., or CSS selector" },
                    "maxChars": { "type": "integer", "default": 50000 }
                }
            }
        },
        {
            "name": "cdpbridge_wait",
            "description": "Wait for text appearance/disappearance, selector (ref_N, text=..., role=..., label=..., placeholder=..., xpath=..., or CSS selector), URL substring or /regex/flags, DOM quiet state, or fixed ms.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string" },
                    "textGone": { "type": "string" },
                    "selector": { "type": "string", "description": "Target selector: ref_N, text=..., role=..., label=..., placeholder=..., xpath=..., or CSS selector" },
                    "url": { "type": "string" },
                    "quiet": { "type": "boolean" },
                    "ms": { "type": "integer" },
                    "timeoutMs": { "type": "integer", "default": 10000 },
                    "tabId": { "type": "integer" }
                }
            }
        },
        {
            "name": "cdpbridge_js_eval",
            "description": "Execute multi-step async JavaScript inside the persistent sandboxed REPL Blob Web Worker in a single turn! Exposes browser, tab, state (persists across calls), console log capture, sleep, and displayImage.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "code": { "type": "string", "description": "Async JS body (top-level await & return supported). Required unless reset is true." },
                    "scopeId": { "type": "string", "default": "default", "description": "Persistent REPL scope ID" },
                    "tabId": { "type": "integer", "description": "Default tab bound to `tab`" },
                    "timeoutMs": { "type": "integer", "default": 30000 },
                    "reset": { "type": "boolean", "default": false, "description": "Reset worker state for scopeId before running" }
                }
            }
        },
        {
            "name": "cdpbridge_page_eval",
            "description": "Evaluate JavaScript directly in the target tab via CDP Runtime.evaluate (ISOLATED world or MAIN world; bypasses page/MV3 CSP).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "code": { "type": "string", "description": "JS expression or function body" },
                    "tabId": { "type": "integer" },
                    "world": { "type": "string", "enum": ["ISOLATED", "MAIN"], "default": "ISOLATED" }
                },
                "required": ["code"]
            }
        },
        {
            "name": "cdpbridge_diagnostics",
            "description": "Read captured console logs, network requests, fetch a network response body (action='network_body'), or inspect/handle JavaScript alert/confirm/prompt dialogs. Automatically attaches CDP so monitoring is active from initial load.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["console", "network", "network_body", "dialog_status", "dialog_handle"] },
                    "tabId": { "type": "integer" },
                    "level": { "type": "string", "enum": ["all", "error", "warning", "log"], "default": "all" },
                    "filter": { "type": "string", "description": "Substring filter for URL or message" },
                    "clear": { "type": "boolean", "default": false },
                    "requestId": { "type": "string", "description": "CDP requestId from action='network' (required for action='network_body')" },
                    "maxChars": { "type": "integer", "default": 50000, "description": "Max response body characters to return for action='network_body'" },
                    "accept": { "type": "boolean", "default": true },
                    "promptText": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "cdpbridge_emulate",
            "description": "Configure per-tab CDP emulation: viewport/mobile device metrics, dark/light color scheme, reduced motion, print/screen media, geolocation, timezone, locale, user-agent, offline/network throttling presets, URL blocking, and extra HTTP headers. Pass reset=true to clear all overrides.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "integer" },
                    "reset": { "type": "boolean", "default": false, "description": "Clear all active emulation/network overrides on the tab before applying any new fields" },
                    "viewport": {
                        "type": ["object", "null"],
                        "description": "Device viewport override ({ width, height, deviceScaleFactor?, mobile? }), or null to clear",
                        "properties": {
                            "width": { "type": "integer" },
                            "height": { "type": "integer" },
                            "deviceScaleFactor": { "type": "number" },
                            "mobile": { "type": "boolean" }
                        }
                    },
                    "colorScheme": { "type": "string", "enum": ["dark", "light", "no-preference", ""], "description": "Emulate prefers-color-scheme media feature (empty string clears)" },
                    "reducedMotion": { "type": "string", "enum": ["reduce", "no-preference", ""], "description": "Emulate prefers-reduced-motion media feature (empty string clears)" },
                    "media": { "type": "string", "enum": ["screen", "print", ""], "description": "Emulate CSS media type (empty string clears)" },
                    "geolocation": {
                        "type": ["object", "null"],
                        "description": "Geolocation override ({ latitude, longitude, accuracy? }), or null to clear",
                        "properties": {
                            "latitude": { "type": "number" },
                            "longitude": { "type": "number" },
                            "accuracy": { "type": "number" }
                        }
                    },
                    "timezone": { "type": "string", "description": "IANA timezone ID (e.g. 'Asia/Seoul', 'UTC'; empty string clears)" },
                    "locale": { "type": "string", "description": "ICU locale string (e.g. 'ko-KR', 'en-US'; empty string clears)" },
                    "userAgent": { "type": "string", "description": "Custom User-Agent header & navigator.userAgent (empty string clears)" },
                    "offline": { "type": "boolean", "description": "Emulate offline network state" },
                    "networkPreset": { "type": "string", "enum": ["none", "offline", "slow-3g", "fast-3g", "4g"], "description": "Network throttling preset" },
                    "blockedUrls": { "type": "array", "items": { "type": "string" }, "description": "URL patterns to block (e.g. ['*.png', '*analytics*']; empty array clears)" },
                    "extraHeaders": { "type": "object", "description": "Extra HTTP headers map sent with every request (empty object clears)" }
                }
            }
        },
        {
            "name": "cdpbridge_cdp",
            "description": "Send a raw Chrome DevTools Protocol command to a tab (with Target.exposeDevToolsProtocol security guard).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "method": { "type": "string", "description": "CDP method name, e.g. DOM.getDocument" },
                    "params": { "type": "object", "default": {} },
                    "tabId": { "type": "integer" }
                },
                "required": ["method"]
            }
        }
    ]);
    attach_browser_param(&mut defs);
    defs
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn definitions_match_tool_names_and_schemas() {
        let defs = definitions().as_array().expect("definitions array");
        assert_eq!(TOOL_NAMES.len(), 19);
        assert_eq!(defs.len(), 19);

        let names: Vec<&str> = defs
            .iter()
            .map(|d| d["name"].as_str().expect("tool name"))
            .collect();
        assert_eq!(names, TOOL_NAMES);

        for tool in defs {
            let name = tool["name"].as_str().unwrap();
            assert!(
                tool["inputSchema"]["properties"].get("browser").is_some(),
                "tool {name} missing optional 'browser' selector property"
            );
        }

        let tabs = defs
            .iter()
            .find(|d| d["name"] == "cdpbridge_tabs")
            .expect("cdpbridge_tabs");
        let actions: Vec<&str> = tabs["inputSchema"]["properties"]["action"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(actions.contains(&"browsers"));

        let js_eval = defs
            .iter()
            .find(|d| d["name"] == "cdpbridge_js_eval")
            .expect("cdpbridge_js_eval");
        assert!(
            js_eval["inputSchema"].get("required").is_none(),
            "cdpbridge_js_eval schema must not require 'code' so reset=true works alone"
        );
        let code_desc = js_eval["inputSchema"]["properties"]["code"]["description"]
            .as_str()
            .unwrap();
        assert!(code_desc.contains("reset"));

        let click = defs
            .iter()
            .find(|d| d["name"] == "cdpbridge_click")
            .expect("cdpbridge_click");
        let click_desc = click["description"].as_str().unwrap();
        assert!(click_desc.contains("rAF rect stability check"));
        assert!(!click_desc.contains("50ms rAF"));
        assert!(!click_desc.contains("stability cap"));

        let upload = defs
            .iter()
            .find(|d| d["name"] == "cdpbridge_file_upload")
            .expect("cdpbridge_file_upload");
        let upload_target_desc = upload["inputSchema"]["properties"]["target"]["description"]
            .as_str()
            .unwrap();
        assert!(upload_target_desc.contains("f<frameId>_ref_N"));
        assert!(upload_target_desc.contains("same-origin"));

        for selector_tool in ["cdpbridge_get_text", "cdpbridge_wait"] {
            let tool = defs
                .iter()
                .find(|d| d["name"] == selector_tool)
                .expect(selector_tool);
            let sel_desc = tool["inputSchema"]["properties"]["selector"]["description"]
                .as_str()
                .unwrap();
            for prefix in [
                "ref_N",
                "text=",
                "role=",
                "label=",
                "placeholder=",
                "xpath=",
                "CSS selector",
            ] {
                assert!(
                    sel_desc.contains(prefix),
                    "{selector_tool} selector description missing '{prefix}': {sel_desc}"
                );
            }
        }

        let diag = defs
            .iter()
            .find(|d| d["name"] == "cdpbridge_diagnostics")
            .expect("cdpbridge_diagnostics");
        let diag_actions: Vec<&str> = diag["inputSchema"]["properties"]["action"]["enum"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(diag_actions.contains(&"network_body"));
        assert!(diag["inputSchema"]["properties"].get("requestId").is_some());

        let emulate = defs
            .iter()
            .find(|d| d["name"] == "cdpbridge_emulate")
            .expect("cdpbridge_emulate");
        for prop in [
            "reset",
            "viewport",
            "colorScheme",
            "geolocation",
            "offline",
            "networkPreset",
            "blockedUrls",
            "extraHeaders",
        ] {
            assert!(
                emulate["inputSchema"]["properties"].get(prop).is_some(),
                "cdpbridge_emulate missing '{prop}'"
            );
        }
    }

    #[test]
    fn is_known_tool_rejects_internal_and_unknown() {
        for name in TOOL_NAMES {
            assert!(is_known_tool(name), "expected known tool: {name}");
        }
        assert!(!is_known_tool("__bridge_status"));
        assert!(!is_known_tool(""));
        assert!(!is_known_tool("cdpbridge_nonexistent"));
    }

    #[test]
    fn extract_timeout_ms_handles_int_float_and_invalid() {
        assert_eq!(extract_timeout_ms(&json!({})), None);
        assert_eq!(
            extract_timeout_ms(&json!({ "timeoutMs": 5000 })),
            Some(5000)
        );
        assert_eq!(
            extract_timeout_ms(&json!({ "timeoutMs": 1500.4 })),
            Some(1500)
        );
        assert_eq!(
            extract_timeout_ms(&json!({ "timeoutMs": 1500.6 })),
            Some(1501)
        );
        assert_eq!(extract_timeout_ms(&json!({ "timeoutMs": 0.0 })), Some(0));
        assert_eq!(extract_timeout_ms(&json!({ "timeoutMs": -10 })), None);
        assert_eq!(extract_timeout_ms(&json!({ "timeoutMs": -0.5 })), None);
        assert_eq!(extract_timeout_ms(&json!({ "timeoutMs": "1000" })), None);
        assert_eq!(
            extract_timeout_ms(&json!({ "timeoutMs": 1e30 })),
            Some(u64::MAX)
        );
    }

    #[test]
    fn timeout_policy_defaults_and_clamps() {
        assert_eq!(
            host_timeout("cdpbridge_js_eval", &json!({ "timeoutMs": 300_000 })),
            Duration::from_secs(320)
        );
        assert_eq!(
            client_timeout("cdpbridge_js_eval", &json!({ "timeoutMs": 300_000 })),
            Duration::from_secs(335)
        );
        assert_eq!(
            host_timeout("cdpbridge_js_eval", &json!({})),
            Duration::from_secs(60)
        );
        assert_eq!(
            client_timeout("cdpbridge_js_eval", &json!({})),
            Duration::from_secs(75)
        );
        assert_eq!(
            host_timeout("cdpbridge_wait", &json!({ "timeoutMs": 999_999 })),
            Duration::from_secs(320)
        );
        assert_eq!(
            host_timeout("cdpbridge_tabs", &json!({})),
            Duration::from_secs(45)
        );
        assert_eq!(
            client_timeout("cdpbridge_tabs", &json!({})),
            Duration::from_secs(60)
        );
        assert_eq!(
            host_timeout("cdpbridge_tabs", &json!({ "timeoutMs": 999_999 })),
            Duration::from_secs(180)
        );
        assert_eq!(
            client_timeout("__bridge_status", &json!({})),
            Duration::from_secs(5)
        );
    }

    #[test]
    fn tool_names_match_extension_tools_js_handlers() {
        let tools_js_path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../extension/background/tools.js");
        if let Ok(src) = std::fs::read_to_string(&tools_js_path) {
            for name in TOOL_NAMES {
                assert!(
                    src.contains(name),
                    "extension/background/tools.js missing handler for {name}"
                );
            }
        }
    }
}
