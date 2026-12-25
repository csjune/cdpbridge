use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
#[cfg(unix)]
use tokio::io::{Interest, unix::AsyncFd};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::ipc::IpcStream;
use crate::protocol::{
    join_thread_with_timeout, read_framed, validate_local_upload_files, write_framed,
};
use crate::registry::{
    DiscoveryTarget, HostEndpoint, discover_hosts, probe_endpoint_on_stream, resolve_host,
};

pub type ActiveRequests = Arc<StdMutex<HashMap<String, tokio::task::AbortHandle>>>;

struct RequestTrackerGuard {
    tracker: ActiveRequests,
    key: String,
    task_id: Option<tokio::task::Id>,
    active: bool,
}

impl RequestTrackerGuard {
    fn finish(mut self) {
        self.active = false;
        let mut map = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        remove_if_matching(&mut map, &self.key, self.task_id);
    }
}

impl Drop for RequestTrackerGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let mut map = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        remove_if_matching(&mut map, &self.key, self.task_id);
    }
}

fn remove_if_matching(
    map: &mut HashMap<String, tokio::task::AbortHandle>,
    key: &str,
    task_id: Option<tokio::task::Id>,
) {
    let should_remove = match (map.get(key), task_id) {
        (Some(handle), Some(tid)) => handle.id() == tid,
        (Some(_), None) => true,
        (None, _) => false,
    };
    if should_remove {
        map.remove(key);
    }
}

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_err(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        }
    })
}

pub async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let target = DiscoveryTarget::from_env();
    serve_mcp_target(std::io::stdin(), std::io::stdout(), target).await
}

#[cfg(all(test, unix))]
pub async fn serve_mcp<R, W>(
    stdin_reader: R,
    stdout_writer: W,
    sock_path: std::path::PathBuf,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: std::io::Read + Send + 'static,
    W: Write + AsFd + Send + 'static,
{
    serve_mcp_target(
        stdin_reader,
        stdout_writer,
        DiscoveryTarget::SingleSocket(sock_path),
    )
    .await
}

#[cfg(all(test, not(unix)))]
pub async fn serve_mcp<R, W>(
    stdin_reader: R,
    stdout_writer: W,
    sock_path: std::path::PathBuf,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: std::io::Read + Send + 'static,
    W: Write + Send + 'static,
{
    serve_mcp_target(
        stdin_reader,
        stdout_writer,
        DiscoveryTarget::SingleSocket(sock_path),
    )
    .await
}

#[cfg(unix)]
pub async fn serve_mcp_target<R, W>(
    stdin_reader: R,
    stdout_writer: W,
    target: DiscoveryTarget,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: std::io::Read + Send + 'static,
    W: Write + AsFd + Send + 'static,
{
    let stdout_peer_fd = stdout_writer.as_fd().try_clone_to_owned().ok();
    serve_mcp_target_with_peer_fd(stdin_reader, stdout_writer, target, stdout_peer_fd).await
}

#[cfg(not(unix))]
pub async fn serve_mcp_target<R, W>(
    stdin_reader: R,
    stdout_writer: W,
    target: DiscoveryTarget,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: std::io::Read + Send + 'static,
    W: Write + Send + 'static,
{
    serve_mcp_target_with_peer_fd(stdin_reader, stdout_writer, target).await
}

#[cfg(unix)]
fn is_pipe_or_socket(fd: &OwnedFd) -> bool {
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) } != 0 {
        return false;
    }
    let file_type = stat.st_mode & libc::S_IFMT;
    file_type == libc::S_IFIFO || file_type == libc::S_IFSOCK
}

#[cfg(any(target_os = "linux", target_os = "android"))]
async fn wait_stdout_peer_closed(monitor: Option<&AsyncFd<OwnedFd>>) {
    match monitor {
        Some(afd) => {
            let _ = afd.ready(Interest::ERROR).await;
        }
        None => std::future::pending().await,
    }
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
async fn wait_stdout_peer_closed(monitor: Option<&AsyncFd<OwnedFd>>) {
    match monitor {
        Some(afd) => loop {
            match afd.ready(Interest::WRITABLE).await {
                Ok(mut guard) => {
                    let ready = guard.ready();
                    if ready.is_write_closed() || ready.is_error() {
                        return;
                    }
                    guard.clear_ready();
                }
                Err(_) => return,
            }
        },
        None => std::future::pending().await,
    }
}

#[cfg(not(unix))]
async fn wait_stdout_peer_closed(_monitor: Option<&()>) {
    std::future::pending::<()>().await;
}

async fn serve_mcp_target_with_peer_fd<R, W>(
    stdin_reader: R,
    mut stdout_writer: W,
    target: DiscoveryTarget,
    #[cfg(unix)] stdout_peer_fd: Option<OwnedFd>,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: std::io::Read + Send + 'static,
    W: Write + Send + 'static,
{
    // Monitor peer read-end closure on pipe/socket stdout without setting O_NONBLOCK on stdout.
    // Regular files / /dev/null are skipped via fstat and fall back to write-error detection.
    // Linux epoll reports peer closure via Interest::ERROR; BSD/macOS kqueue requires
    // EVFILT_WRITE (Interest::WRITABLE) to observe EV_EOF (is_write_closed).
    #[cfg(unix)]
    let stdout_monitor = stdout_peer_fd.filter(is_pipe_or_socket).and_then(|fd| {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let interest = Interest::ERROR;
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let interest = Interest::WRITABLE;
        // SAFETY: `fd` is an exclusively owned `OwnedFd` cloned from stdout; it remains valid
        // and open for the entire lifetime of `AsyncFd<OwnedFd>` and is only closed after
        // `AsyncFd` deregisters it on drop.
        unsafe { AsyncFd::register_with_interest(fd, interest) }.ok()
    });
    #[cfg(not(unix))]
    let stdout_monitor: Option<()> = None;

    let (line_tx, mut line_rx) = mpsc::unbounded_channel::<Option<String>>();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let (writer_dead_tx, mut writer_dead_rx) = watch::channel(false);

    std::thread::Builder::new()
        .name("mcp-stdin-reader".into())
        .spawn(move || {
            let reader = BufReader::new(stdin_reader);
            for line_res in reader.lines() {
                match line_res {
                    Ok(line) => {
                        if line_tx.send(Some(line)).is_err() {
                            return;
                        }
                    }
                    Err(err) => {
                        eprintln!("[cdpbridge-mcp] stdin read error: {err}");
                        break;
                    }
                }
            }
            let _ = line_tx.send(None);
        })?;

    let writer_handle = std::thread::Builder::new()
        .name("mcp-stdout-writer".into())
        .spawn(move || {
            while let Some(val) = out_rx.blocking_recv() {
                if let Err(err) = write_json_line(&mut stdout_writer, &val) {
                    eprintln!("[cdpbridge-mcp] stdout write error: {err}");
                    let _ = writer_dead_tx.send(true);
                    break;
                }
            }
        })?;

    let active_requests: ActiveRequests = Arc::new(StdMutex::new(HashMap::new()));
    let target = Arc::new(target);
    let mut tasks = tokio::task::JoinSet::new();
    let mut stdout_broken = false;

    loop {
        tokio::select! {
            res = writer_dead_rx.changed() => {
                if res.is_err() || *writer_dead_rx.borrow() {
                    eprintln!("[cdpbridge-mcp] stdout writer closed; aborting in-flight tasks");
                    stdout_broken = true;
                    tasks.abort_all();
                    break;
                }
            }
            _ = wait_stdout_peer_closed(stdout_monitor.as_ref()) => {
                eprintln!("[cdpbridge-mcp] stdout peer closed; aborting in-flight tasks");
                stdout_broken = true;
                tasks.abort_all();
                break;
            }
            Some(res) = tasks.join_next(), if !tasks.is_empty() => {
                if let Err(err) = res
                    && !err.is_cancelled() {
                        eprintln!("[cdpbridge-mcp] request task panic: {err}");
                    }
            }
            maybe_line = line_rx.recv() => {
                let Some(Some(line)) = maybe_line else {
                    break;
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let msg: Value = match serde_json::from_str(trimmed) {
                    Ok(v) => v,
                    Err(err) => {
                        let _ = out_tx.send(jsonrpc_err(
                            Value::Null,
                            -32700,
                            format!("Parse error: {err}"),
                        ));
                        continue;
                    }
                };

                let req_id_key = msg
                    .as_object()
                    .and_then(|obj| obj.get("id"))
                    .and_then(|id| serde_json::to_string(id).ok());

                if let Some(key) = req_id_key {
                    let mut active = active_requests.lock().unwrap_or_else(|e| e.into_inner());
                    if active.contains_key(&key) {
                        drop(active);
                        let dup_id = msg.get("id").cloned().unwrap_or(Value::Null);
                        let _ = out_tx.send(jsonrpc_err(
                            dup_id,
                            -32600,
                            "Duplicate in-flight JSON-RPC request id",
                        ));
                        continue;
                    }
                    let tracker = Arc::clone(&active_requests);
                    let key_for_task = key.clone();
                    let target_clone = Arc::clone(&target);
                    let tx = out_tx.clone();
                    let abort_handle = tasks.spawn(async move {
                        let guard = RequestTrackerGuard {
                            tracker,
                            key: key_for_task,
                            task_id: tokio::task::try_id(),
                            active: true,
                        };
                        let response = handle_rpc_message_target(&target_clone, msg, None).await;
                        guard.finish();
                        if let Some(response) = response {
                            let _ = tx.send(response);
                        }
                    });
                    active.insert(key, abort_handle);
                } else if let Some(response) =
                    handle_rpc_message_target(&target, msg, Some(&active_requests)).await
                {
                    let _ = out_tx.send(response);
                }
            }
        }
    }

    if !stdout_broken {
        while !tasks.is_empty() {
            tokio::select! {
                res = writer_dead_rx.changed() => {
                    if res.is_err() || *writer_dead_rx.borrow() {
                        eprintln!("[cdpbridge-mcp] stdout writer closed during drain; aborting tasks");
                        tasks.abort_all();
                        break;
                    }
                }
                _ = wait_stdout_peer_closed(stdout_monitor.as_ref()) => {
                    eprintln!("[cdpbridge-mcp] stdout peer closed during drain; aborting tasks");
                    tasks.abort_all();
                    break;
                }
                res = tasks.join_next() => {
                    if res.is_none() {
                        break;
                    }
                }
            }
        }
    }
    while tasks.join_next().await.is_some() {}

    // Release our dup'd stdout fd before joining the writer so readers see clean EOF on exit.
    #[cfg(unix)]
    drop(stdout_monitor);
    drop(out_tx);
    join_thread_with_timeout(Duration::from_millis(250), move || {
        let _ = writer_handle.join();
    })
    .await;

    Ok(())
}

fn write_json_line<W: Write>(writer: &mut W, value: &Value) -> io::Result<()> {
    let line = serde_json::to_string(value)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.to_string()))?;
    writer.write_all(line.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

#[allow(dead_code)]
pub async fn handle_rpc_message(
    sock_path: &Path,
    msg: Value,
    active_requests: Option<&ActiveRequests>,
) -> Option<Value> {
    let target = DiscoveryTarget::SingleSocket(sock_path.to_path_buf());
    handle_rpc_message_target(&target, msg, active_requests).await
}

pub async fn handle_rpc_message_target(
    target: &DiscoveryTarget,
    mut msg: Value,
    active_requests: Option<&ActiveRequests>,
) -> Option<Value> {
    let Some(obj) = msg.as_object_mut() else {
        return Some(jsonrpc_err(
            Value::Null,
            -32600,
            "Invalid Request: expected JSON object",
        ));
    };

    let id_opt = obj.remove("id");
    let Some(method) = (match obj.remove("method") {
        Some(Value::String(s)) if !s.is_empty() => Some(s),
        _ => None,
    }) else {
        return Some(jsonrpc_err(
            id_opt.unwrap_or(Value::Null),
            -32600,
            "Invalid Request: missing or invalid method",
        ));
    };
    let mut params = obj.remove("params").unwrap_or_else(|| json!({}));

    // JSON-RPC notifications have no "id" and expect no response.
    let Some(id) = id_opt else {
        if method == "notifications/cancelled"
            && let (Some(req_id), Some(tracker)) = (params.get("requestId"), active_requests)
            && let Ok(key) = serde_json::to_string(req_id)
        {
            let handle = tracker
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&key);
            if let Some(handle) = handle {
                handle.abort();
            }
        }
        return None;
    };

    match method.as_str() {
        "initialize" => {
            let client_ver = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2025-11-25");
            let negotiated = match client_ver {
                "2025-11-25" | "2025-06-18" | "2025-03-26" | "2024-11-05" => client_ver,
                v if v.starts_with("2024-") => "2024-11-05",
                _ => "2025-11-25",
            };
            Some(jsonrpc_ok(
                id,
                json!({
                    "protocolVersion": negotiated,
                    "capabilities": {
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "cdpbridge",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": "CdpBridge guidelines:\n\
                1. Multi-browser & multi-profile support: If multiple Chromium browsers or profiles are connected, run cdpbridge_tabs(action=\"browsers\") or cdpbridge_tabs(action=\"list\") first to discover browserId values (e.g. 'chrome-a3f1', 'brave-9b20'), then pass 'browser' to target specific browsers/profiles in parallel. Omit 'browser' when only one browser is open.\n\
                2. Per-task isolated tab groups: When starting a new browser task, ALWAYS open the first tab with cdpbridge_tabs(action=\"create\", url=..., groupTitle=\"<short task name in user's language, e.g. 'Flight Search', 'PR Review'>\") so each conversation/task gets its own named, color-coded Chrome tab group. By default new tabs open in the background (active=false) inside a collapsed task group (collapsed=true) with CDP focus emulation + autoDiscardable=false so they load and run at full speed without freezing; pass collapsed=false only when you want the group expanded.\n\
                3. Keep related tabs together: For additional tabs in the SAME task, pass the returned groupId (or the exact same groupTitle) to cdpbridge_tabs(action=\"create\"). Never mix tabs from different tasks into the same group.\n\
                4. Existing tabs: Leave already-open user tabs untouched (do NOT call cdpbridge_tabs(action=\"group\") on existing user tabs unless the user explicitly asks to group them).\n\
                5. Fast workflow: Prefer cdpbridge_read_page(filter=\"interactive\"), cdpbridge_find, cdpbridge_form_input, cdpbridge_file_upload (for local file inputs), and single-turn cdpbridge_js_eval batches over slow step-by-step clicks."
                }),
            ))
        }
        "ping" => Some(jsonrpc_ok(id, json!({}))),
        "tools/list" => Some(jsonrpc_ok(
            id,
            json!({
                "tools": crate::tools::definitions()
            }),
        )),
        "tools/call" => {
            let Some(params_obj) = params.as_object_mut() else {
                return Some(jsonrpc_err(id, -32602, "Invalid params: Missing tool name"));
            };
            let Some(tool_name) = (match params_obj.remove("name") {
                Some(Value::String(s)) if !s.is_empty() => Some(s),
                _ => None,
            }) else {
                return Some(jsonrpc_err(id, -32602, "Invalid params: Missing tool name"));
            };
            if !crate::tools::is_known_tool(&tool_name) {
                return Some(jsonrpc_err(
                    id,
                    -32602,
                    format!("Invalid params: Unknown tool '{tool_name}'"),
                ));
            }
            let args = match params_obj.remove("arguments") {
                None | Some(Value::Null) => json!({}),
                Some(obj @ Value::Object(_)) => obj,
                Some(_) => {
                    return Some(jsonrpc_err(
                        id,
                        -32602,
                        "Invalid params: 'arguments' must be a JSON object",
                    ));
                }
            };
            let call_result = call_bridge_tool_target(target, &tool_name, args).await;
            Some(jsonrpc_ok(id, call_result))
        }
        _ => Some(jsonrpc_err(
            id,
            -32601,
            format!("Method not found: {method}"),
        )),
    }
}

async fn connect_bridge_stream_once(sock_path: &Path) -> Result<IpcStream, String> {
    let stream = IpcStream::connect(sock_path).await.map_err(|err| {
        format!(
            "Cannot connect to Chrome Native Messaging bridge socket ({}) ({err}). \
             Make sure a Chromium browser is running and the CdpBridge extension is enabled.",
            sock_path.display()
        )
    })?;
    stream
        .verify_peer()
        .map_err(|e| format!("Bridge socket peer verification failed: {e}"))?;
    Ok(stream)
}

async fn connect_bridge_stream(sock_path: &Path) -> Result<IpcStream, String> {
    let mut last_err = String::new();
    let mut stream_opt = None;
    for attempt in 0..4 {
        match IpcStream::connect(sock_path).await {
            Ok(stream) => {
                stream_opt = Some(stream);
                break;
            }
            Err(err) => {
                last_err = err.to_string();
                if attempt < 3 {
                    tokio::time::sleep(Duration::from_millis(120 * (attempt + 1))).await;
                }
            }
        }
    }

    let stream = stream_opt.ok_or_else(|| {
        format!(
            "Cannot connect to Chrome Native Messaging bridge socket ({}) ({last_err}). \
             Make sure a Chromium browser is running and the CdpBridge extension is enabled.",
            sock_path.display()
        )
    })?;
    stream
        .verify_peer()
        .map_err(|e| format!("Bridge socket peer verification failed: {e}"))?;
    Ok(stream)
}

async fn send_bridge_rpc_on_stream(
    stream: &mut IpcStream,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let io_timeout = crate::tools::client_timeout(method, &params);
    let req_id = Uuid::new_v4().to_string();
    let payload = json!({
        "id": req_id,
        "method": method,
        "params": params
    });
    tokio::time::timeout(Duration::from_secs(10), write_framed(stream, &payload))
        .await
        .map_err(|_| "Timed out writing request to bridge socket".to_string())?
        .map_err(|e| format!("Failed writing request to bridge socket: {e}"))?;

    let resp = tokio::time::timeout(io_timeout, read_framed(stream))
        .await
        .map_err(|_| {
            format!(
                "Timed out after {}s waiting for bridge socket response to '{method}'",
                io_timeout.as_secs()
            )
        })?
        .map_err(|e| format!("Failed reading response from bridge socket: {e}"))?
        .ok_or_else(|| "Chrome bridge closed connection unexpectedly".to_string())?;

    Ok(resp)
}

pub async fn call_bridge_raw(
    sock_path: &Path,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let mut stream = connect_bridge_stream(sock_path).await?;
    send_bridge_rpc_on_stream(&mut stream, method, params).await
}

fn mcp_error_text(msg: impl Into<String>) -> Value {
    json!({
        "isError": true,
        "content": [{ "type": "text", "text": msg.into() }]
    })
}

fn stamp_tabs_and_groups(obj: &mut Map<String, Value>, host: &HostEndpoint) {
    obj.insert("browserId".to_string(), json!(host.instance_id));
    obj.insert("browser".to_string(), json!(host.browser));
    obj.insert("browserName".to_string(), json!(host.browser_name));
    if !host.profile_name.is_empty() {
        obj.insert("profileName".to_string(), json!(host.profile_name));
    }
    for list_key in ["tabs", "tabGroups"] {
        if let Some(Value::Array(items)) = obj.get_mut(list_key) {
            for item in items {
                if let Some(item_obj) = item.as_object_mut() {
                    item_obj.insert("browserId".to_string(), json!(host.instance_id));
                    item_obj.insert("browser".to_string(), json!(host.browser));
                }
            }
        }
    }
}

fn parse_non_negative_tab_id(val: &Value, field_name: &str) -> Result<i64, String> {
    let Some(id) = val.as_i64() else {
        return Err(format!(
            "Invalid '{field_name}' parameter: expected integer tab ID, got {val}"
        ));
    };
    if id < 0 {
        return Err(format!(
            "Invalid '{field_name}' parameter: tab ID must be non-negative, got {id}"
        ));
    }
    Ok(id)
}

fn version_at_least(raw: &str, min: (u64, u64, u64)) -> bool {
    let trimmed = raw.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let Some(major) = parts.next().and_then(|p| p.parse::<u64>().ok()) else {
        return false;
    };
    let minor = parts
        .next()
        .and_then(|p| p.parse::<u64>().ok())
        .unwrap_or(0);
    let patch = parts
        .next()
        .and_then(|p| {
            let digits: String = p.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<u64>().ok()
        })
        .unwrap_or(0);
    (major, minor, patch) >= min
}

/// Validates and normalizes `cdpbridge_tabs` arguments before routing to Chrome.
/// Returns `Ok(Some(ids))` when `action == "close"` targets multiple tabs (`ids.len() > 1`).
fn prepare_cdpbridge_tabs_args(args: &mut Value) -> Result<Option<Vec<i64>>, String> {
    let Some(obj) = args.as_object_mut() else {
        return Ok(None);
    };
    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("list")
        .to_string();

    if action == "close" {
        let mut ids: Vec<i64> = Vec::new();
        if let Some(raw_id) = obj.get("tabId")
            && !raw_id.is_null()
        {
            let id = parse_non_negative_tab_id(raw_id, "tabId")?;
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        if let Some(raw_ids) = obj.get("tabIds")
            && !raw_ids.is_null()
        {
            let Some(arr) = raw_ids.as_array() else {
                return Err(
                    "cdpbridge_tabs(action='close') expects 'tabIds' to be an array of integer tab IDs"
                        .to_string(),
                );
            };
            for item in arr {
                let id = parse_non_negative_tab_id(item, "tabIds[]")?;
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
        if ids.is_empty() {
            return Err(
                "cdpbridge_tabs(action='close') requires explicit 'tabId' or non-empty 'tabIds' (never falls back to the active tab)"
                    .to_string(),
            );
        }
        if ids.len() == 1 {
            // Always populate `tabId` for single-tab close so older extensions (< 0.2.18)
            // never fall back to closing the active tab when `tabIds: [id]` is passed.
            obj.insert("tabId".to_string(), json!(ids[0]));
            obj.insert("tabIds".to_string(), json!([ids[0]]));
            return Ok(None);
        }
        obj.remove("tabId");
        obj.insert("tabIds".to_string(), json!(ids));
        return Ok(Some(ids));
    }

    if action == "activate" {
        if let Some(raw_ids) = obj.get("tabIds")
            && !raw_ids.is_null()
        {
            return Err(
                "cdpbridge_tabs(action='activate') expects a single 'tabId', not 'tabIds'"
                    .to_string(),
            );
        }
        obj.remove("tabIds");
        let Some(raw_id) = obj.get("tabId") else {
            return Err(
                "cdpbridge_tabs(action='activate') requires explicit integer 'tabId' (never falls back to the active tab)"
                    .to_string(),
            );
        };
        if raw_id.is_null() {
            return Err(
                "cdpbridge_tabs(action='activate') requires explicit integer 'tabId' (never falls back to the active tab)"
                    .to_string(),
            );
        }
        let id = parse_non_negative_tab_id(raw_id, "tabId")?;
        obj.insert("tabId".to_string(), json!(id));
    }

    Ok(None)
}

async fn prepare_file_upload_args(args: &mut Value) -> Result<(), String> {
    let obj = args
        .as_object_mut()
        .ok_or_else(|| "cdpbridge_file_upload requires an object of arguments".to_string())?;
    let target_ok = obj
        .get("target")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !target_ok {
        return Err("cdpbridge_file_upload requires non-empty string 'target'".to_string());
    }
    let raw_files = obj
        .get("files")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| "cdpbridge_file_upload requires non-empty array 'files'".to_string())?;
    let canonical_paths =
        tokio::task::spawn_blocking(move || validate_local_upload_files(&raw_files))
            .await
            .map_err(|e| format!("Local file validation task failed: {e}"))??;
    obj.insert(
        "files".to_string(),
        Value::Array(canonical_paths.into_iter().map(Value::String).collect()),
    );
    obj.insert("__filesValidated".to_string(), Value::Bool(true));
    Ok(())
}

fn extract_browser_selector(args: &mut Value) -> Result<Option<String>, String> {
    let Some(obj) = args.as_object_mut() else {
        return Ok(None);
    };
    let Some(raw) = obj.remove("browser") else {
        return Ok(None);
    };
    match raw {
        Value::Null => Ok(None),
        Value::String(s) => {
            let trimmed = s.trim();
            Ok((!trimmed.is_empty()).then_some(trimmed.to_string()))
        }
        other => Err(format!(
            "Invalid 'browser' parameter: expected string, got {other}"
        )),
    }
}

const HOST_CACHE_TTL: Duration = Duration::from_millis(2500);

struct CachedHosts {
    started_at: Instant,
    hosts: Vec<HostEndpoint>,
}

struct HostCacheState {
    generation: u64,
    entries: HashMap<DiscoveryTarget, CachedHosts>,
}

impl HostCacheState {
    fn store(
        &mut self,
        target: &DiscoveryTarget,
        hosts: &[HostEndpoint],
        started_at: Instant,
        observed_gen: u64,
    ) {
        if self.generation != observed_gen {
            return;
        }
        if let Some(existing) = self.entries.get(target)
            && existing.started_at > started_at
        {
            return;
        }
        if hosts.is_empty() {
            self.generation = self.generation.wrapping_add(1);
            self.entries.remove(target);
            return;
        }
        if self.entries.len() > 64 {
            self.entries
                .retain(|_, v| v.started_at.elapsed() < HOST_CACHE_TTL);
        }
        self.entries.insert(
            target.clone(),
            CachedHosts {
                started_at,
                hosts: hosts.to_vec(),
            },
        );
    }

    fn invalidate(&mut self, target: &DiscoveryTarget) {
        self.generation = self.generation.wrapping_add(1);
        self.entries.remove(target);
    }
}

fn host_cache() -> &'static StdMutex<HostCacheState> {
    static CACHE: OnceLock<StdMutex<HostCacheState>> = OnceLock::new();
    CACHE.get_or_init(|| {
        StdMutex::new(HostCacheState {
            generation: 0,
            entries: HashMap::new(),
        })
    })
}

fn current_host_cache_gen() -> u64 {
    host_cache().lock().map(|s| s.generation).unwrap_or(0)
}

fn store_host_cache(
    target: &DiscoveryTarget,
    hosts: &[HostEndpoint],
    started_at: Instant,
    observed_gen: u64,
) {
    if let Ok(mut state) = host_cache().lock() {
        state.store(target, hosts, started_at, observed_gen);
    }
}

fn invalidate_host_cache(target: &DiscoveryTarget) {
    if let Ok(mut state) = host_cache().lock() {
        state.invalidate(target);
    }
}

async fn discover_hosts_fresh(target: &DiscoveryTarget) -> Vec<HostEndpoint> {
    let started_at = Instant::now();
    let observed_gen = current_host_cache_gen();
    let hosts = discover_hosts(target).await;
    store_host_cache(target, &hosts, started_at, observed_gen);
    hosts
}

async fn discover_hosts_cached(target: &DiscoveryTarget) -> (Vec<HostEndpoint>, bool) {
    if let Ok(state) = host_cache().lock()
        && let Some(entry) = state.entries.get(target)
        && entry.started_at.elapsed() < HOST_CACHE_TTL
        && !entry.hosts.is_empty()
    {
        return (entry.hosts.clone(), true);
    }
    (discover_hosts_fresh(target).await, false)
}

async fn list_all_browsers(target: &DiscoveryTarget) -> Value {
    let hosts = discover_hosts_fresh(target).await;
    let summaries: Vec<Value> = hosts.iter().map(HostEndpoint::to_summary_json).collect();
    let payload = json!({
        "count": summaries.len(),
        "browsers": summaries,
    });
    json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string())
        }]
    })
}

async fn aggregate_tabs_across_hosts(hosts: Vec<HostEndpoint>, args: Value) -> Value {
    let fallback_entries: Vec<Value> = hosts.iter().map(HostEndpoint::to_summary_json).collect();
    let host_count = fallback_entries.len();
    let mut set = JoinSet::new();
    for (idx, host) in hosts.into_iter().enumerate() {
        let req_args = args.clone();
        set.spawn(async move {
            let res = call_bridge_raw(&host.socket_path, "cdpbridge_tabs", req_args).await;
            (idx, host, res)
        });
    }

    let mut completed: Vec<Option<(HostEndpoint, Result<Value, String>)>> = vec![None; host_count];
    let mut join_errors: Vec<String> = Vec::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((idx, host, res)) => {
                if idx < host_count {
                    completed[idx] = Some((host, res));
                }
            }
            Err(err) => {
                join_errors.push(format!("Host query task failed: {err}"));
            }
        }
    }

    let mut browser_entries = Vec::with_capacity(host_count);
    let mut all_tabs = Vec::new();
    let mut all_groups = Vec::new();
    let mut success_count = 0usize;

    for (idx, maybe_item) in completed.into_iter().enumerate() {
        let Some((host, res)) = maybe_item else {
            let mut entry = fallback_entries[idx].clone();
            let err_text = if !join_errors.is_empty() {
                join_errors.remove(0)
            } else {
                "Host query task failed".to_string()
            };
            if let Some(eobj) = entry.as_object_mut() {
                eobj.insert("ok".to_string(), json!(false));
                eobj.insert("error".to_string(), json!(err_text));
            }
            browser_entries.push(entry);
            continue;
        };

        let mut entry = host.to_summary_json();
        match res {
            Ok(mut resp) if resp.get("ok").and_then(Value::as_bool) == Some(true) => {
                success_count += 1;
                let mut result = resp
                    .as_object_mut()
                    .and_then(|o| o.remove("result"))
                    .unwrap_or_else(|| json!({}));
                if let Some(obj) = result.as_object_mut() {
                    if let Some(tabs) = obj.get_mut("tabs").and_then(Value::as_array_mut) {
                        for t in tabs.iter_mut() {
                            if let Some(to) = t.as_object_mut() {
                                to.insert("browserId".to_string(), json!(host.instance_id));
                                to.insert("browser".to_string(), json!(host.browser));
                            }
                        }
                        if let Some(eobj) = entry.as_object_mut() {
                            eobj.insert("tabCount".to_string(), json!(tabs.len()));
                        }
                        all_tabs.append(tabs);
                    }
                    if let Some(groups) = obj.get_mut("tabGroups").and_then(Value::as_array_mut) {
                        for g in groups.iter_mut() {
                            if let Some(go) = g.as_object_mut() {
                                go.insert("browserId".to_string(), json!(host.instance_id));
                                go.insert("browser".to_string(), json!(host.browser));
                            }
                        }
                        if let Some(eobj) = entry.as_object_mut() {
                            eobj.insert("tabGroupCount".to_string(), json!(groups.len()));
                        }
                        all_groups.append(groups);
                    }
                }
                if let Some(eobj) = entry.as_object_mut() {
                    eobj.insert("ok".to_string(), json!(true));
                }
            }
            Ok(resp) => {
                let err_text = resp
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown bridge error");
                if let Some(eobj) = entry.as_object_mut() {
                    eobj.insert("ok".to_string(), json!(false));
                    eobj.insert("error".to_string(), json!(err_text));
                }
            }
            Err(err) => {
                if let Some(eobj) = entry.as_object_mut() {
                    eobj.insert("ok".to_string(), json!(false));
                    eobj.insert("error".to_string(), json!(err));
                }
            }
        }
        browser_entries.push(entry);
    }

    let combined = json!({
        "multiBrowser": true,
        "browsers": browser_entries,
        "tabs": all_tabs,
        "tabGroups": all_groups,
    });
    let mut out = json!({
        "content": [{
            "type": "text",
            "text": serde_json::to_string_pretty(&combined).unwrap_or_else(|_| combined.to_string())
        }]
    });
    if success_count == 0
        && let Some(obj) = out.as_object_mut()
    {
        obj.insert("isError".to_string(), json!(true));
    }
    out
}

async fn close_tabs_sequentially(
    first_stream: IpcStream,
    socket_path: &Path,
    close_ids: Vec<i64>,
    host_for_stamp: Option<&HostEndpoint>,
    cache_target: Option<&DiscoveryTarget>,
) -> Value {
    let mut first_stream = Some(first_stream);
    let mut closed_ids: Vec<i64> = Vec::with_capacity(close_ids.len());
    for tab_id in close_ids {
        let single_args = json!({ "action": "close", "tabId": tab_id });
        let rpc_res = if let Some(mut stream) = first_stream.take() {
            send_bridge_rpc_on_stream(&mut stream, "cdpbridge_tabs", single_args).await
        } else {
            call_bridge_raw(socket_path, "cdpbridge_tabs", single_args).await
        };
        match rpc_res {
            Ok(resp) if resp.get("ok").and_then(Value::as_bool) == Some(true) => {
                closed_ids.push(tab_id);
            }
            Ok(resp) => {
                let err_text = resp
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Unknown bridge error");
                return mcp_error_text(format!(
                    "Failed closing tab {tab_id} (closed so far: {closed_ids:?}): {err_text}"
                ));
            }
            Err(err) => {
                if let Some(target) = cache_target {
                    invalidate_host_cache(target);
                }
                return mcp_error_text(format!(
                    "Failed closing tab {tab_id} (closed so far: {closed_ids:?}): {err}"
                ));
            }
        }
    }
    let mut res_obj = Map::new();
    res_obj.insert("closedTabIds".to_string(), json!(closed_ids));
    if let Some(host) = host_for_stamp {
        stamp_tabs_and_groups(&mut res_obj, host);
    }
    format_bridge_result_to_mcp(json!({ "ok": true, "result": Value::Object(res_obj) }))
}

async fn call_bridge_tool_target(
    target: &DiscoveryTarget,
    tool_name: &str,
    mut args: Value,
) -> Value {
    let browser_sel = match extract_browser_selector(&mut args) {
        Ok(sel) => sel,
        Err(err) => return mcp_error_text(err),
    };

    if tool_name == "cdpbridge_file_upload"
        && let Err(err) = prepare_file_upload_args(&mut args).await
    {
        return mcp_error_text(err);
    }

    let multi_close_ids: Option<Vec<i64>> = if tool_name == "cdpbridge_tabs" {
        match prepare_cdpbridge_tabs_args(&mut args) {
            Ok(ids) => ids,
            Err(err) => return mcp_error_text(err),
        }
    } else {
        None
    };

    let tabs_action: Option<String> = if tool_name == "cdpbridge_tabs" {
        args.get("action")
            .and_then(Value::as_str)
            .map(str::to_string)
    } else {
        None
    };

    if tool_name == "cdpbridge_tabs" && tabs_action.as_deref() == Some("browsers") {
        return list_all_browsers(target).await;
    }

    if let DiscoveryTarget::SingleSocket(sock_path) = target {
        let mut stream = match connect_bridge_stream(sock_path).await {
            Ok(s) => s,
            Err(err) => return mcp_error_text(err),
        };
        let probed_endpoint = if browser_sel.is_some() || multi_close_ids.is_some() {
            match probe_endpoint_on_stream(&mut stream, sock_path, false).await {
                Ok(ep) => Some(ep),
                Err(err) => {
                    if let Some(ref sel) = browser_sel {
                        return mcp_error_text(format!(
                            "Failed to query bridge status for browser '{sel}': {err}"
                        ));
                    }
                    // Could not confirm extension >= 0.2.18 on this stream; reconnect cleanly and
                    // fall back to explicit single-tab closes so active tab is never closed.
                    stream = match connect_bridge_stream(sock_path).await {
                        Ok(s) => s,
                        Err(conn_err) => return mcp_error_text(conn_err),
                    };
                    None
                }
            }
        } else {
            None
        };
        if let Some(ref sel) = browser_sel
            && let Some(ref ep) = probed_endpoint
        {
            let single_list = [ep.clone()];
            if let Err(err) = resolve_host(&single_list, Some(sel)) {
                return mcp_error_text(err);
            }
        }
        if let Some(close_ids) = multi_close_ids {
            let supports_batch = probed_endpoint
                .as_ref()
                .is_some_and(|ep| !ep.is_legacy && version_at_least(&ep.code_version, (0, 2, 18)));
            if !supports_batch {
                return close_tabs_sequentially(stream, sock_path, close_ids, None, None).await;
            }
        }
        return match send_bridge_rpc_on_stream(&mut stream, tool_name, args).await {
            Ok(resp) => format_bridge_result_to_mcp(resp),
            Err(err) => mcp_error_text(err),
        };
    }

    let is_tabs_list =
        tool_name == "cdpbridge_tabs" && matches!(tabs_action.as_deref(), None | Some("list"));
    let (mut hosts, mut from_cache) = if is_tabs_list {
        (discover_hosts_fresh(target).await, false)
    } else {
        discover_hosts_cached(target).await
    };
    if hosts.is_empty() {
        return mcp_error_text(resolve_host(&hosts, browser_sel.as_deref()).unwrap_err());
    }

    // Aggregated multi-browser listing when action='list' (or omitted) and no browser selector was passed.
    if is_tabs_list && browser_sel.is_none() && hosts.len() > 1 {
        return aggregate_tabs_across_hosts(hosts, args).await;
    }

    let mut host = match resolve_host(&hosts, browser_sel.as_deref()) {
        Ok(h) => h.clone(),
        Err(err) => {
            if from_cache {
                invalidate_host_cache(target);
                hosts = discover_hosts_fresh(target).await;
                from_cache = false;
                match resolve_host(&hosts, browser_sel.as_deref()) {
                    Ok(h) => h.clone(),
                    Err(fresh_err) => return mcp_error_text(fresh_err),
                }
            } else {
                return mcp_error_text(err);
            }
        }
    };

    let connect_res = if from_cache && !host.is_legacy {
        connect_bridge_stream_once(&host.socket_path).await
    } else {
        connect_bridge_stream(&host.socket_path).await
    };
    let mut stream = match connect_res {
        Ok(s) => s,
        Err(err) => {
            if from_cache {
                // Only retry on pre-RPC connect failure; never retry after writing an RPC payload.
                invalidate_host_cache(target);
                hosts = discover_hosts_fresh(target).await;
                host = match resolve_host(&hosts, browser_sel.as_deref()) {
                    Ok(h) => h.clone(),
                    Err(fresh_err) => return mcp_error_text(fresh_err),
                };
                match connect_bridge_stream(&host.socket_path).await {
                    Ok(s) => s,
                    Err(fresh_err) => return mcp_error_text(fresh_err),
                }
            } else {
                return mcp_error_text(err);
            }
        }
    };

    if let Some(close_ids) = multi_close_ids
        && (host.is_legacy || !version_at_least(&host.code_version, (0, 2, 18)))
    {
        // Older extensions (< 0.2.18) only understand single `tabId` on action='close'.
        // Split into explicit single-tab close RPCs so they never fall back to the active tab.
        return close_tabs_sequentially(
            stream,
            &host.socket_path,
            close_ids,
            Some(&host),
            Some(target),
        )
        .await;
    }

    match send_bridge_rpc_on_stream(&mut stream, tool_name, args).await {
        Ok(mut resp) => {
            if resp.get("ok").and_then(Value::as_bool) == Some(true)
                && let Some(res_obj) = resp.get_mut("result").and_then(Value::as_object_mut)
            {
                if tool_name == "cdpbridge_tabs" {
                    stamp_tabs_and_groups(res_obj, &host);
                    if is_tabs_list {
                        res_obj.insert("browsers".to_string(), json!([host.to_summary_json()]));
                    }
                } else {
                    res_obj.insert("browserId".to_string(), json!(host.instance_id));
                }
            }
            format_bridge_result_to_mcp(resp)
        }
        Err(err) => {
            invalidate_host_cache(target);
            mcp_error_text(err)
        }
    }
}

fn take_string_field(obj: &mut Map<String, Value>, key: &str) -> Option<String> {
    if matches!(obj.get(key), Some(Value::String(_))) {
        match obj.remove(key) {
            Some(Value::String(s)) => Some(s),
            _ => None,
        }
    } else {
        None
    }
}

pub fn format_bridge_result_to_mcp(mut resp: Value) -> Value {
    let ok = resp.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if !ok {
        let err_text = resp
            .as_object_mut()
            .and_then(|o| take_string_field(o, "error"))
            .unwrap_or_else(|| resp.to_string());
        return json!({
            "isError": true,
            "content": [{ "type": "text", "text": err_text }]
        });
    }

    let mut result = resp
        .as_object_mut()
        .and_then(|o| o.remove("result"))
        .unwrap_or_else(|| json!({}));
    let mut content: Vec<Value> = Vec::new();
    let mut images: Vec<Value> = Vec::new();

    if let Some(obj) = result.as_object_mut() {
        if let Some(Value::Array(arr)) = obj.remove("_images") {
            for mut item in arr {
                if let Some(item_obj) = item.as_object_mut()
                    && let (Some(data), Some(mime)) = (
                        take_string_field(item_obj, "data"),
                        take_string_field(item_obj, "mimeType"),
                    )
                {
                    images.push(json!({
                        "type": "image",
                        "data": data,
                        "mimeType": mime
                    }));
                }
            }
        }

        // Emit large page tree / extracted text cleanly without JSON string escaping bloat.
        let large_text =
            take_string_field(obj, "pageContent").or_else(|| take_string_field(obj, "text"));

        if !obj.is_empty()
            && let Ok(meta_json) = serde_json::to_string_pretty(obj)
        {
            content.push(json!({ "type": "text", "text": meta_json }));
        }
        if let Some(body) = large_text {
            content.push(json!({ "type": "text", "text": body }));
        }
    } else if !result.is_null() {
        let text = match result {
            Value::String(s) => s,
            other => serde_json::to_string_pretty(&other).unwrap_or_default(),
        };
        content.push(json!({ "type": "text", "text": text }));
    }

    content.extend(images);
    if content.is_empty() {
        content.push(json!({ "type": "text", "text": "ok" }));
    }

    json!({ "content": content })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[tokio::test]
    async fn mcp_initialize_and_tools_list_without_chrome() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-unit");
        let sock = dir.join("missing.sock");

        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2024-11-05" }
        });
        let init_resp = handle_rpc_message(&sock, init_req, None).await.unwrap();
        assert_eq!(init_resp["result"]["serverInfo"]["name"], "cdpbridge");
        let instructions = init_resp["result"]["instructions"].as_str().unwrap();
        assert!(instructions.contains("groupTitle"));
        assert!(instructions.contains("groupId"));
        assert!(instructions.contains("Leave already-open user tabs untouched"));

        let list_req = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} });
        let list_resp = handle_rpc_message(&sock, list_req, None).await.unwrap();
        let tools = list_resp["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 19);

        let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert!(handle_rpc_message(&sock, notif, None).await.is_none());
    }

    #[tokio::test]
    async fn rejects_unknown_and_internal_tools_without_hitting_socket() {
        let sock = crate::protocol::test_temp_dir("cdpbridge-mcp-never");

        for bad_name in ["__bridge_status", "cdpbridge_nonexistent", ""] {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": { "name": bad_name, "arguments": {} }
            });
            let resp = handle_rpc_message(&sock, req, None).await.unwrap();
            assert_eq!(resp["id"], 10);
            assert_eq!(resp["error"]["code"], -32602);
        }
    }

    #[tokio::test]
    async fn validates_jsonrpc_and_tool_arguments_strictly() {
        let sock = crate::protocol::test_temp_dir("cdpbridge-mcp-val");

        // Non-object JSON-RPC message.
        for non_obj in [json!(123), json!("str"), json!([1, 2]), Value::Null] {
            let resp = handle_rpc_message(&sock, non_obj, None).await.unwrap();
            assert_eq!(resp["id"], Value::Null);
            assert_eq!(resp["error"]["code"], -32600);
        }

        // Missing / empty / non-string method.
        for bad_req in [
            json!({ "jsonrpc": "2.0", "id": 1 }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "" }),
            json!({ "jsonrpc": "2.0", "id": 3, "method": 42 }),
        ] {
            let resp = handle_rpc_message(&sock, bad_req, None).await.unwrap();
            assert_eq!(resp["error"]["code"], -32600);
        }

        // Non-object arguments rejected with -32602.
        for bad_args in [json!("abc"), json!([1]), json!(42), json!(true)] {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": { "name": "cdpbridge_tabs", "arguments": bad_args }
            });
            let resp = handle_rpc_message(&sock, req, None).await.unwrap();
            assert_eq!(resp["error"]["code"], -32602);
        }

        // Unknown RPC method returns -32601.
        let resp = handle_rpc_message(
            &sock,
            json!({ "jsonrpc": "2.0", "id": 5, "method": "resources/list" }),
            None,
        )
        .await
        .unwrap();
        assert_eq!(resp["error"]["code"], -32601);
    }

    #[tokio::test]
    async fn cdpbridge_js_eval_reset_without_code_and_null_arguments_accepted() {
        use crate::ipc::IpcListener;

        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-jseval");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");
        let (mut listener, _guard) = IpcListener::bind_for_test(&sock_path).unwrap();

        let srv = tokio::spawn(async move {
            let _keep = _guard;
            for _ in 0..2 {
                let mut stream = listener.accept().await.unwrap();
                let req = read_framed(&mut stream).await.unwrap().unwrap();
                write_framed(
                    &mut stream,
                    &json!({
                        "id": req["id"],
                        "ok": true,
                        "result": { "method": req["method"], "params": req["params"] }
                    }),
                )
                .await
                .unwrap();
            }
        });

        let js_eval_schema = crate::tools::definitions()
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "cdpbridge_js_eval")
            .unwrap();
        assert!(js_eval_schema["inputSchema"].get("required").is_none());

        // cdpbridge_js_eval with { "reset": true } without "code".
        let resp = handle_rpc_message(
            &sock_path,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "cdpbridge_js_eval", "arguments": { "reset": true } }
            }),
            None,
        )
        .await
        .unwrap();
        assert!(resp.get("error").is_none(), "unexpected error: {resp}");
        let body: Value =
            serde_json::from_str(resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(body["params"]["reset"], true);

        // Null arguments normalized to {}.
        let resp2 = handle_rpc_message(
            &sock_path,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "cdpbridge_tabs", "arguments": null }
            }),
            None,
        )
        .await
        .unwrap();
        let body2: Value =
            serde_json::from_str(resp2["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(body2["params"], json!({}));

        srv.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn converts_bridge_images_and_text_to_mcp_blocks() {
        let bridge_resp = json!({
            "id": "1",
            "ok": true,
            "result": {
                "tabId": 42,
                "width": 1280,
                "height": 720,
                "_images": [
                    { "data": "QUJD", "mimeType": "image/jpeg" }
                ]
            }
        });
        let mcp = format_bridge_result_to_mcp(bridge_resp);
        let blocks = mcp["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[1]["type"], "image");
        assert_eq!(blocks[1]["mimeType"], "image/jpeg");
        assert_eq!(blocks[1]["data"], "QUJD");
    }

    #[test]
    fn format_bridge_result_handles_errors_extracted_text_non_string_and_scalars() {
        // ok: false
        let err_mcp = format_bridge_result_to_mcp(json!({ "ok": false, "error": "tab crashed" }));
        assert_eq!(err_mcp["isError"], true);
        assert_eq!(err_mcp["content"][0]["text"], "tab crashed");

        // String pageContent extracted separately from metadata.
        let page_mcp = format_bridge_result_to_mcp(json!({
            "ok": true,
            "result": { "tabId": 1, "pageContent": "button [ref_1]" }
        }));
        let blocks = page_mcp["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 2);
        assert!(blocks[0]["text"].as_str().unwrap().contains("tabId"));
        assert_eq!(blocks[1]["text"], "button [ref_1]");

        // String text extracted separately.
        let txt_mcp = format_bridge_result_to_mcp(json!({
            "ok": true,
            "result": { "text": "hello world" }
        }));
        assert_eq!(txt_mcp["content"].as_array().unwrap().len(), 1);
        assert_eq!(txt_mcp["content"][0]["text"], "hello world");

        // Non-string pageContent preserved inside JSON metadata.
        let non_str = format_bridge_result_to_mcp(json!({
            "ok": true,
            "result": { "pageContent": { "count": 3 }, "tabId": 7 }
        }));
        let parsed: Value =
            serde_json::from_str(non_str["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(parsed["pageContent"]["count"], 3);
        assert_eq!(parsed["tabId"], 7);

        // Empty object -> "ok".
        let empty = format_bridge_result_to_mcp(json!({ "ok": true, "result": {} }));
        assert_eq!(empty["content"][0]["text"], "ok");

        // Scalar result.
        let scalar = format_bridge_result_to_mcp(json!({ "ok": true, "result": 42 }));
        assert_eq!(scalar["content"][0]["text"], "42");
    }

    #[tokio::test]
    async fn negotiates_modern_mcp_protocol_versions() {
        let sock = crate::protocol::test_temp_dir("cdpbridge-mcp-ver").join("b.sock");
        for (req_ver, expected) in [
            ("2025-11-25", "2025-11-25"),
            ("2025-06-18", "2025-06-18"),
            ("2025-03-26", "2025-03-26"),
            ("2024-11-05", "2024-11-05"),
            ("2026-01-01", "2025-11-25"),
        ] {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": req_ver }
            });
            let resp = handle_rpc_message(&sock, req, None).await.unwrap();
            assert_eq!(resp["result"]["protocolVersion"], expected);
        }
    }

    #[tokio::test]
    async fn serve_mcp_handles_concurrent_requests_without_blocking() {
        use crate::ipc::IpcListener;
        use std::io::BufRead;
        use tokio::sync::Notify;

        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-conc");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (mut listener, _guard) = IpcListener::bind_for_test(&sock_path).unwrap();
        let slow_entered = Arc::new(Notify::new());
        let release_slow = Arc::new(Notify::new());
        let slow_entered_srv = slow_entered.clone();
        let release_slow_srv = release_slow.clone();

        let dummy_srv = tokio::spawn(async move {
            let _keep = _guard;
            let mut stream = listener.accept().await.unwrap();
            let req = read_framed(&mut stream).await.unwrap().unwrap();
            slow_entered_srv.notify_one();
            release_slow_srv.notified().await;
            write_framed(
                &mut stream,
                &json!({ "id": req["id"], "ok": true, "result": { "done": true } }),
            )
            .await
            .unwrap();
        });

        let (stdin_read, mut stdin_write) = std::io::pipe().unwrap();
        let (stdout_read, stdout_write) = std::io::pipe().unwrap();
        let sock_srv = sock_path.clone();
        let mcp_task = tokio::spawn(async move {
            serve_mcp(stdin_read, stdout_write, sock_srv).await.unwrap();
        });

        // Start a slow tool call that blocks on the dummy bridge server.
        writeln!(
            stdin_write,
            "{}",
            json!({
                "jsonrpc": "2.0",
                "id": "slow",
                "method": "tools/call",
                "params": { "name": "cdpbridge_tabs", "arguments": { "action": "list" } }
            })
        )
        .unwrap();
        stdin_write.flush().unwrap();
        slow_entered.notified().await;

        // Send a ping while the slow call is still blocked; it must complete first!
        writeln!(
            stdin_write,
            "{}",
            json!({ "jsonrpc": "2.0", "id": "fast", "method": "ping" })
        )
        .unwrap();
        stdin_write.flush().unwrap();

        let (first_line, mut reader) = tokio::task::spawn_blocking(move || {
            let mut reader = BufReader::new(stdout_read);
            let mut first_line = String::new();
            reader.read_line(&mut first_line).unwrap();
            (first_line, reader)
        })
        .await
        .unwrap();
        let first_val: Value = serde_json::from_str(&first_line).unwrap();
        assert_eq!(first_val["id"], "fast");

        // Now unblock the slow call and verify it completes cleanly.
        release_slow.notify_one();
        let second_line = tokio::task::spawn_blocking(move || {
            let mut second_line = String::new();
            reader.read_line(&mut second_line).unwrap();
            second_line
        })
        .await
        .unwrap();
        let second_val: Value = serde_json::from_str(&second_line).unwrap();
        assert_eq!(second_val["id"], "slow");

        drop(stdin_write);
        mcp_task.await.unwrap();
        dummy_srv.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn broken_stdout_writer_aborts_serve_mcp_promptly() {
        use crate::ipc::IpcListener;
        use tokio::sync::Notify;

        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-stdout");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");
        let (mut listener, _guard) = IpcListener::bind_for_test(&sock_path).unwrap();

        let accepted = Arc::new(Notify::new());
        let accepted_srv = accepted.clone();
        let hold_srv = tokio::spawn(async move {
            let _keep = _guard;
            let mut stream = listener.accept().await.unwrap();
            let _ = read_framed(&mut stream).await;
            accepted_srv.notify_one();
            tokio::time::sleep(Duration::from_secs(30)).await;
        });

        let (stdin_read, mut stdin_write) = std::io::pipe().unwrap();
        let (stdout_read, stdout_write) = std::io::pipe().unwrap();
        let sock_srv = sock_path.clone();
        let mcp_task = tokio::spawn(async move {
            serve_mcp(stdin_read, stdout_write, sock_srv).await.unwrap();
        });

        // Start a slow request that would otherwise wait 300s+.
        writeln!(
            stdin_write,
            "{}",
            json!({
                "jsonrpc": "2.0",
                "id": "slow-1",
                "method": "tools/call",
                "params": {
                    "name": "cdpbridge_js_eval",
                    "arguments": { "code": "return 1", "timeoutMs": 300_000 }
                }
            })
        )
        .unwrap();
        stdin_write.flush().unwrap();
        accepted.notified().await;

        // Close stdout reader and trigger a fast ping response write -> BrokenPipe.
        drop(stdout_read);
        writeln!(
            stdin_write,
            "{}",
            json!({ "jsonrpc": "2.0", "id": "probe", "method": "ping" })
        )
        .unwrap();
        stdin_write.flush().unwrap();

        tokio::time::timeout(Duration::from_secs(2), mcp_task)
            .await
            .expect("serve_mcp must abort in-flight tasks promptly when stdout closes")
            .unwrap();

        hold_srv.abort();
        drop(stdin_write);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn notifications_cancelled_aborts_slow_inflight_call() {
        use crate::ipc::IpcListener;
        use std::io::BufRead;
        use tokio::sync::Notify;

        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-cancel");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");
        let (mut listener, _guard) = IpcListener::bind_for_test(&sock_path).unwrap();

        let entered = Arc::new(Notify::new());
        let entered_srv = entered.clone();
        let srv_task = tokio::spawn(async move {
            let _keep = _guard;
            let mut stream = listener.accept().await.unwrap();
            let _ = read_framed(&mut stream).await;
            entered_srv.notify_one();
            // Wait until cancelled client drops its stream (returns Ok(None)).
            let _ = read_framed(&mut stream).await;
        });

        let (stdin_read, mut stdin_write) = std::io::pipe().unwrap();
        let (stdout_read, stdout_write) = std::io::pipe().unwrap();
        let sock_srv = sock_path.clone();
        let mcp_task = tokio::spawn(async move {
            serve_mcp(stdin_read, stdout_write, sock_srv).await.unwrap();
        });

        // Launch slow request + wait for dummy server to receive it.
        writeln!(
            stdin_write,
            "{}",
            json!({
                "jsonrpc": "2.0",
                "id": "cancel-target",
                "method": "tools/call",
                "params": { "name": "cdpbridge_tabs", "arguments": { "action": "list" } }
            })
        )
        .unwrap();
        stdin_write.flush().unwrap();
        entered.notified().await;

        // Send malformed JSON first to also verify Parse error (-32700) path via serve_mcp.
        writeln!(stdin_write, "{{not valid json").unwrap();
        // Send notifications/cancelled for cancel-target.
        writeln!(
            stdin_write,
            "{}",
            json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": { "requestId": "cancel-target" }
            })
        )
        .unwrap();
        // Send a ping after cancelling.
        writeln!(
            stdin_write,
            "{}",
            json!({ "jsonrpc": "2.0", "id": "after-cancel", "method": "ping" })
        )
        .unwrap();
        drop(stdin_write);

        tokio::time::timeout(Duration::from_secs(2), mcp_task)
            .await
            .expect("serve_mcp must exit promptly once slow call is cancelled")
            .unwrap();
        srv_task.await.unwrap();

        let lines: Vec<Value> = BufReader::new(stdout_read)
            .lines()
            .map(|l| serde_json::from_str(&l.unwrap()).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["error"]["code"], -32700);
        assert_eq!(lines[1]["id"], "after-cancel");
        assert!(lines.iter().all(|v| v["id"] != "cancel-target"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn call_bridge_raw_times_out_on_silent_server() {
        use crate::ipc::IpcListener;

        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-to");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("silent.sock");
        let (mut listener, _guard) = IpcListener::bind_for_test(&sock_path).unwrap();

        let hold = tokio::spawn(async move {
            let _keep = _guard;
            let _stream = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(6)).await;
        });

        // __bridge_status uses a 5s socket read timeout.
        let err = call_bridge_raw(&sock_path, "__bridge_status", json!({}))
            .await
            .unwrap_err();
        assert!(err.contains("Timed out after 5s"), "unexpected err: {err}");

        hold.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn multi_browser_directory_discovery_aggregation_and_parallel_routing() {
        use tokio::sync::oneshot;

        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-multi");
        crate::protocol::ensure_private_dir(&dir).unwrap();

        let target = DiscoveryTarget::Directory {
            dir: dir.clone(),
            legacy_socket: None,
        };

        // Helper to spawn a mock native_host wired with a mock Extension loop.
        async fn spawn_mock_browser(
            sock: PathBuf,
            slug: &str,
            name: &str,
            profile_id: &str,
            profile_name: &str,
            tab_title: &str,
        ) -> (
            oneshot::Sender<()>,
            tokio::task::JoinHandle<()>,
            tokio::task::JoinHandle<()>,
        ) {
            let (to_r, mut to_w) = std::io::pipe().unwrap();
            let (mut from_r, from_w) = std::io::pipe().unwrap();
            let (sh_tx, sh_rx) = oneshot::channel::<()>();
            let ident = crate::protocol::BrowserIdentity {
                slug: slug.to_string(),
                name: name.to_string(),
                parent_pid: Some(5000),
            };
            let host_task = tokio::spawn(async move {
                crate::native_host::serve_streams_with_identity(
                    to_r,
                    from_w,
                    sock,
                    ident,
                    async move {
                        let _ = sh_rx.await;
                    },
                )
                .await
                .unwrap();
            });

            crate::protocol::write_native_message(
                &mut to_w,
                &json!({
                    "type": "extension_hello",
                    "version": "0.2.7",
                    "codeVersion": "0.2.7",
                    "extensionId": crate::protocol::DEFAULT_EXTENSION_ID,
                    "profileId": profile_id,
                    "profileName": profile_name,
                }),
            )
            .unwrap();

            let label = format!("{slug}:{profile_name}");
            let title = tab_title.to_string();
            let ext_task = tokio::task::spawn_blocking(move || {
                while let Ok(Some(msg)) = crate::protocol::read_native_message(&mut from_r) {
                    if msg.get("type").and_then(Value::as_str) == Some("host_ack") {
                        continue;
                    }
                    let id = msg["id"].clone();
                    let method = msg["method"].as_str().unwrap_or("");
                    let result = match method {
                        "cdpbridge_tabs" => json!({
                            "tabs": [{ "id": 1, "title": title, "url": "https://example.com" }],
                            "tabGroups": []
                        }),
                        "cdpbridge_get_text" => json!({
                            "text": format!("from {label}: {title}")
                        }),
                        _ => json!({ "echo": method }),
                    };
                    let _ = crate::protocol::write_native_message(
                        &mut to_w,
                        &json!({ "id": id, "ok": true, "result": result }),
                    );
                }
            });

            (sh_tx, host_task, ext_task)
        }

        let sock1 = dir.join("chrome-1-aa11.sock");
        let sock2 = dir.join("brave-2-bb22.sock");
        let (sh1, h1, e1) = spawn_mock_browser(
            sock1.clone(),
            "chrome",
            "Google Chrome",
            "aa110000",
            "Work",
            "Work Tab",
        )
        .await;
        let (sh2, h2, e2) = spawn_mock_browser(
            sock2.clone(),
            "brave",
            "Brave",
            "bb220000",
            "Personal",
            "Personal Tab",
        )
        .await;

        for _ in 0..40 {
            if sock1.exists() && sock2.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        // Wait briefly for both extension_hello frames to land.
        tokio::time::sleep(Duration::from_millis(40)).await;

        // 1. action='browsers' lists both connected browsers.
        let b_resp = handle_rpc_message_target(
            &target,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "cdpbridge_tabs", "arguments": { "action": "browsers" } }
            }),
            None,
        )
        .await
        .unwrap();
        let b_val: Value =
            serde_json::from_str(b_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(b_val["count"], 2);
        let ids: Vec<&str> = b_val["browsers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["browserId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["brave-bb22", "chrome-aa11"]);

        // 2. action='list' without 'browser' aggregates tabs across BOTH browsers in parallel.
        let list_resp = handle_rpc_message_target(
            &target,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "cdpbridge_tabs", "arguments": { "action": "list" } }
            }),
            None,
        )
        .await
        .unwrap();
        let list_val: Value =
            serde_json::from_str(list_resp["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(list_val["multiBrowser"], true);
        assert_eq!(list_val["tabs"].as_array().unwrap().len(), 2);

        // 3. Tool call WITHOUT 'browser' fails loudly with available choices when >=2 live.
        let amb_resp = handle_rpc_message_target(
            &target,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "cdpbridge_get_text", "arguments": {} }
            }),
            None,
        )
        .await
        .unwrap();
        assert_eq!(amb_resp["result"]["isError"], true);
        let amb_msg = amb_resp["result"]["content"][0]["text"].as_str().unwrap();
        assert!(amb_msg.contains("chrome-aa11") && amb_msg.contains("brave-bb22"));

        // 4. Concurrent targeted calls route to each browser simultaneously!
        let (r_chrome, r_brave) = tokio::join!(
            handle_rpc_message_target(
                &target,
                json!({
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": { "name": "cdpbridge_get_text", "arguments": { "browser": "chrome-aa11" } }
                }),
                None,
            ),
            handle_rpc_message_target(
                &target,
                json!({
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": { "name": "cdpbridge_get_text", "arguments": { "browser": "Personal" } }
                }),
                None,
            )
        );
        let chrome_blocks = r_chrome.unwrap()["result"]["content"]
            .as_array()
            .unwrap()
            .clone();
        assert!(
            chrome_blocks[0]["text"]
                .as_str()
                .unwrap()
                .contains("chrome-aa11")
        );
        assert_eq!(chrome_blocks[1]["text"], "from chrome:Work: Work Tab");

        let brave_blocks = r_brave.unwrap()["result"]["content"]
            .as_array()
            .unwrap()
            .clone();
        assert!(
            brave_blocks[0]["text"]
                .as_str()
                .unwrap()
                .contains("brave-bb22")
        );
        assert_eq!(brave_blocks[1]["text"], "from brave:Personal: Personal Tab");

        // 5. Shut down Chrome; now only Brave remains -> calling WITHOUT 'browser' succeeds automatically!
        let _ = sh1.send(());
        h1.await.unwrap();
        e1.await.unwrap();

        let single_resp = handle_rpc_message_target(
            &target,
            json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": { "name": "cdpbridge_get_text", "arguments": {} }
            }),
            None,
        )
        .await
        .unwrap();
        assert!(single_resp["result"].get("isError").is_none());
        let single_blocks = single_resp["result"]["content"].as_array().unwrap();
        assert_eq!(
            single_blocks[1]["text"],
            "from brave:Personal: Personal Tab"
        );

        let _ = sh2.send(());
        h2.await.unwrap();
        e2.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn l5_initialize_instructions_document_active_and_collapsed_defaults() {
        let target = DiscoveryTarget::SingleSocket(PathBuf::from("/tmp/nonexistent-l5.sock"));
        let resp = handle_rpc_message_target(
            &target,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2024-11-05" }
            }),
            None,
        )
        .await
        .unwrap();
        let inst = resp["result"]["instructions"].as_str().unwrap();
        assert!(inst.contains("active=false"));
        assert!(inst.contains("collapsed=true"));
    }

    #[tokio::test]
    async fn m4_single_socket_validates_browser_selector_on_same_stream() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-m4");
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("single.sock");

        let (mut listener, _guard) = crate::ipc::IpcListener::bind_for_test(&sock).unwrap();
        let calls_seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls_seen_srv = Arc::clone(&calls_seen);

        let server = tokio::spawn(async move {
            let _keep = _guard;
            for _ in 0..2 {
                let mut stream = listener.accept().await.unwrap();
                let mut conn_calls = 0usize;
                while let Ok(Some(req)) = crate::protocol::read_framed(&mut stream).await {
                    let id = req["id"].clone();
                    let method = req["method"].as_str().unwrap_or("");
                    if method == "__bridge_status" {
                        let _ = crate::protocol::write_framed(
                            &mut stream,
                            &json!({
                                "id": id,
                                "ok": true,
                                "result": {
                                    "hostVersion": "0.2.3",
                                    "instanceId": "chrome-aa11",
                                    "browser": "chrome",
                                    "browserName": "Google Chrome",
                                    "profileId": "aa11",
                                    "profileName": "Work"
                                }
                            }),
                        )
                        .await;
                    } else {
                        conn_calls += 1;
                        calls_seen_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let _ = crate::protocol::write_framed(
                            &mut stream,
                            &json!({ "id": id, "ok": true, "result": { "text": "ok" } }),
                        )
                        .await;
                    }
                    let _ = conn_calls;
                }
            }
        });

        let target = DiscoveryTarget::SingleSocket(sock.clone());

        // Mismatched browser must return isError=true without forwarding tool call.
        let mismatch =
            call_bridge_tool_target(&target, "cdpbridge_get_text", json!({ "browser": "brave" }))
                .await;
        assert_eq!(mismatch["isError"], true);
        assert_eq!(calls_seen.load(std::sync::atomic::Ordering::SeqCst), 0);

        // Matching browser proceeds on the same connection.
        let matched = call_bridge_tool_target(
            &target,
            "cdpbridge_get_text",
            json!({ "browser": "chrome-aa11" }),
        )
        .await;
        assert!(matched.get("isError").is_none());
        assert_eq!(calls_seen.load(std::sync::atomic::Ordering::SeqCst), 1);

        server.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn m7_aggregate_tabs_sets_is_error_only_when_all_hosts_fail() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-m7");
        std::fs::create_dir_all(&dir).unwrap();

        let good_sock = dir.join("good.sock");
        let bad_sock1 = dir.join("bad1.sock");
        let bad_sock2 = dir.join("bad2.sock");
        // Bind nothing on bad sockets? Wait: connecting to missing socket fails immediately instead of 4x120ms retry, even faster!
        let (mut good_listener, _guard) =
            crate::ipc::IpcListener::bind_for_test(&good_sock).unwrap();
        let good_srv = tokio::spawn(async move {
            let _keep = _guard;
            let mut stream = good_listener.accept().await.unwrap();
            let req = crate::protocol::read_framed(&mut stream)
                .await
                .unwrap()
                .unwrap();
            crate::protocol::write_framed(
                &mut stream,
                &json!({
                    "id": req["id"],
                    "ok": true,
                    "result": {
                        "tabs": [{ "id": 1, "title": "Good" }],
                        "tabGroups": []
                    }
                }),
            )
            .await
            .unwrap();
        });

        let mk_host = |id: &str, sock: PathBuf| HostEndpoint {
            instance_id: id.into(),
            browser: "chrome".into(),
            browser_name: "Chrome".into(),
            profile_id: "0001".into(),
            profile_name: id.into(),
            extension_id: "ext".into(),
            host_version: "0.2.3".into(),
            extension_version: "0.2.11".into(),
            code_version: "0.2.11".into(),
            host_pid: Some(1),
            parent_pid: Some(1),
            connected_since_epoch_ms: 1,
            pending_requests: 0,
            socket_path: sock,
            is_legacy: false,
        };

        // 1. All fail -> isError: true
        let all_fail = aggregate_tabs_across_hosts(
            vec![
                mk_host("chrome-bad1", bad_sock1.clone()),
                mk_host("chrome-bad2", bad_sock2),
            ],
            json!({ "action": "list" }),
        )
        .await;
        assert_eq!(all_fail["isError"], true);

        // 2. Partial success -> no isError, both browser entries present
        let partial = aggregate_tabs_across_hosts(
            vec![
                mk_host("chrome-good", good_sock),
                mk_host("chrome-bad1", bad_sock1),
            ],
            json!({ "action": "list" }),
        )
        .await;
        assert!(partial.get("isError").is_none());
        let parsed: Value =
            serde_json::from_str(partial["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(parsed["browsers"].as_array().unwrap().len(), 2);
        assert_eq!(parsed["browsers"][0]["ok"], true);
        assert_eq!(parsed["browsers"][1]["ok"], false);
        assert_eq!(parsed["tabs"].as_array().unwrap().len(), 1);

        good_srv.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn l4_duplicate_inflight_jsonrpc_id_is_rejected_without_overwriting() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-l4");
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("slow.sock");
        let (mut listener, _guard) = crate::ipc::IpcListener::bind_for_test(&sock).unwrap();

        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let srv = tokio::spawn(async move {
            let _keep = _guard;
            let mut stream = listener.accept().await.unwrap();
            let req = crate::protocol::read_framed(&mut stream)
                .await
                .unwrap()
                .unwrap();
            let _ = release_rx.await;
            let _ = crate::protocol::write_framed(
                &mut stream,
                &json!({ "id": req["id"], "ok": true, "result": { "text": "first" } }),
            )
            .await;
        });

        let (in_r, mut in_w) = std::io::pipe().unwrap();
        let (out_r, out_w) = std::io::pipe().unwrap();
        let target = DiscoveryTarget::SingleSocket(sock);

        let mcp_task = tokio::spawn(async move {
            serve_mcp_target(in_r, out_w, target)
                .await
                .map_err(|e| e.to_string())
        });

        let req1 = json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": { "name": "cdpbridge_get_text", "arguments": {} }
        });
        let dup = json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "ping"
        });
        writeln!(in_w, "{}", req1).unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
        writeln!(in_w, "{}", dup).unwrap();
        in_w.flush().unwrap();

        // First line out should be -32600 error for duplicate id=99 while original request continues.
        let mut reader = BufReader::new(out_r);
        let first_out = tokio::task::spawn_blocking(move || {
            let mut l1 = String::new();
            reader.read_line(&mut l1).unwrap();
            (reader, l1)
        })
        .await
        .unwrap();
        let v1: Value = serde_json::from_str(&first_out.1).unwrap();
        assert_eq!(v1["id"], 99);
        assert_eq!(v1["error"]["code"], -32600);

        let _ = release_tx.send(());
        drop(in_w);

        let second_out = tokio::task::spawn_blocking(move || {
            let mut reader = first_out.0;
            let mut l2 = String::new();
            reader.read_line(&mut l2).unwrap();
            l2
        })
        .await
        .unwrap();
        let v2: Value = serde_json::from_str(&second_out).unwrap();
        assert_eq!(v2["id"], 99);
        assert!(v2.get("result").is_some());

        srv.await.unwrap();
        mcp_task.await.unwrap().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn file_upload_validates_and_canonicalizes_local_paths() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-upload-test");
        std::fs::create_dir_all(&dir).unwrap();
        let real_file = dir.join("sample.txt");
        std::fs::write(&real_file, "hello upload").unwrap();
        #[cfg(unix)]
        let upload_input_path = {
            let link_file = dir.join("link.txt");
            std::os::unix::fs::symlink(&real_file, &link_file).unwrap();
            link_file
        };
        #[cfg(not(unix))]
        let upload_input_path = real_file.clone();
        let canonical_real_raw = std::fs::canonicalize(&real_file)
            .unwrap()
            .into_os_string()
            .into_string()
            .unwrap();
        #[cfg(windows)]
        let canonical_real = crate::protocol::strip_windows_verbatim_prefix(&canonical_real_raw);
        #[cfg(not(windows))]
        let canonical_real = canonical_real_raw;

        // Missing socket: invalid inputs must fail BEFORE attempting socket connection.
        let bad_sock = dir.join("missing.sock");
        for bad_args in [
            json!({ "target": "input[type=file]", "files": [] }),
            json!({ "target": "input[type=file]", "files": [dir.join("nope.txt").to_string_lossy()] }),
            json!({ "target": "input[type=file]", "files": [dir.to_string_lossy()] }),
            json!({ "target": "", "files": [real_file.to_string_lossy()] }),
        ] {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "cdpbridge_file_upload", "arguments": bad_args }
            });
            let resp = handle_rpc_message(&bad_sock, req, None).await.unwrap();
            assert_eq!(resp["result"]["isError"], true);
            let txt = resp["result"]["content"][0]["text"].as_str().unwrap();
            assert!(
                !txt.contains("bridge socket"),
                "should reject invalid file upload args before connecting: {txt}"
            );
        }

        // Check double-slash tilde (~//...) does NOT escape home dir into root filesystem.
        let escaped_tilde = crate::protocol::expand_local_path("~//etc/passwd").unwrap();
        let home_path = crate::protocol::home_dir().unwrap();
        assert!(
            escaped_tilde.starts_with(&home_path),
            "~//... must remain rooted under HOME, got {}",
            escaped_tilde.display()
        );

        // Unreadable file (000 permissions) must be rejected before connecting when non-root.
        let unreadable = dir.join("no-read.txt");
        std::fs::write(&unreadable, "secret").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o000)).unwrap();
            if crate::protocol::current_euid() != Some(0) {
                let req = json!({
                    "jsonrpc": "2.0",
                    "id": 99,
                    "method": "tools/call",
                    "params": {
                        "name": "cdpbridge_file_upload",
                        "arguments": { "target": "#f", "files": [unreadable.to_string_lossy()] }
                    }
                });
                let resp = handle_rpc_message(&bad_sock, req, None).await.unwrap();
                assert_eq!(resp["result"]["isError"], true);
                let txt = resp["result"]["content"][0]["text"].as_str().unwrap();
                assert!(
                    txt.contains("not readable"),
                    "expected unreadable error, got: {txt}"
                );
            }
            let _ = std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o600));
        }

        // Valid path (symlink on Unix) must be canonicalized before forwarding to Chrome bridge.
        let sock = dir.join("bridge.sock");
        let (mut listener, _guard) = crate::ipc::IpcListener::bind_for_test(&sock).unwrap();
        let srv = tokio::spawn(async move {
            let _keep = _guard;
            let mut stream = listener.accept().await.unwrap();
            let req = crate::protocol::read_framed(&mut stream)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(req["method"], "cdpbridge_file_upload");
            assert_eq!(req["params"]["__filesValidated"], true);
            let files = req["params"]["files"].as_array().unwrap();
            assert_eq!(files.len(), 1);
            assert_eq!(files[0].as_str().unwrap(), canonical_real);
            crate::protocol::write_framed(
                &mut stream,
                &json!({
                    "id": req["id"],
                    "ok": true,
                    "result": { "ok": true, "count": 1, "files": [canonical_real] }
                }),
            )
            .await
            .unwrap();
        });

        let ok_req = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "cdpbridge_file_upload",
                "arguments": {
                    "target": "ref_3",
                    "files": [upload_input_path.to_string_lossy()]
                }
            }
        });
        let resp = handle_rpc_message(&sock, ok_req, None).await.unwrap();
        assert!(resp["result"].get("isError").is_none());
        srv.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn host_discovery_cache_reuses_probe_and_recovers_on_stale_socket() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = crate::protocol::test_temp_dir("cdpbridge-cache-test");
        std::fs::create_dir_all(&dir).unwrap();
        let sock1 = dir.join("chrome-1111-aaaa.sock");
        let sock2 = dir.join("chrome-2222-bbbb.sock");

        let status_probes_1 = Arc::new(AtomicUsize::new(0));
        let status_probes_1_srv = Arc::clone(&status_probes_1);
        let (mut listener1, guard1) = crate::ipc::IpcListener::bind_for_test(&sock1).unwrap();
        let (stop1_tx, mut stop1_rx) = tokio::sync::oneshot::channel::<()>();
        let srv1 = tokio::spawn(async move {
            let _keep = guard1;
            loop {
                tokio::select! {
                    _ = &mut stop1_rx => break,
                    acc = listener1.accept() => {
                        let Ok(mut stream) = acc else { break; };
                        let probes = Arc::clone(&status_probes_1_srv);
                        tokio::spawn(async move {
                            while let Ok(Some(req)) = crate::protocol::read_framed(&mut stream).await {
                                let method = req["method"].as_str().unwrap_or("");
                                let resp = if method == "__bridge_status" {
                                    probes.fetch_add(1, Ordering::SeqCst);
                                    json!({
                                        "id": req["id"],
                                        "ok": true,
                                        "result": {
                                            "browser": "chrome",
                                            "browserName": "Google Chrome",
                                            "instanceId": "chrome-1111",
                                            "profileId": "1111aaaa",
                                            "hostPid": 1111,
                                            "hostVersion": "0.2.5",
                                            "connectedSinceEpochMs": 100
                                        }
                                    })
                                } else {
                                    json!({
                                        "id": req["id"],
                                        "ok": true,
                                        "result": { "text": "from-srv1" }
                                    })
                                };
                                let _ = crate::protocol::write_framed(&mut stream, &resp).await;
                            }
                        });
                    }
                }
            }
        });

        let target = DiscoveryTarget::Directory {
            dir: dir.clone(),
            legacy_socket: None,
        };

        let make_req = |id: i32| {
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": { "name": "cdpbridge_get_text", "arguments": {} }
            })
        };

        // 1st call: cold cache -> 1 status probe + tool RPC.
        let r1 = handle_rpc_message_target(&target, make_req(1), None)
            .await
            .unwrap();
        assert!(r1["result"].get("isError").is_none());
        assert_eq!(status_probes_1.load(Ordering::SeqCst), 1);

        // 2nd call within TTL: cache hit -> still 1 status probe!
        let r2 = handle_rpc_message_target(&target, make_req(2), None)
            .await
            .unwrap();
        assert!(r2["result"].get("isError").is_none());
        assert_eq!(status_probes_1.load(Ordering::SeqCst), 1);

        // Kill srv1 & remove sock1, start srv2 on sock2 -> stale cache connect fails & auto-recovers.
        let _ = stop1_tx.send(());
        srv1.await.unwrap();
        let _ = std::fs::remove_file(&sock1);

        let (mut listener2, guard2) = crate::ipc::IpcListener::bind_for_test(&sock2).unwrap();
        let srv2 = tokio::spawn(async move {
            let _keep = guard2;
            for _ in 0..2 {
                let mut stream = listener2.accept().await.unwrap();
                let req = crate::protocol::read_framed(&mut stream)
                    .await
                    .unwrap()
                    .unwrap();
                let resp = if req["method"] == "__bridge_status" {
                    json!({
                        "id": req["id"],
                        "ok": true,
                        "result": {
                            "browser": "chrome",
                            "browserName": "Google Chrome",
                            "instanceId": "chrome-2222",
                            "profileId": "2222bbbb",
                            "hostPid": 2222,
                            "hostVersion": "0.2.5",
                            "connectedSinceEpochMs": 200
                        }
                    })
                } else {
                    json!({
                        "id": req["id"],
                        "ok": true,
                        "result": { "text": "from-srv2" }
                    })
                };
                let _ = crate::protocol::write_framed(&mut stream, &resp).await;
            }
        });

        let failover_start = Instant::now();
        let r3 = handle_rpc_message_target(&target, make_req(3), None)
            .await
            .unwrap();
        assert!(
            failover_start.elapsed() < Duration::from_millis(450),
            "stale cached socket failover must not stall 720ms on connect backoff (took {:?})",
            failover_start.elapsed()
        );
        assert!(r3["result"].get("isError").is_none());
        let has_srv2_text = r3["result"]["content"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["text"].as_str().is_some_and(|s| s.contains("from-srv2")));
        assert!(has_srv2_text, "expected from-srv2 in MCP content: {r3}");

        // Generation guard: stale probe started before invalidation must NOT overwrite cache.
        let stale_gen = current_host_cache_gen();
        let stale_time = Instant::now();
        invalidate_host_cache(&target);
        store_host_cache(&target, &[], stale_time, stale_gen);
        let stale_ep = HostEndpoint {
            instance_id: "chrome-stale".to_string(),
            browser: "chrome".to_string(),
            browser_name: "Google Chrome".to_string(),
            profile_id: "0000".to_string(),
            profile_name: String::new(),
            extension_id: String::new(),
            host_version: "0.2.6".to_string(),
            extension_version: String::new(),
            code_version: String::new(),
            host_pid: Some(9999),
            parent_pid: None,
            connected_since_epoch_ms: 1,
            pending_requests: 0,
            socket_path: sock1.clone(),
            is_legacy: false,
        };
        store_host_cache(&target, &[stale_ep], stale_time, stale_gen);
        {
            let state = host_cache().lock().unwrap();
            assert!(
                !state.entries.contains_key(&target),
                "stale generation must not repopulate invalidated cache"
            );
        }

        srv2.await.unwrap();
        invalidate_host_cache(&target);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdout_peer_close_aborts_inflight_without_ping_and_cancels_native_host() {
        use tokio::sync::oneshot;

        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-eof-cancel");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (to_host_read, _to_host_write) = std::io::pipe().unwrap();
        let (mut from_host_read, from_host_write) = std::io::pipe().unwrap();
        let (sh_tx, sh_rx) = oneshot::channel::<()>();

        let host_sock = sock_path.clone();
        let host_task = tokio::spawn(async move {
            crate::native_host::serve_streams_with_shutdown(
                to_host_read,
                from_host_write,
                host_sock,
                async move {
                    let _ = sh_rx.await;
                },
            )
            .await
            .unwrap();
        });

        for _ in 0..40 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert!(sock_path.exists());

        let (stdin_read, mut stdin_write) = std::io::pipe().unwrap();
        let (stdout_read, stdout_write) = std::io::pipe().unwrap();
        let mcp_sock = sock_path.clone();
        let mcp_task = tokio::spawn(async move {
            serve_mcp(stdin_read, stdout_write, mcp_sock).await.unwrap();
        });

        // Start a slow tool call that would otherwise linger up to 335s.
        writeln!(
            stdin_write,
            "{}",
            json!({
                "jsonrpc": "2.0",
                "id": "slow-crash",
                "method": "tools/call",
                "params": {
                    "name": "cdpbridge_js_eval",
                    "arguments": { "code": "return 1", "timeoutMs": 300_000 }
                }
            })
        )
        .unwrap();
        stdin_write.flush().unwrap();

        let (mut from_host_read, forwarded) = tokio::task::spawn_blocking(move || {
            let msg = crate::protocol::read_native_message(&mut from_host_read)
                .unwrap()
                .unwrap();
            (from_host_read, msg)
        })
        .await
        .unwrap();
        assert_eq!(forwarded["method"], "cdpbridge_js_eval");

        // Simulate client crash: close BOTH stdin and stdout pipes WITHOUT sending any ping or notifications/cancelled!
        drop(stdout_read);
        drop(stdin_write);

        tokio::time::timeout(Duration::from_secs(2), mcp_task)
            .await
            .expect("serve_mcp must exit promptly on stdout peer close without any follow-up ping")
            .unwrap();

        let cancel_msg = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::task::spawn_blocking(move || {
                crate::protocol::read_native_message(&mut from_host_read)
                    .unwrap()
                    .unwrap()
            }),
        )
        .await
        .expect("native_host must send cancel to Chrome when mcp_server aborts on peer close")
        .unwrap();
        assert_eq!(cancel_msg["type"], "cancel");
        assert_eq!(cancel_msg["id"], forwarded["id"]);

        // Regular file stdout (EPERM on epoll) must gracefully fall back without aborting valid requests.
        let out_file_path = dir.join("stdout.jsonl");
        let out_file = std::fs::File::create(&out_file_path).unwrap();
        let (file_in_r, mut file_in_w) = std::io::pipe().unwrap();
        writeln!(
            file_in_w,
            "{}",
            json!({ "jsonrpc": "2.0", "id": "file-ping", "method": "ping" })
        )
        .unwrap();
        drop(file_in_w);
        serve_mcp(file_in_r, out_file, sock_path.clone())
            .await
            .unwrap();
        let file_out: Value =
            serde_json::from_str(std::fs::read_to_string(&out_file_path).unwrap().trim()).unwrap();
        assert_eq!(file_out["id"], "file-ping");

        let _ = sh_tx.send(());
        host_task.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn notifications_cancelled_propagates_cancel_through_native_host() {
        use tokio::sync::oneshot;

        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-nh-cancel");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (to_host_read, _to_host_write) = std::io::pipe().unwrap();
        let (mut from_host_read, from_host_write) = std::io::pipe().unwrap();
        let (sh_tx, sh_rx) = oneshot::channel::<()>();

        let host_sock = sock_path.clone();
        let host_task = tokio::spawn(async move {
            crate::native_host::serve_streams_with_shutdown(
                to_host_read,
                from_host_write,
                host_sock,
                async move {
                    let _ = sh_rx.await;
                },
            )
            .await
            .unwrap();
        });

        for _ in 0..40 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert!(sock_path.exists());

        let (stdin_read, mut stdin_write) = std::io::pipe().unwrap();
        let (stdout_read, stdout_write) = std::io::pipe().unwrap();
        let mcp_sock = sock_path.clone();
        let mcp_task = tokio::spawn(async move {
            serve_mcp(stdin_read, stdout_write, mcp_sock).await.unwrap();
        });

        writeln!(
            stdin_write,
            "{}",
            json!({
                "jsonrpc": "2.0",
                "id": "cancel-e2e",
                "method": "tools/call",
                "params": {
                    "name": "cdpbridge_wait",
                    "arguments": { "text": "never", "timeoutMs": 300_000 }
                }
            })
        )
        .unwrap();
        stdin_write.flush().unwrap();

        let (mut from_host_read, forwarded) = tokio::task::spawn_blocking(move || {
            let msg = crate::protocol::read_native_message(&mut from_host_read)
                .unwrap()
                .unwrap();
            (from_host_read, msg)
        })
        .await
        .unwrap();
        assert_eq!(forwarded["method"], "cdpbridge_wait");

        writeln!(
            stdin_write,
            "{}",
            json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": { "requestId": "cancel-e2e" }
            })
        )
        .unwrap();
        writeln!(
            stdin_write,
            "{}",
            json!({ "jsonrpc": "2.0", "id": "still-alive", "method": "ping" })
        )
        .unwrap();
        stdin_write.flush().unwrap();

        let cancel_msg = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::task::spawn_blocking(move || {
                crate::protocol::read_native_message(&mut from_host_read)
                    .unwrap()
                    .unwrap()
            }),
        )
        .await
        .expect("notifications/cancelled must propagate cancel frame to native_host")
        .unwrap();
        assert_eq!(cancel_msg["type"], "cancel");
        assert_eq!(cancel_msg["id"], forwarded["id"]);

        drop(stdin_write);
        tokio::time::timeout(Duration::from_secs(2), mcp_task)
            .await
            .expect("serve_mcp must finish cleanly after cancel and stdin EOF")
            .unwrap();

        let lines: Vec<Value> = BufReader::new(stdout_read)
            .lines()
            .map(|l| serde_json::from_str(&l.unwrap()).unwrap())
            .collect();
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["id"], "still-alive");

        let _ = sh_tx.send(());
        host_task.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_host_cache_orders_started_at_before_empty_and_bumps_generation_on_empty() {
        let target = DiscoveryTarget::SingleSocket(PathBuf::from(format!(
            "/tmp/cdpbridge-cache-order-{}.sock",
            Uuid::new_v4()
        )));
        let mk_ep = |id: &str| HostEndpoint {
            instance_id: id.to_string(),
            browser: "chrome".to_string(),
            browser_name: "Google Chrome".to_string(),
            profile_id: "1111".to_string(),
            profile_name: String::new(),
            extension_id: String::new(),
            host_version: env!("CARGO_PKG_VERSION").to_string(),
            extension_version: String::new(),
            code_version: String::new(),
            host_pid: Some(100),
            parent_pid: None,
            connected_since_epoch_ms: 1,
            pending_requests: 0,
            socket_path: PathBuf::from("/tmp/x.sock"),
            is_legacy: false,
        };

        let mut state = HostCacheState {
            generation: 0,
            entries: HashMap::new(),
        };

        // 1. An older empty probe finishing after a newer valid probe must NOT evict the valid cache.
        let gen1 = state.generation;
        let t_old = Instant::now();
        std::thread::sleep(Duration::from_millis(2));
        let t_new = Instant::now();

        state.store(&target, &[mk_ep("chrome-new")], t_new, gen1);
        state.store(&target, &[], t_old, gen1);
        let entry = state
            .entries
            .get(&target)
            .expect("older empty probe must not evict newer valid cache entry");
        assert_eq!(entry.hosts[0].instance_id, "chrome-new");
        assert_eq!(state.generation, gen1);

        // 2. A newer empty probe clears the entry AND bumps generation so an older stale probe cannot repopulate.
        let gen2 = state.generation;
        let t_stale = Instant::now();
        std::thread::sleep(Duration::from_millis(2));
        let t_empty = Instant::now();

        state.store(&target, &[], t_empty, gen2);
        assert_ne!(
            state.generation, gen2,
            "empty discovery must bump cache generation"
        );
        state.store(&target, &[mk_ep("chrome-stale")], t_stale, gen2);
        assert!(
            !state.entries.contains_key(&target),
            "older stale probe must not repopulate after newer empty probe"
        );
    }

    #[tokio::test]
    async fn cdpbridge_tabs_close_and_activate_validate_explicit_ids_and_handle_legacy_multi_close()
    {
        use crate::ipc::IpcListener;

        let dir = crate::protocol::test_temp_dir("cdpbridge-mcp-tabs-close");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        // 1. Validation errors must fail immediately without even touching a socket.
        for bad_args in [
            json!({ "action": "close" }),
            json!({ "action": "close", "tabIds": [] }),
            json!({ "action": "close", "tabIds": "123" }),
            json!({ "action": "close", "tabIds": [-1] }),
            json!({ "action": "close", "tabId": "abc" }),
            json!({ "action": "activate" }),
            json!({ "action": "activate", "tabIds": [10] }),
            json!({ "action": "activate", "tabId": null }),
        ] {
            let resp = handle_rpc_message(
                &sock_path,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": { "name": "cdpbridge_tabs", "arguments": bad_args }
                }),
                None,
            )
            .await
            .unwrap();
            assert_eq!(
                resp["result"]["isError"], true,
                "expected validation error for args={bad_args}, got {resp}"
            );
        }

        // 2. Single-element tabIds normalizes to include tabId for older-extension safety.
        let (mut listener, guard) = IpcListener::bind_for_test(&sock_path).unwrap();
        let srv = tokio::spawn(async move {
            let _keep = guard;
            let mut stream = listener.accept().await.unwrap();
            let req = read_framed(&mut stream).await.unwrap().unwrap();
            write_framed(
                &mut stream,
                &json!({
                    "id": req["id"],
                    "ok": true,
                    "result": { "received": req["params"] }
                }),
            )
            .await
            .unwrap();
        });

        let resp_single = handle_rpc_message(
            &sock_path,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "cdpbridge_tabs", "arguments": { "action": "close", "tabIds": [321] } }
            }),
            None,
        )
        .await
        .unwrap();
        srv.await.unwrap();
        let parsed: Value = serde_json::from_str(
            resp_single["result"]["content"][0]["text"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(parsed["received"]["tabId"], 321);
        assert_eq!(parsed["received"]["tabIds"], json!([321]));

        // 3. Multi-close against older extension (< 0.2.18) splits into sequential single-tabId closes.
        let multi_dir = dir.join("multi");
        std::fs::create_dir_all(&multi_dir).unwrap();
        let old_sock = multi_dir.join("chrome-999-aaaa.sock");
        let (mut old_listener, old_guard) = IpcListener::bind_for_test(&old_sock).unwrap();
        let old_srv = tokio::spawn(async move {
            let _keep = old_guard;
            let mut close_payloads: Vec<Value> = Vec::new();
            loop {
                let Ok(mut stream) = old_listener.accept().await else {
                    break;
                };
                let Ok(Some(req)) = read_framed(&mut stream).await else {
                    continue;
                };
                let method = req["method"].as_str().unwrap_or("");
                if method == "__bridge_status" {
                    write_framed(
                        &mut stream,
                        &json!({
                            "id": req["id"],
                            "ok": true,
                            "result": {
                                "browser": "chrome",
                                "browserName": "Google Chrome",
                                "profileId": "aaaa",
                                "hostVersion": "0.2.9",
                                "extensionInfo": {
                                    "version": "0.2.17",
                                    "codeVersion": "0.2.17"
                                },
                                "connected": true
                            }
                        }),
                    )
                    .await
                    .unwrap();
                } else if method == "cdpbridge_tabs" {
                    close_payloads.push(req["params"].clone());
                    let closed_id = req["params"]["tabId"].as_i64().unwrap();
                    write_framed(
                        &mut stream,
                        &json!({
                            "id": req["id"],
                            "ok": true,
                            "result": { "closedTabId": closed_id }
                        }),
                    )
                    .await
                    .unwrap();
                    if close_payloads.len() == 2 {
                        return close_payloads;
                    }
                }
            }
            close_payloads
        });

        let target = DiscoveryTarget::Directory {
            dir: multi_dir.clone(),
            legacy_socket: None,
        };
        let multi_resp = call_bridge_tool_target(
            &target,
            "cdpbridge_tabs",
            json!({ "action": "close", "tabIds": [101, 102, 101] }),
        )
        .await;
        let received = old_srv.await.unwrap();
        assert_eq!(received.len(), 2);
        assert_eq!(received[0], json!({ "action": "close", "tabId": 101 }));
        assert_eq!(received[1], json!({ "action": "close", "tabId": 102 }));
        let multi_parsed: Value =
            serde_json::from_str(multi_resp["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(multi_parsed["closedTabIds"], json!([101, 102]));

        // 4. Modern extension (>= 0.2.18) receives a single batched tabIds close without splitting.
        let modern_dir = dir.join("modern");
        std::fs::create_dir_all(&modern_dir).unwrap();
        let modern_sock = modern_dir.join("chrome-1000-bbbb.sock");
        let (mut modern_listener, modern_guard) = IpcListener::bind_for_test(&modern_sock).unwrap();
        let modern_srv = tokio::spawn(async move {
            let _keep = modern_guard;
            loop {
                let Ok(mut stream) = modern_listener.accept().await else {
                    break;
                };
                let Ok(Some(req)) = read_framed(&mut stream).await else {
                    continue;
                };
                let method = req["method"].as_str().unwrap_or("");
                if method == "__bridge_status" {
                    write_framed(
                        &mut stream,
                        &json!({
                            "id": req["id"],
                            "ok": true,
                            "result": {
                                "browser": "chrome",
                                "browserName": "Google Chrome",
                                "profileId": "bbbb",
                                "hostVersion": "0.2.10",
                                "extensionInfo": {
                                    "version": "0.2.18",
                                    "codeVersion": "0.2.18"
                                },
                                "connected": true
                            }
                        }),
                    )
                    .await
                    .unwrap();
                } else if method == "cdpbridge_tabs" {
                    let params = req["params"].clone();
                    write_framed(
                        &mut stream,
                        &json!({
                            "id": req["id"],
                            "ok": true,
                            "result": { "closedTabIds": [201, 202] }
                        }),
                    )
                    .await
                    .unwrap();
                    return params;
                }
            }
            Value::Null
        });

        let modern_target = DiscoveryTarget::Directory {
            dir: modern_dir.clone(),
            legacy_socket: None,
        };
        let modern_resp = call_bridge_tool_target(
            &modern_target,
            "cdpbridge_tabs",
            json!({ "action": "close", "tabIds": [201, 202, 201] }),
        )
        .await;
        let modern_params = modern_srv.await.unwrap();
        assert_eq!(
            modern_params,
            json!({ "action": "close", "tabIds": [201, 202] })
        );
        let modern_parsed: Value =
            serde_json::from_str(modern_resp["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(modern_parsed["closedTabIds"], json!([201, 202]));

        // 5. SingleSocket mode against older extension (< 0.2.18) also splits multi-tab close safely.
        let single_legacy_sock = dir.join("single-legacy.sock");
        let (mut single_listener, single_guard) =
            IpcListener::bind_for_test(&single_legacy_sock).unwrap();
        let single_srv = tokio::spawn(async move {
            let _keep = single_guard;
            let mut close_payloads: Vec<Value> = Vec::new();
            loop {
                let Ok(mut stream) = single_listener.accept().await else {
                    break;
                };
                while let Ok(Some(req)) = read_framed(&mut stream).await {
                    let method = req["method"].as_str().unwrap_or("");
                    if method == "__bridge_status" {
                        write_framed(
                            &mut stream,
                            &json!({
                                "id": req["id"],
                                "ok": true,
                                "result": {
                                    "browser": "chrome",
                                    "browserName": "Google Chrome",
                                    "extensionInfo": {
                                        "version": "0.2.17",
                                        "codeVersion": "0.2.17"
                                    },
                                    "connected": true
                                }
                            }),
                        )
                        .await
                        .unwrap();
                    } else if method == "cdpbridge_tabs" {
                        close_payloads.push(req["params"].clone());
                        let closed_id = req["params"]["tabId"].as_i64().unwrap();
                        write_framed(
                            &mut stream,
                            &json!({
                                "id": req["id"],
                                "ok": true,
                                "result": { "closedTabId": closed_id }
                            }),
                        )
                        .await
                        .unwrap();
                        if close_payloads.len() == 2 {
                            return close_payloads;
                        }
                    }
                }
            }
            close_payloads
        });

        let single_target = DiscoveryTarget::SingleSocket(single_legacy_sock.clone());
        let single_resp = call_bridge_tool_target(
            &single_target,
            "cdpbridge_tabs",
            json!({ "action": "close", "tabIds": [301, 302] }),
        )
        .await;
        let single_received = single_srv.await.unwrap();
        assert_eq!(single_received.len(), 2);
        assert_eq!(
            single_received[0],
            json!({ "action": "close", "tabId": 301 })
        );
        assert_eq!(
            single_received[1],
            json!({ "action": "close", "tabId": 302 })
        );
        let single_parsed: Value =
            serde_json::from_str(single_resp["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(single_parsed["closedTabIds"], json!([301, 302]));

        assert!(version_at_least("0.2.18", (0, 2, 18)));
        assert!(version_at_least("0.3.0", (0, 2, 18)));
        assert!(!version_at_least("0.2.17", (0, 2, 18)));
        assert!(!version_at_least("", (0, 2, 18)));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
