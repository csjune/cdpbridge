use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::sync::{RwLock, mpsc, oneshot, watch};
use uuid::Uuid;

use crate::ipc::{IpcListener, IpcStream};
use crate::protocol::{
    BrowserIdentity, ChunkAssembler, classify_browser_from_hello, detect_parent_browser,
    ensure_private_dir, explicit_socket_override, join_thread_with_timeout, read_framed,
    read_native_message, socket_dir, validate_local_upload_files, write_framed,
    write_native_message,
};
use crate::registry::compute_instance_id;

enum HostEvent {
    Message(Value),
    ChromeEof,
    ChromeReadError(String),
    ChromeWriteError(String),
}

struct BridgeState {
    to_chrome: std::sync::Mutex<Option<mpsc::UnboundedSender<Value>>>,
    pending: std::sync::Mutex<HashMap<String, oneshot::Sender<Value>>>,
    extension_info: RwLock<Option<Value>>,
    browser_identity: RwLock<BrowserIdentity>,
    host_pid: u32,
    connected_since_epoch_ms: u64,
    socket_path: PathBuf,
    #[cfg(test)]
    host_timeout_override: Option<Duration>,
}

impl BridgeState {
    fn send_to_chrome(&self, msg: Value) -> bool {
        let guard = self.to_chrome.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = guard.as_ref() {
            tx.send(msg).is_ok()
        } else {
            false
        }
    }

    fn close_chrome_tx(&self) {
        let mut guard = self.to_chrome.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }
}

struct PendingRequestGuard {
    state: Arc<BridgeState>,
    bridge_id: Option<String>,
}

impl PendingRequestGuard {
    fn disarm(&mut self) {
        self.bridge_id = None;
    }
}

impl Drop for PendingRequestGuard {
    fn drop(&mut self) {
        if let Some(id) = self.bridge_id.take() {
            let mut pending = self.state.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.remove(&id);
        }
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn build_instance_socket_path(dir: &Path, slug: &str) -> PathBuf {
    let pid = std::process::id();
    let short = &Uuid::new_v4().simple().to_string()[..4];
    let candidate = dir.join(format!("{slug}-{pid}-{short}.sock"));
    if cfg!(windows) || candidate.as_os_str().len() < 92 {
        candidate
    } else {
        dir.join(format!("s-{pid}-{short}.sock"))
    }
}

async fn wait_terminate_signal() {
    #[cfg(unix)]
    {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
            return;
        }
    }
    std::future::pending::<()>().await;
}

pub async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let browser_identity = detect_parent_browser();
    let sock_path = if let Some(explicit) = explicit_socket_override() {
        explicit
    } else {
        let dir = socket_dir();
        ensure_private_dir(&dir)?;
        build_instance_socket_path(&dir, &browser_identity.slug)
    };
    serve_streams_with_identity(
        std::io::stdin(),
        std::io::stdout(),
        sock_path,
        browser_identity,
        std::future::pending(),
    )
    .await
}

#[cfg(test)]
pub async fn serve_streams<R, W>(
    stdin_reader: R,
    stdout_writer: W,
    sock_path: PathBuf,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
{
    serve_streams_with_shutdown(
        stdin_reader,
        stdout_writer,
        sock_path,
        std::future::pending(),
    )
    .await
}

#[cfg(test)]
pub async fn serve_streams_with_shutdown<R, W, F>(
    stdin_reader: R,
    stdout_writer: W,
    sock_path: PathBuf,
    shutdown_fut: F,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
    F: std::future::Future<Output = ()> + Send,
{
    serve_streams_with_identity(
        stdin_reader,
        stdout_writer,
        sock_path,
        detect_parent_browser(),
        shutdown_fut,
    )
    .await
}

pub async fn serve_streams_with_identity<R, W, F>(
    stdin_reader: R,
    stdout_writer: W,
    sock_path: PathBuf,
    browser_identity: BrowserIdentity,
    shutdown_fut: F,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
    F: std::future::Future<Output = ()> + Send,
{
    serve_streams_internal(
        stdin_reader,
        stdout_writer,
        sock_path,
        browser_identity,
        shutdown_fut,
        #[cfg(test)]
        None,
    )
    .await
}

async fn serve_streams_internal<R, W, F>(
    stdin_reader: R,
    stdout_writer: W,
    sock_path: PathBuf,
    browser_identity: BrowserIdentity,
    shutdown_fut: F,
    #[cfg(test)] host_timeout_override: Option<Duration>,
) -> Result<(), Box<dyn std::error::Error>>
where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
    F: std::future::Future<Output = ()> + Send,
{
    let (mut listener, guard) = IpcListener::bind_private(&sock_path).await?;
    eprintln!(
        "[cdpbridge] native-host listening on {}",
        sock_path.display()
    );

    let (to_chrome_tx, mut to_chrome_rx) = mpsc::unbounded_channel::<Value>();
    let (host_event_tx, mut host_event_rx) = mpsc::unbounded_channel::<HostEvent>();

    // Dedicated OS thread for Chrome stdout Native Messaging writes.
    let writer_tx = host_event_tx.clone();
    let writer_handle = std::thread::Builder::new()
        .name("chrome-stdout-writer".into())
        .spawn(move || {
            let mut writer = stdout_writer;
            while let Some(msg) = to_chrome_rx.blocking_recv() {
                if let Err(err) = write_native_message(&mut writer, &msg) {
                    eprintln!("[cdpbridge] stdout write error: {err}");
                    let _ = writer_tx.send(HostEvent::ChromeWriteError(err.to_string()));
                    break;
                }
            }
        })?;

    // Dedicated OS thread for Chrome stdin Native Messaging reads + chunk reassembly.
    let reader_tx = host_event_tx.clone();
    let reader_handle = std::thread::Builder::new()
        .name("chrome-stdin-reader".into())
        .spawn(move || {
            let mut reader = stdin_reader;
            let mut assembler = ChunkAssembler::new();
            loop {
                match read_native_message(&mut reader) {
                    Ok(Some(raw)) => match assembler.push(raw) {
                        Ok(Some(msg)) => {
                            if reader_tx.send(HostEvent::Message(msg)).is_err() {
                                break;
                            }
                        }
                        Ok(None) => continue,
                        Err(err) => {
                            eprintln!("[cdpbridge] chunk assembly error: {err}");
                        }
                    },
                    Ok(None) => {
                        let _ = reader_tx.send(HostEvent::ChromeEof);
                        break;
                    }
                    Err(err) => {
                        let _ = reader_tx.send(HostEvent::ChromeReadError(err.to_string()));
                        break;
                    }
                }
            }
        })?;
    drop(host_event_tx);

    let state = Arc::new(BridgeState {
        to_chrome: std::sync::Mutex::new(Some(to_chrome_tx)),
        pending: std::sync::Mutex::new(HashMap::new()),
        extension_info: RwLock::new(None),
        browser_identity: RwLock::new(browser_identity),
        host_pid: std::process::id(),
        connected_since_epoch_ms: now_epoch_ms(),
        socket_path: sock_path,
        #[cfg(test)]
        host_timeout_override,
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let term_fut = wait_terminate_signal();
    tokio::pin!(term_fut);
    tokio::pin!(shutdown_fut);

    let mut stdin_closed = false;
    let mut client_tasks = tokio::task::JoinSet::new();

    loop {
        tokio::select! {
            event = host_event_rx.recv() => {
                match event {
                    Some(HostEvent::Message(msg)) => {
                        handle_chrome_message(&state, msg).await;
                    }
                    Some(HostEvent::ChromeEof) => {
                        eprintln!("[cdpbridge] Chrome stdin closed (EOF); shutting down");
                        stdin_closed = true;
                        break;
                    }
                    Some(HostEvent::ChromeReadError(err)) => {
                        eprintln!("[cdpbridge] Chrome stdin read error: {err}");
                        stdin_closed = true;
                        break;
                    }
                    Some(HostEvent::ChromeWriteError(err)) => {
                        eprintln!("[cdpbridge] Chrome stdout write error: {err}");
                        break;
                    }
                    None => {
                        stdin_closed = true;
                        break;
                    }
                }
            }
            accept_res = listener.accept() => {
                match accept_res {
                    Ok(stream) => {
                        let client_state = Arc::clone(&state);
                        let client_shutdown = shutdown_rx.clone();
                        client_tasks.spawn(async move {
                            if let Err(err) = handle_ipc_client(client_state, stream, client_shutdown).await {
                                eprintln!("[cdpbridge] client error: {err}");
                            }
                        });
                    }
                    Err(err) => {
                        eprintln!("[cdpbridge] ipc accept error: {err}");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
            Some(res) = client_tasks.join_next(), if !client_tasks.is_empty() => {
                if let Err(err) = res
                    && !err.is_cancelled() {
                        eprintln!("[cdpbridge] client task panic: {err}");
                    }
            }
            _ = tokio::signal::ctrl_c() => {
                eprintln!("[cdpbridge] received SIGINT; shutting down");
                break;
            }
            _ = &mut term_fut => {
                eprintln!("[cdpbridge] received SIGTERM; shutting down");
                break;
            }
            _ = &mut shutdown_fut => {
                eprintln!("[cdpbridge] received shutdown signal; shutting down");
                break;
            }
        }
    }

    // Drop listener and socket guard immediately so the socket file is removed before draining tasks.
    drop(listener);
    drop(guard);

    state.close_chrome_tx();
    {
        let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
        for (_, tx) in pending.drain() {
            let _ = tx.send(json!({
                "ok": false,
                "error": "Chrome Native Messaging connection closed"
            }));
        }
    }
    let _ = shutdown_tx.send(true);

    let _ = tokio::time::timeout(Duration::from_millis(250), async {
        while client_tasks.join_next().await.is_some() {}
    })
    .await;
    client_tasks.abort_all();
    drop(state);

    join_thread_with_timeout(Duration::from_millis(250), move || {
        if stdin_closed {
            // Join the already-exited reader first so a blocked stdout pipe cannot delay it.
            let _ = reader_handle.join();
        }
        let _ = writer_handle.join();
    })
    .await;

    Ok(())
}

async fn handle_chrome_message(state: &Arc<BridgeState>, mut msg: Value) {
    if let Some(msg_type) = msg.get("type").and_then(Value::as_str) {
        match msg_type {
            "ping" => {
                state.send_to_chrome(json!({
                    "type": "pong",
                    "ts": msg.get("ts").cloned().unwrap_or_else(|| json!(now_epoch_ms())),
                    "hostTs": now_epoch_ms(),
                }));
                return;
            }
            "extension_hello" => {
                let hello_browser = classify_browser_from_hello(&msg);
                let profile_id = msg
                    .get("profileId")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                {
                    let mut info = state.extension_info.write().await;
                    *info = Some(msg);
                }
                let ident = {
                    let mut guard = state.browser_identity.write().await;
                    if let Some((slug, name)) = hello_browser
                        && should_refine_browser_identity(&guard.slug, slug)
                    {
                        guard.slug = slug.to_string();
                        guard.name = name.to_string();
                    }
                    guard.clone()
                };
                let instance_id = compute_instance_id(
                    &ident.slug,
                    profile_id.as_deref(),
                    Some(state.host_pid),
                    false,
                );
                state.send_to_chrome(json!({
                    "type": "host_ack",
                    "hostVersion": env!("CARGO_PKG_VERSION"),
                    "instanceId": instance_id,
                    "browser": ident.slug,
                    "browserName": ident.name,
                    "hostPid": state.host_pid,
                    "socketPath": state.socket_path.to_string_lossy(),
                    "ts": now_epoch_ms(),
                }));
                return;
            }
            "validate_upload_paths" => {
                let Some(host_req_id) = msg
                    .get("hostReqId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                else {
                    eprintln!("[cdpbridge] validate_upload_paths missing hostReqId");
                    return;
                };
                let Some(raw_files) = msg
                    .as_object_mut()
                    .and_then(|o| o.remove("files"))
                    .and_then(|v| match v {
                        Value::Array(arr) => Some(arr),
                        _ => None,
                    })
                else {
                    state.send_to_chrome(json!({
                        "type": "host_response",
                        "hostReqId": host_req_id,
                        "ok": false,
                        "error": "cdpbridge_file_upload requires non-empty array 'files'",
                    }));
                    return;
                };
                let state_clone = Arc::clone(state);
                tokio::task::spawn_blocking(move || {
                    let resp = match validate_local_upload_files(&raw_files) {
                        Ok(files) => json!({
                            "type": "host_response",
                            "hostReqId": host_req_id,
                            "ok": true,
                            "files": files,
                        }),
                        Err(err) => json!({
                            "type": "host_response",
                            "hostReqId": host_req_id,
                            "ok": false,
                            "error": err,
                        }),
                    };
                    state_clone.send_to_chrome(resp);
                });
                return;
            }
            _ => {}
        }
    }

    if let Some(id) = msg.get("id").and_then(Value::as_str) {
        let sender = {
            let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.remove(id)
        };
        if let Some(tx) = sender {
            let _ = tx.send(msg);
        } else {
            eprintln!("[cdpbridge] unmatched response id={id}");
        }
    }
}

fn should_refine_browser_identity(current_slug: &str, hello_slug: &str) -> bool {
    if hello_slug.is_empty() || hello_slug == "browser" || current_slug == hello_slug {
        return false;
    }
    match current_slug {
        "browser" => true,
        "chromium" => hello_slug != "chromium",
        "chrome" => hello_slug != "chrome" && hello_slug != "chromium",
        _ => false,
    }
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn handle_ipc_client(
    state: Arc<BridgeState>,
    stream: IpcStream,
    mut shutdown: watch::Receiver<bool>,
) -> io::Result<()> {
    stream.verify_peer()?;
    let (mut reader, mut writer) = stream.into_split();

    let (req_tx, mut req_rx) = tokio::sync::mpsc::channel::<io::Result<Option<Value>>>(4);
    let _reader_guard = AbortOnDrop(tokio::spawn(async move {
        loop {
            let item = read_framed(&mut reader).await;
            let stop = matches!(&item, Ok(None) | Err(_));
            if req_tx.send(item).await.is_err() || stop {
                break;
            }
        }
    }));

    loop {
        if *shutdown.borrow() {
            break;
        }
        let mut req = tokio::select! {
            _ = shutdown.changed() => break,
            res = req_rx.recv() => match res {
                Some(Ok(Some(r))) => r,
                Some(Ok(None)) | None => break,
                Some(Err(err)) => return Err(err),
            }
        };
        let (client_id, method, params) = if let Some(obj) = req.as_object_mut() {
            let client_id = obj.remove("id").unwrap_or(Value::Null);
            let method = match obj.remove("method") {
                Some(Value::String(s)) => s,
                _ => String::new(),
            };
            let params = obj.remove("params").unwrap_or_else(|| json!({}));
            (client_id, method, params)
        } else {
            (Value::Null, String::new(), json!({}))
        };

        if method.is_empty() {
            write_framed(
                &mut writer,
                &json!({ "id": client_id, "ok": false, "error": "Missing method" }),
            )
            .await?;
            continue;
        }

        if method == "__bridge_status" {
            let ext_info = state.extension_info.read().await.clone();
            let ident = state.browser_identity.read().await.clone();
            let profile_id = ext_info
                .as_ref()
                .and_then(|v| v.get("profileId"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let profile_name = ext_info
                .as_ref()
                .and_then(|v| v.get("profileName"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let instance_id = compute_instance_id(
                &ident.slug,
                profile_id.as_deref(),
                Some(state.host_pid),
                false,
            );
            let pending_count = state
                .pending
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .len();
            write_framed(
                &mut writer,
                &json!({
                    "id": client_id,
                    "ok": true,
                    "result": {
                        "hostVersion": env!("CARGO_PKG_VERSION"),
                        "instanceId": instance_id,
                        "browser": ident.slug,
                        "browserName": ident.name,
                        "profileId": profile_id,
                        "profileName": profile_name,
                        "hostPid": state.host_pid,
                        "parentPid": ident.parent_pid,
                        "socketPath": state.socket_path.to_string_lossy(),
                        "connectedSinceEpochMs": state.connected_since_epoch_ms,
                        "pendingRequests": pending_count,
                        "extensionInfo": ext_info,
                    }
                }),
            )
            .await?;
            continue;
        }

        let bridge_id = Uuid::new_v4().to_string();
        let (resp_tx, resp_rx) = oneshot::channel();
        {
            let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.insert(bridge_id.clone(), resp_tx);
        }
        let mut pending_guard = PendingRequestGuard {
            state: Arc::clone(&state),
            bridge_id: Some(bridge_id.clone()),
        };

        let forward = json!({
            "id": bridge_id,
            "method": method,
            "params": params,
        });

        if !state.send_to_chrome(forward) {
            drop(pending_guard);
            write_framed(
                &mut writer,
                &json!({ "id": client_id, "ok": false, "error": "Chrome bridge closed" }),
            )
            .await?;
            break;
        }

        #[cfg(test)]
        let timeout = state
            .host_timeout_override
            .unwrap_or_else(|| crate::tools::host_timeout(&method, &params));
        #[cfg(not(test))]
        let timeout = crate::tools::host_timeout(&method, &params);
        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline);

        let reply = tokio::select! {
            biased;
            res = resp_rx => {
                pending_guard.disarm();
                match res {
                    Ok(mut chrome_resp) => {
                        if let Some(obj) = chrome_resp.as_object_mut() {
                            obj.insert("id".to_string(), client_id);
                        }
                        chrome_resp
                    }
                    Err(_) => json!({
                        "id": client_id,
                        "ok": false,
                        "error": "Chrome bridge cancelled request"
                    }),
                }
            }
            client_evt = req_rx.recv() => {
                let reason = match &client_evt {
                    None | Some(Ok(None)) => "Client disconnected",
                    Some(Err(_)) => "Client read error",
                    Some(Ok(Some(_))) => "Unexpected client frame",
                };
                state.send_to_chrome(json!({
                    "type": "cancel",
                    "id": bridge_id,
                    "reason": reason,
                }));
                match client_evt {
                    None | Some(Ok(None)) | Some(Err(_)) => return Ok(()),
                    Some(Ok(Some(_))) => {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "Unexpected frame while awaiting bridge response",
                        ));
                    }
                }
            }
            _ = shutdown.changed() => {
                return Ok(());
            }
            _ = &mut deadline => {
                state.send_to_chrome(json!({
                    "type": "cancel",
                    "id": bridge_id,
                    "reason": format!("Bridge request timed out after {}s", timeout.as_secs()),
                }));
                json!({
                    "id": client_id,
                    "ok": false,
                    "error": format!("Timed out waiting for Chrome extension ({}s)", timeout.as_secs())
                })
            }
        };

        drop(pending_guard);
        write_framed(&mut writer, &reply).await?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{ChunkAssembler, read_native_message, write_native_message};

    #[tokio::test]
    async fn multiplexes_concurrent_clients_and_large_chunks() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-nh-test");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (to_host_read, mut to_host_write) = std::io::pipe().unwrap();
        let (mut from_host_read, from_host_write) = std::io::pipe().unwrap();

        let sock_clone = sock_path.clone();
        let server_task = tokio::spawn(async move {
            serve_streams(to_host_read, from_host_write, sock_clone)
                .await
                .unwrap();
        });

        // Mock Chrome extension loop on another OS thread.
        let chrome_mock = std::thread::spawn(move || {
            let mut assembler = ChunkAssembler::new();
            // Send hello + ping first.
            write_native_message(
                &mut to_host_write,
                &json!({ "type": "extension_hello", "version": "0.1.0" }),
            )
            .unwrap();
            let ack = read_native_message(&mut from_host_read).unwrap().unwrap();
            assert_eq!(ack["type"], "host_ack");

            let mut handled = 0;
            while handled < 2 {
                if let Some(raw) = read_native_message(&mut from_host_read).unwrap()
                    && let Some(req) = assembler.push(raw).unwrap()
                {
                    let id = req["id"].as_str().unwrap().to_string();
                    let method = req["method"].as_str().unwrap();
                    let resp = if method == "cdpbridge_screenshot" {
                        // >900KB response triggers chunking back? Chrome->Host is single frame,
                        // Host->Chrome chunks >700KB, both verified here.
                        let big = "A".repeat(850_000);
                        json!({ "id": id, "ok": true, "result": { "blob": big } })
                    } else {
                        json!({ "id": id, "ok": true, "result": { "echo": method } })
                    };
                    write_native_message(&mut to_host_write, &resp).unwrap();
                    handled += 1;
                }
            }
            drop(to_host_write);
        });

        // Wait briefly for socket creation.
        for _ in 0..40 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(sock_path.exists(), "socket not created");

        // Status query without hitting Chrome.
        let mut status_stream = IpcStream::connect(&sock_path).await.unwrap();
        write_framed(
            &mut status_stream,
            &json!({ "id": "s1", "method": "__bridge_status", "params": {} }),
        )
        .await
        .unwrap();
        let status_resp = read_framed(&mut status_stream).await.unwrap().unwrap();
        assert_eq!(status_resp["ok"], true);
        drop(status_stream);

        // Two concurrent clients.
        let s1 = sock_path.clone();
        let c1 = tokio::spawn(async move {
            let mut stream = IpcStream::connect(&s1).await.unwrap();
            write_framed(
                &mut stream,
                &json!({ "id": "c1", "method": "cdpbridge_tabs", "params": {} }),
            )
            .await
            .unwrap();
            read_framed(&mut stream).await.unwrap().unwrap()
        });

        let s2 = sock_path.clone();
        let c2 = tokio::spawn(async move {
            let mut stream = IpcStream::connect(&s2).await.unwrap();
            let big_code = "x".repeat(800_000);
            write_framed(
                &mut stream,
                &json!({ "id": "c2", "method": "cdpbridge_screenshot", "params": { "code": big_code } }),
            )
            .await
            .unwrap();
            read_framed(&mut stream).await.unwrap().unwrap()
        });

        let r1 = c1.await.unwrap();
        let r2 = c2.await.unwrap();
        assert_eq!(r1["id"], "c1");
        assert_eq!(r1["result"]["echo"], "cdpbridge_tabs");
        assert_eq!(r2["id"], "c2");
        assert_eq!(r2["result"]["blob"].as_str().unwrap().len(), 850_000);

        chrome_mock.join().unwrap();
        server_task.await.unwrap();
        assert!(!sock_path.exists(), "socket must be cleaned up on EOF");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn socket_cleanup_guard_does_not_unlink_replaced_inode() {
        use crate::ipc::EndpointCleanupGuard;
        use std::os::unix::fs::MetadataExt;

        let dir = crate::protocol::test_temp_dir("cdpbridge-guard-test");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("test.sock");

        std::fs::write(&path, b"first").unwrap();
        let meta_first = std::fs::symlink_metadata(&path).unwrap();
        // Hold the first inode open so ext4/tmpfs cannot reuse the exact same inode number
        // for the replacement file created immediately after unlinking `path`.
        let _keep_first_inode = std::fs::File::open(&path).unwrap();
        let guard_first = EndpointCleanupGuard {
            path: path.clone(),
            dev: meta_first.dev(),
            ino: meta_first.ino(),
        };

        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, b"second").unwrap();
        let meta_second = std::fs::symlink_metadata(&path).unwrap();
        assert_ne!(
            meta_first.ino(),
            meta_second.ino(),
            "test requires distinct replacement inode"
        );
        let guard_second = EndpointCleanupGuard {
            path: path.clone(),
            dev: meta_second.dev(),
            ino: meta_second.ino(),
        };

        drop(guard_first);
        assert!(
            path.exists(),
            "stale guard must not delete newer socket inode"
        );

        drop(guard_second);
        assert!(!path.exists(), "matching guard must delete its own socket");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stdout_write_error_shuts_down_cleanly_even_with_stdin_open() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-nh-stdout-err");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (to_host_read, mut to_host_write) = std::io::pipe().unwrap();
        let (from_host_read, from_host_write) = std::io::pipe().unwrap();
        // Drop the read end immediately so any write to Chrome stdout fails with BrokenPipe.
        drop(from_host_read);

        let sock_clone = sock_path.clone();
        let server_task = tokio::spawn(async move {
            serve_streams(to_host_read, from_host_write, sock_clone)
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

        // Trigger a stdout write while keeping to_host_write (stdin) open!
        write_native_message(&mut to_host_write, &json!({ "type": "ping", "ts": 123 })).unwrap();

        tokio::time::timeout(Duration::from_secs(2), server_task)
            .await
            .expect("server must shut down promptly on stdout write error even with stdin open")
            .unwrap();

        assert!(
            std::fs::symlink_metadata(&sock_path).is_err(),
            "socket must be removed after stdout error"
        );
        drop(to_host_write);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn signal_shutdown_with_open_stdin_does_not_hang_and_removes_socket() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-nh-sig");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (to_host_read, _to_host_write) = std::io::pipe().unwrap();
        let (mut from_host_read, from_host_write) = std::io::pipe().unwrap();
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

        let sock_clone = sock_path.clone();
        let server_task = tokio::spawn(async move {
            serve_streams_with_shutdown(to_host_read, from_host_write, sock_clone, async move {
                let _ = shutdown_rx.await;
            })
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

        // Connect a client and send a slow request that Chrome never answers.
        let mut client = IpcStream::connect(&sock_path).await.unwrap();
        write_framed(
            &mut client,
            &json!({ "id": "pending-1", "method": "cdpbridge_tabs", "params": {} }),
        )
        .await
        .unwrap();
        let forwarded =
            tokio::task::spawn_blocking(move || read_native_message(&mut from_host_read))
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        assert_eq!(forwarded["method"], "cdpbridge_tabs");

        // Trigger shutdown while stdin (_to_host_write) is STILL open!
        shutdown_tx.send(()).unwrap();

        tokio::time::timeout(Duration::from_secs(2), server_task)
            .await
            .expect("shutdown with open stdin must not hang")
            .unwrap();

        assert!(
            std::fs::symlink_metadata(&sock_path).is_err(),
            "socket must be removed immediately on shutdown"
        );

        let reply = read_framed(&mut client).await.unwrap().unwrap();
        assert_eq!(reply["id"], "pending-1");
        assert_eq!(reply["ok"], false);
        assert!(
            reply["error"]
                .as_str()
                .unwrap()
                .contains("Native Messaging connection closed")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn client_disconnect_removes_pending_entry() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-nh-disc");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (to_host_read, _to_host_write) = std::io::pipe().unwrap();
        let (mut from_host_read, from_host_write) = std::io::pipe().unwrap();
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

        let sock_clone = sock_path.clone();
        let server_task = tokio::spawn(async move {
            serve_streams_with_shutdown(to_host_read, from_host_write, sock_clone, async move {
                let _ = shutdown_rx.await;
            })
            .await
            .unwrap();
        });

        for _ in 0..40 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        // Send request from client 1, wait until host forwards it to Chrome stdout.
        let mut c1 = IpcStream::connect(&sock_path).await.unwrap();
        write_framed(
            &mut c1,
            &json!({ "id": "drop-me", "method": "cdpbridge_tabs", "params": {} }),
        )
        .await
        .unwrap();

        let (mut from_host_read, forwarded) = tokio::task::spawn_blocking(move || {
            let msg = read_native_message(&mut from_host_read).unwrap().unwrap();
            (from_host_read, msg)
        })
        .await
        .unwrap();
        assert_eq!(forwarded["method"], "cdpbridge_tabs");

        let mut status_stream = IpcStream::connect(&sock_path).await.unwrap();
        write_framed(
            &mut status_stream,
            &json!({ "id": "s1", "method": "__bridge_status", "params": {} }),
        )
        .await
        .unwrap();
        let st1 = read_framed(&mut status_stream).await.unwrap().unwrap();
        assert_eq!(st1["result"]["pendingRequests"], 1);

        // Disconnect client 1 before Chrome responds; host must notify Chrome with cancel.
        drop(c1);

        let cancel_msg = tokio::task::spawn_blocking(move || {
            let msg = read_native_message(&mut from_host_read).unwrap().unwrap();
            (from_host_read, msg)
        })
        .await
        .unwrap();
        assert_eq!(cancel_msg.1["type"], "cancel");
        assert_eq!(cancel_msg.1["id"], forwarded["id"]);
        let _keep_read_open = cancel_msg.0;

        let mut cleared = false;
        for _ in 0..30 {
            tokio::time::sleep(Duration::from_millis(20)).await;
            write_framed(
                &mut status_stream,
                &json!({ "id": "s2", "method": "__bridge_status", "params": {} }),
            )
            .await
            .unwrap();
            let st2 = read_framed(&mut status_stream).await.unwrap().unwrap();
            if st2["result"]["pendingRequests"] == 0 {
                cleared = true;
                break;
            }
        }
        assert!(
            cleared,
            "pending entry must be cleaned up on client disconnect"
        );

        drop(status_stream);
        let _ = shutdown_tx.send(());
        server_task.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dangling_symlink_and_private_dir_are_handled_by_bind_private_socket() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let base = crate::protocol::test_temp_dir("cdpbridge-nh-sym");
        let priv_dir = base.join("cdpbridge-test");
        std::fs::create_dir_all(&priv_dir).unwrap();
        std::fs::set_permissions(&priv_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let sock_path = priv_dir.join("bridge.sock");

        // Plant a dangling symlink at sock_path.
        std::os::unix::fs::symlink(base.join("does-not-exist"), &sock_path).unwrap();
        assert!(std::fs::symlink_metadata(&sock_path).is_ok());
        assert!(!sock_path.exists());

        let (listener, guard) = IpcListener::bind_private(&sock_path).await.unwrap();
        let dir_meta = std::fs::symlink_metadata(&priv_dir).unwrap();
        assert_eq!(dir_meta.mode() & 0o777, 0o700);
        let sock_meta = std::fs::symlink_metadata(&sock_path).unwrap();
        assert!(!sock_meta.file_type().is_symlink());
        assert_eq!(sock_meta.mode() & 0o777, 0o600);

        drop(listener);
        drop(guard);
        assert!(std::fs::symlink_metadata(&sock_path).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn ping_and_missing_method_handled_cleanly() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-nh-ping");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (to_host_read, mut to_host_write) = std::io::pipe().unwrap();
        let (mut from_host_read, from_host_write) = std::io::pipe().unwrap();

        let sock_clone = sock_path.clone();
        let server_task = tokio::spawn(async move {
            serve_streams(to_host_read, from_host_write, sock_clone)
                .await
                .unwrap();
        });

        for _ in 0..40 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        // Send ping over native messaging -> expect pong back.
        write_native_message(&mut to_host_write, &json!({ "type": "ping", "ts": 4242 })).unwrap();
        let pong = tokio::task::spawn_blocking(move || read_native_message(&mut from_host_read))
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(pong["type"], "pong");
        assert_eq!(pong["ts"], 4242);

        // Send Unix socket request missing method -> expect error response.
        let mut client = IpcStream::connect(&sock_path).await.unwrap();
        write_framed(&mut client, &json!({ "id": "m1", "params": {} }))
            .await
            .unwrap();
        let err_resp = read_framed(&mut client).await.unwrap().unwrap();
        assert_eq!(err_resp["id"], "m1");
        assert_eq!(err_resp["ok"], false);
        assert_eq!(err_resp["error"], "Missing method");

        drop(client);
        drop(to_host_write);
        server_task.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn shutdown_signal_returns_bounded_even_when_stdout_blocks() {
        use std::io::{Read, Write};
        use std::sync::{Arc, Condvar, Mutex};

        struct BlockingReader {
            gate: Arc<(Mutex<bool>, Condvar)>,
            sent_hello: bool,
            hello_bytes: Vec<u8>,
            offset: usize,
        }

        impl Read for BlockingReader {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                if !self.sent_hello {
                    let rem = &self.hello_bytes[self.offset..];
                    let n = rem.len().min(buf.len());
                    buf[..n].copy_from_slice(&rem[..n]);
                    self.offset += n;
                    if self.offset == self.hello_bytes.len() {
                        self.sent_hello = true;
                    }
                    return Ok(n);
                }
                let (lock, cvar) = &*self.gate;
                let mut open = lock.lock().unwrap();
                while !*open {
                    open = cvar.wait(open).unwrap();
                }
                Ok(0)
            }
        }

        struct BlockingWriter {
            gate: Arc<(Mutex<bool>, Condvar)>,
            entered: Arc<(Mutex<bool>, Condvar)>,
        }

        impl Write for BlockingWriter {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                {
                    let (lock, cvar) = &*self.entered;
                    let mut flag = lock.lock().unwrap();
                    *flag = true;
                    cvar.notify_all();
                }
                let (lock, cvar) = &*self.gate;
                let mut open = lock.lock().unwrap();
                while !*open {
                    open = cvar.wait(open).unwrap();
                }
                Ok(buf.len())
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        struct UnblockGuard(Arc<(Mutex<bool>, Condvar)>);
        impl Drop for UnblockGuard {
            fn drop(&mut self) {
                let (lock, cvar) = &*self.0;
                let mut open = lock.lock().unwrap();
                *open = true;
                cvar.notify_all();
            }
        }

        let dir = crate::protocol::test_temp_dir("cdpbridge-nh-blk");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let _unblock = UnblockGuard(gate.clone());

        let hello_json = serde_json::to_vec(&json!({ "type": "extension_hello" })).unwrap();
        let mut hello_bytes = (hello_json.len() as u32).to_le_bytes().to_vec();
        hello_bytes.extend_from_slice(&hello_json);

        let reader = BlockingReader {
            gate: gate.clone(),
            sent_hello: false,
            hello_bytes,
            offset: 0,
        };
        let writer = BlockingWriter {
            gate: gate.clone(),
            entered: entered.clone(),
        };

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let sock_clone = sock_path.clone();
        let server_task = tokio::spawn(async move {
            serve_streams_with_shutdown(reader, writer, sock_clone, async move {
                let _ = shutdown_rx.await;
            })
            .await
            .unwrap();
        });

        // Wait until writer is genuinely blocked inside write() on host_ack.
        let entered_clone = entered.clone();
        let entered_ok = tokio::task::spawn_blocking(move || {
            let (lock, cvar) = &*entered_clone;
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let mut flag = lock.lock().unwrap();
            while !*flag {
                let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now())
                else {
                    return false;
                };
                let (next_flag, res) = cvar.wait_timeout(flag, remaining).unwrap();
                flag = next_flag;
                if res.timed_out() && !*flag {
                    return false;
                }
            }
            true
        })
        .await
        .unwrap();
        assert!(entered_ok, "writer did not enter write() within 5s");

        let started = std::time::Instant::now();
        shutdown_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_millis(1500), server_task)
            .await
            .expect("shutdown with blocked stdout must return bounded within 1500ms")
            .unwrap();
        assert!(started.elapsed() < Duration::from_millis(1500));

        drop(_unblock);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn m5_should_refine_generic_slugs_only_while_preserving_channels() {
        assert!(should_refine_browser_identity("browser", "chrome"));
        assert!(should_refine_browser_identity("chrome", "brave"));
        assert!(should_refine_browser_identity("chromium", "vivaldi"));
        assert!(!should_refine_browser_identity("chrome", "chromium"));
        assert!(!should_refine_browser_identity("chrome-beta", "chrome"));
        assert!(!should_refine_browser_identity("chrome-unstable", "edge"));
        assert!(!should_refine_browser_identity("chrome-testing", "brave"));
    }

    #[tokio::test]
    async fn l3_dedicated_reader_handles_unexpected_midflight_frame() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-nh-l3");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (to_r, to_w) = std::io::pipe().unwrap();
        let (mut from_r, from_w) = std::io::pipe().unwrap();
        let (sh_tx, sh_rx) = oneshot::channel::<()>();
        let sock_clone = sock_path.clone();
        let server_task = tokio::spawn(async move {
            serve_streams_with_shutdown(to_r, from_w, sock_clone, async move {
                let _ = sh_rx.await;
            })
            .await
            .unwrap();
        });

        for _ in 0..40 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Send a normal request while native host waits for extension reply, then send an unexpected second frame on the same socket.
        let mut client = IpcStream::connect(&sock_path).await.unwrap();
        crate::protocol::write_framed(
            &mut client,
            &json!({ "id": "r1", "method": "cdpbridge_tabs", "params": {} }),
        )
        .await
        .unwrap();
        // Wait for extension side to receive r1
        let _ext_req = tokio::task::spawn_blocking(move || {
            let req = crate::protocol::read_native_message(&mut from_r)
                .unwrap()
                .unwrap();
            (from_r, req)
        })
        .await
        .unwrap();

        // Pipeline an illegal second frame before r1 responds -> server must terminate client cleanly instead of hanging.
        crate::protocol::write_framed(
            &mut client,
            &json!({ "id": "r2", "method": "cdpbridge_tabs", "params": {} }),
        )
        .await
        .unwrap();

        let read_res = tokio::time::timeout(
            Duration::from_secs(2),
            crate::protocol::read_framed(&mut client),
        )
        .await
        .expect("unexpected mid-flight frame must close socket promptly");
        assert!(matches!(read_res, Ok(None) | Err(_)));

        drop(to_w);
        let _ = sh_tx.send(());
        server_task.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn validate_upload_paths_roundtrip_handles_valid_tilde_and_errors() {
        struct RemoveOnDrop(PathBuf);
        impl Drop for RemoveOnDrop {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }

        let dir = crate::protocol::test_temp_dir("cdpbridge-nh-valpath");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let real_file = dir.join("doc.txt");
        std::fs::write(&real_file, "upload body").unwrap();
        let canonical_real_raw = std::fs::canonicalize(&real_file)
            .unwrap()
            .into_os_string()
            .into_string()
            .unwrap();
        #[cfg(windows)]
        let canonical_real = crate::protocol::strip_windows_verbatim_prefix(&canonical_real_raw);
        #[cfg(not(windows))]
        let canonical_real = canonical_real_raw;

        let home_dir = crate::protocol::home_dir().expect("home dir set");
        let home_tmp_name = format!(".cdpbridge-upload-test-{}.txt", Uuid::new_v4());
        let home_tmp_path = home_dir.join(&home_tmp_name);
        std::fs::write(&home_tmp_path, "home body").unwrap();
        let _cleanup_home = RemoveOnDrop(home_tmp_path.clone());
        let canonical_home_raw = std::fs::canonicalize(&home_tmp_path)
            .unwrap()
            .into_os_string()
            .into_string()
            .unwrap();
        #[cfg(windows)]
        let canonical_home = crate::protocol::strip_windows_verbatim_prefix(&canonical_home_raw);
        #[cfg(not(windows))]
        let canonical_home = canonical_home_raw;

        let (to_r, mut to_w) = std::io::pipe().unwrap();
        let (mut from_r, from_w) = std::io::pipe().unwrap();
        let (sh_tx, sh_rx) = oneshot::channel::<()>();

        let sock_clone = sock_path.clone();
        let server_task = tokio::spawn(async move {
            serve_streams_with_shutdown(to_r, from_w, sock_clone, async move {
                let _ = sh_rx.await;
            })
            .await
            .unwrap();
        });

        for _ in 0..40 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Send all validation requests over Chrome Native Messaging and verify responses.
        let cases = vec![
            (
                "valid",
                json!({
                    "type": "validate_upload_paths",
                    "hostReqId": "valid",
                    "files": [real_file.to_string_lossy()]
                }),
            ),
            (
                "tilde",
                json!({
                    "type": "validate_upload_paths",
                    "hostReqId": "tilde",
                    "files": [format!("~/{home_tmp_name}"), format!("~//{home_tmp_name}")]
                }),
            ),
            (
                "missing",
                json!({
                    "type": "validate_upload_paths",
                    "hostReqId": "missing",
                    "files": [dir.join("does-not-exist.txt").to_string_lossy()]
                }),
            ),
            (
                "dir",
                json!({
                    "type": "validate_upload_paths",
                    "hostReqId": "dir",
                    "files": [dir.to_string_lossy()]
                }),
            ),
            (
                "nul",
                json!({
                    "type": "validate_upload_paths",
                    "hostReqId": "nul",
                    "files": ["/tmp/bad\0path.txt"]
                }),
            ),
            (
                "bad-files",
                json!({
                    "type": "validate_upload_paths",
                    "hostReqId": "bad-files",
                    "files": "not-an-array"
                }),
            ),
        ];

        let expected_count = cases.len();
        for (_, req) in cases {
            write_native_message(&mut to_w, &req).unwrap();
        }

        let responses = tokio::time::timeout(
            Duration::from_secs(3),
            tokio::task::spawn_blocking(move || {
                let mut map = HashMap::new();
                for _ in 0..expected_count {
                    let msg = read_native_message(&mut from_r).unwrap().unwrap();
                    assert_eq!(msg["type"], "host_response");
                    let id = msg["hostReqId"].as_str().unwrap().to_string();
                    map.insert(id, msg);
                }
                map
            }),
        )
        .await
        .expect("validate_upload_paths responses must arrive promptly")
        .unwrap();

        assert_eq!(responses["valid"]["ok"], true);
        assert_eq!(responses["valid"]["files"], json!([canonical_real]));

        assert_eq!(responses["tilde"]["ok"], true);
        assert_eq!(
            responses["tilde"]["files"],
            json!([canonical_home, canonical_home])
        );

        assert_eq!(responses["missing"]["ok"], false);
        assert!(
            responses["missing"]["error"]
                .as_str()
                .unwrap()
                .contains("not found")
        );

        assert_eq!(responses["dir"]["ok"], false);
        assert!(
            responses["dir"]["error"]
                .as_str()
                .unwrap()
                .contains("not a regular file")
        );

        assert_eq!(responses["nul"]["ok"], false);
        assert!(responses["nul"]["error"].as_str().unwrap().contains("NUL"));

        assert_eq!(responses["bad-files"]["ok"], false);
        assert!(
            responses["bad-files"]["error"]
                .as_str()
                .unwrap()
                .contains("files")
        );

        drop(to_w);
        let _ = sh_tx.send(());
        server_task.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn host_timeout_sends_cancel_to_chrome_and_returns_timeout_error() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-nh-timeout");
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("bridge.sock");

        let (to_r, _to_w) = std::io::pipe().unwrap();
        let (mut from_r, from_w) = std::io::pipe().unwrap();
        let (sh_tx, sh_rx) = oneshot::channel::<()>();

        let sock_clone = sock_path.clone();
        let server_task = tokio::spawn(async move {
            serve_streams_internal(
                to_r,
                from_w,
                sock_clone,
                detect_parent_browser(),
                async move {
                    let _ = sh_rx.await;
                },
                Some(Duration::from_secs(1)),
            )
            .await
            .unwrap();
        });

        for _ in 0..40 {
            if sock_path.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(sock_path.exists());

        let mut client = IpcStream::connect(&sock_path).await.unwrap();
        write_framed(
            &mut client,
            &json!({ "id": "to-req", "method": "cdpbridge_wait", "params": {} }),
        )
        .await
        .unwrap();

        let (mut from_r, forwarded) = tokio::task::spawn_blocking(move || {
            let req = read_native_message(&mut from_r).unwrap().unwrap();
            (from_r, req)
        })
        .await
        .unwrap();
        assert_eq!(forwarded["method"], "cdpbridge_wait");

        let reply = tokio::time::timeout(Duration::from_secs(3), read_framed(&mut client))
            .await
            .expect("client must receive timeout error frame")
            .unwrap()
            .unwrap();
        assert_eq!(reply["id"], "to-req");
        assert_eq!(reply["ok"], false);
        assert!(
            reply["error"]
                .as_str()
                .unwrap()
                .contains("Timed out waiting for Chrome extension (1s)")
        );

        let cancel_msg = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::task::spawn_blocking(move || read_native_message(&mut from_r).unwrap().unwrap()),
        )
        .await
        .expect("Chrome must receive cancel frame on host timeout")
        .unwrap();
        assert_eq!(cancel_msg["type"], "cancel");
        assert_eq!(cancel_msg["id"], forwarded["id"]);
        assert!(
            cancel_msg["reason"]
                .as_str()
                .unwrap()
                .contains("timed out after 1s")
        );

        drop(client);
        let _ = sh_tx.send(());
        server_task.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
