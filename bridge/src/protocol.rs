use std::collections::HashMap;
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use uuid::Uuid;

pub const NATIVE_HOST_NAME: &str = "com.cdpbridge.host";
pub const DEFAULT_EXTENSION_ID: &str = "liginbgdpecmjdockkkjlplmphllhkea";

/// Chrome limits Host -> Extension native messages to 1 MiB.
/// We trigger chunking above 700 KiB and cap encoded JSON-string content per chunk
/// so heavy quote/backslash/control escaping never pushes a single native frame near 1 MiB.
pub const CHUNK_TRIGGER_BYTES: usize = 700_000;
pub const MAX_HOST_TO_EXT_BYTES: usize = 950_000;
const TARGET_ENCODED_CHUNK_BYTES: usize = 450_000;
pub const MAX_NATIVE_READ_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_SOCKET_FRAME_BYTES: usize = 64 * 1024 * 1024;
const MAX_CHUNKS_PER_MESSAGE: usize = 512;
const MAX_PENDING_CHUNKS: usize = 64;
const CHUNK_TTL: Duration = Duration::from_secs(60);

/// Create a short per-test temp directory path that stays well below macOS's
/// 104-byte `sockaddr_un.sun_path` limit (since macOS `std::env::temp_dir()`
/// points under `/var/folders/.../T/`).
#[cfg(test)]
pub(crate) fn test_temp_dir(prefix: &str) -> PathBuf {
    let short = &Uuid::new_v4().simple().to_string()[..8];
    #[cfg(target_os = "macos")]
    let base = PathBuf::from("/tmp");
    #[cfg(not(target_os = "macos"))]
    let base = std::env::temp_dir();
    base.join(format!("{prefix}-{short}"))
}

#[cfg(test)]
fn parse_euid_from_proc_status(status: &str) -> Option<u32> {
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("Uid:") {
            // /proc/self/status format: Uid: <real> <effective> <saved> <fs>
            if let Some(euid_str) = rest.split_whitespace().nth(1)
                && let Ok(euid) = euid_str.parse::<u32>()
            {
                return Some(euid);
            }
        }
    }
    None
}

#[cfg(unix)]
pub fn current_euid() -> Option<u32> {
    static EUID: OnceLock<Option<u32>> = OnceLock::new();
    *EUID.get_or_init(|| {
        // SAFETY: `libc::geteuid()` is always safe to call and has no preconditions.
        Some(unsafe { libc::geteuid() })
    })
}

pub fn home_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        if let Some(p) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return Ok(PathBuf::from(p));
        }
        if let Some(p) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            return Ok(PathBuf::from(p));
        }
        if let (Some(drive), Some(path)) = (
            std::env::var_os("HOMEDRIVE").filter(|v| !v.is_empty()),
            std::env::var_os("HOMEPATH").filter(|v| !v.is_empty()),
        ) {
            let mut combined = drive;
            combined.push(path);
            return Ok(PathBuf::from(combined));
        }
        Err("USERPROFILE/HOME environment variable is not set".to_string())
    }
    #[cfg(not(windows))]
    {
        let home = std::env::var("HOME")
            .map_err(|_| "HOME environment variable is not set".to_string())?;
        if home.trim().is_empty() {
            return Err("HOME environment variable is empty".to_string());
        }
        Ok(PathBuf::from(home))
    }
}

pub fn normalize_browser_alias(raw: &str) -> &str {
    match raw.trim() {
        "google chrome" | "google-chrome" => "chrome",
        "chrome beta" | "google chrome beta" | "google-chrome-beta" => "chrome-beta",
        "chrome-dev"
        | "chrome dev"
        | "google chrome dev"
        | "chrome unstable"
        | "google chrome unstable"
        | "google-chrome-unstable" => "chrome-unstable",
        "chrome canary"
        | "google chrome canary"
        | "google-chrome-canary"
        | "chrome-sxs"
        | "chrome sxs" => "chrome-canary",
        "chrome for testing"
        | "chrome-for-testing"
        | "google-chrome-for-testing"
        | "google chrome for testing"
        | "chromefortesting" => "chrome-testing",
        "helium browser" | "net.imput.helium" => "helium",
        "brave browser" => "brave",
        "microsoft edge" | "microsoft-edge" | "msedge" => "edge",
        "chromium browser" => "chromium",
        "arc browser" => "arc",
        other => other,
    }
}

#[cfg(any(windows, test))]
pub fn strip_windows_verbatim_prefix(path: &str) -> String {
    if let Some(unc_rest) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc_rest}");
    }
    if let Some(rest) = path.strip_prefix(r"\\?\") {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            return rest.to_string();
        }
    }
    path.to_string()
}

pub fn expand_local_path(raw: &str) -> Result<PathBuf, String> {
    if raw.is_empty() {
        return Err("File path in 'files' must not be empty".to_string());
    }
    if raw.contains('\0') {
        return Err(format!("File path contains NUL byte: {raw:?}"));
    }
    let is_tilde_rel =
        raw == "~" || raw.starts_with("~/") || (cfg!(windows) && raw.starts_with("~\\"));
    if is_tilde_rel {
        let mut expanded = home_dir().map_err(|_| {
            "Cannot expand '~' because home directory environment variable is not set".to_string()
        })?;
        let rest = raw.strip_prefix("~/").or_else(|| {
            if cfg!(windows) {
                raw.strip_prefix("~\\")
            } else {
                None
            }
        });
        if let Some(rest) = rest {
            let rel = if cfg!(windows) {
                rest.trim_start_matches(['/', '\\'])
            } else {
                rest.trim_start_matches('/')
            };
            if !rel.is_empty() {
                expanded.push(rel);
            }
        }
        return Ok(expanded);
    }
    Ok(PathBuf::from(raw))
}

pub fn validate_local_upload_files(raw_files: &[Value]) -> Result<Vec<String>, String> {
    if raw_files.is_empty() {
        return Err("cdpbridge_file_upload requires at least one file path in 'files'".to_string());
    }

    let mut canonical_paths = Vec::with_capacity(raw_files.len());
    for item in raw_files {
        let raw = item
            .as_str()
            .ok_or_else(|| format!("Every entry in 'files' must be a string, got {item}"))?;
        let path = expand_local_path(raw)?;
        let canonical = std::fs::canonicalize(&path)
            .map_err(|e| format!("Local file not found or unreadable '{raw}': {e}"))?;
        let meta = std::fs::metadata(&canonical)
            .map_err(|e| format!("Local file not found or unreadable '{raw}': {e}"))?;
        if !meta.is_file() {
            return Err(format!("Local upload path is not a regular file: '{raw}'"));
        }
        std::fs::File::open(&canonical)
            .map_err(|e| format!("Local file is not readable '{raw}': {e}"))?;
        let utf8 = canonical
            .into_os_string()
            .into_string()
            .map_err(|_| format!("Local file path is not valid UTF-8: '{raw}'"))?;
        #[cfg(windows)]
        let utf8 = strip_windows_verbatim_prefix(&utf8);
        canonical_paths.push(utf8);
    }

    Ok(canonical_paths)
}

pub async fn join_thread_with_timeout<F>(timeout: Duration, join_fn: F)
where
    F: FnOnce() + Send + 'static,
{
    let (join_tx, join_rx) = tokio::sync::oneshot::channel::<()>();
    let _ = std::thread::Builder::new()
        .name("shutdown-join".into())
        .spawn(move || {
            join_fn();
            let _ = join_tx.send(());
        });
    let _ = tokio::time::timeout(timeout, join_rx).await;
}

#[cfg(any(unix, test))]
fn resolve_socket_path(
    custom: Option<&str>,
    runtime_dir: Option<&str>,
    euid: Option<u32>,
    pid: u32,
    temp_dir: &Path,
) -> PathBuf {
    if let Some(custom) = custom
        && !custom.trim().is_empty()
    {
        return PathBuf::from(custom);
    }
    if let Some(runtime_dir) = runtime_dir
        && !runtime_dir.trim().is_empty()
    {
        return PathBuf::from(runtime_dir).join("cdpbridge.sock");
    }
    let owner_tag = euid.unwrap_or(pid);
    temp_dir
        .join(format!("cdpbridge-{owner_tag}"))
        .join("bridge.sock")
}

pub fn explicit_socket_override() -> Option<PathBuf> {
    std::env::var("CDPBRIDGE_SOCKET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

pub fn legacy_socket_path() -> Option<PathBuf> {
    #[cfg(unix)]
    {
        let runtime_dir = std::env::var("XDG_RUNTIME_DIR").ok();
        let base_temp = if cfg!(target_os = "macos") {
            PathBuf::from("/tmp")
        } else {
            std::env::temp_dir()
        };
        Some(resolve_socket_path(
            None,
            runtime_dir.as_deref(),
            current_euid(),
            std::process::id(),
            &base_temp,
        ))
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[cfg(any(all(unix, not(target_os = "macos")), test))]
fn resolve_socket_dir(
    custom_dir: Option<&str>,
    runtime_dir: Option<&str>,
    euid: Option<u32>,
    pid: u32,
    temp_dir: &Path,
) -> PathBuf {
    if let Some(custom) = custom_dir
        && !custom.trim().is_empty()
    {
        return PathBuf::from(custom.trim());
    }
    if let Some(runtime_dir) = runtime_dir
        && !runtime_dir.trim().is_empty()
    {
        return PathBuf::from(runtime_dir.trim()).join("cdpbridge");
    }
    let owner_tag = euid.unwrap_or(pid);
    temp_dir
        .join(format!("cdpbridge-{owner_tag}"))
        .join("sockets")
}

#[cfg(any(windows, test))]
fn resolve_windows_socket_dir(
    custom_dir: Option<&str>,
    local_app_data: Option<&str>,
    temp_dir: &Path,
) -> PathBuf {
    if let Some(custom) = custom_dir
        && !custom.trim().is_empty()
    {
        return PathBuf::from(custom.trim());
    }
    if let Some(lad) = local_app_data
        && !lad.trim().is_empty()
    {
        return PathBuf::from(lad.trim()).join("CdpBridge").join("sockets");
    }
    temp_dir.join("cdpbridge-sockets")
}

pub fn socket_dir() -> PathBuf {
    let custom_dir = std::env::var("CDPBRIDGE_SOCKET_DIR").ok();
    #[cfg(windows)]
    {
        let local_app_data = std::env::var("LOCALAPPDATA").ok();
        let temp_dir = std::env::temp_dir();
        resolve_windows_socket_dir(custom_dir.as_deref(), local_app_data.as_deref(), &temp_dir)
    }
    #[cfg(target_os = "macos")]
    {
        let runtime_dir = std::env::var("XDG_RUNTIME_DIR").ok();
        if let Some(custom) = custom_dir.as_deref().filter(|s| !s.trim().is_empty()) {
            return PathBuf::from(custom.trim());
        }
        if let Some(rt) = runtime_dir.as_deref().filter(|s| !s.trim().is_empty()) {
            return PathBuf::from(rt.trim()).join("cdpbridge");
        }
        // macOS `std::env::temp_dir()` (/var/folders/...) is often too long for the 104-byte
        // `sockaddr_un.sun_path` limit; keep the private per-UID directory short under /tmp.
        let owner_tag = current_euid().unwrap_or_else(std::process::id);
        PathBuf::from("/tmp").join(format!("cdpbridge-{owner_tag}"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let runtime_dir = std::env::var("XDG_RUNTIME_DIR").ok();
        let temp_dir = std::env::temp_dir();
        resolve_socket_dir(
            custom_dir.as_deref(),
            runtime_dir.as_deref(),
            current_euid(),
            std::process::id(),
            &temp_dir,
        )
    }
}

pub fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        let Some(euid) = current_euid() else {
            return Ok(());
        };
        let meta = std::fs::symlink_metadata(dir)?;
        if !meta.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("Socket directory {} is not a real directory", dir.display()),
            ));
        }
        if meta.uid() != euid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "Socket directory {} owned by uid {}, expected {euid}",
                    dir.display(),
                    meta.uid()
                ),
            ));
        }
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        let verified = std::fs::symlink_metadata(dir)?;
        if !verified.is_dir() || verified.uid() != euid || (verified.mode() & 0o077) != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "Socket directory {} has insecure permissions {:o}",
                    dir.display(),
                    verified.mode() & 0o777
                ),
            ));
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let meta = std::fs::symlink_metadata(dir)?;
        if !meta.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("Socket directory {} is not a real directory", dir.display()),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserIdentity {
    pub slug: String,
    pub name: String,
    pub parent_pid: Option<u32>,
}

impl Default for BrowserIdentity {
    fn default() -> Self {
        Self {
            slug: "browser".to_string(),
            name: "Chromium Browser".to_string(),
            parent_pid: None,
        }
    }
}

fn classify_single_browser_hint(text: &str) -> Option<(&'static str, &'static str)> {
    let lower = text.to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.contains("chrome-canary")
        || lower.contains("google-chrome-canary")
        || lower.contains("chrome canary")
        || lower.contains("chrome sxs")
        || lower.contains("chrome-sxs")
    {
        return Some(("chrome-canary", "Google Chrome Canary"));
    }
    if lower.contains("chrome-beta")
        || lower.contains("google-chrome-beta")
        || lower.contains("chrome beta")
    {
        return Some(("chrome-beta", "Google Chrome Beta"));
    }
    if lower.contains("chrome-unstable")
        || lower.contains("google-chrome-unstable")
        || lower.contains("chrome-dev")
        || lower.contains("chrome dev")
    {
        return Some(("chrome-unstable", "Google Chrome Dev"));
    }
    if lower.contains("chrome-for-testing")
        || lower.contains("chrome for testing")
        || lower.contains("chromefortesting")
    {
        return Some(("chrome-testing", "Chrome for Testing"));
    }
    if lower.contains("brave") {
        return Some(("brave", "Brave"));
    }
    if lower.contains("helium") {
        return Some(("helium", "Helium"));
    }
    if lower.contains("the browser company")
        || lower.contains("arc.app")
        || lower.contains("arc.exe")
        || lower.contains("arc browser")
        || lower
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|tok| tok == "arc")
    {
        return Some(("arc", "Arc"));
    }
    if lower.contains("microsoft-edge")
        || lower.contains("microsoft edge")
        || lower.contains("msedge")
        || lower.contains("edg/")
    {
        return Some(("edge", "Microsoft Edge"));
    }
    if lower.contains("vivaldi") {
        return Some(("vivaldi", "Vivaldi"));
    }
    if lower.contains("opera") || lower.contains("opr/") {
        return Some(("opera", "Opera"));
    }
    if lower.contains("chromium") {
        return Some(("chromium", "Chromium"));
    }
    if lower.contains("google-chrome")
        || lower.contains("google chrome")
        || lower
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|tok| tok == "chrome")
    {
        return Some(("chrome", "Google Chrome"));
    }
    None
}

pub fn classify_browser_from_strings(exe: &str, cmdline: &str) -> (&'static str, &'static str) {
    // Prefer executable path before cmdline so Brave/Edge flags never misclassify as Chrome.
    if let Some(hit) = classify_single_browser_hint(exe) {
        return hit;
    }
    if let Some(hit) = classify_single_browser_hint(cmdline) {
        return hit;
    }
    ("browser", "Chromium Browser")
}

pub fn classify_browser_from_hello(msg: &Value) -> Option<(&'static str, &'static str)> {
    if let Some(brands) = msg.get("brands").and_then(Value::as_array) {
        for b in brands {
            if let Some(s) = b.as_str() {
                // Skip generic Chromium brand first pass if a vendor brand also appears.
                let lower = s.to_ascii_lowercase();
                if lower.contains("chromium") || lower.contains("not") {
                    continue;
                }
                if let Some(hit) = classify_single_browser_hint(s) {
                    return Some(hit);
                }
            }
        }
        for b in brands {
            if let Some(s) = b.as_str()
                && let Some(hit) = classify_single_browser_hint(s)
            {
                return Some(hit);
            }
        }
    }
    if let Some(ua) = msg.get("userAgent").and_then(Value::as_str)
        && let Some(hit) = classify_single_browser_hint(ua)
    {
        return Some(hit);
    }
    None
}

#[cfg(target_os = "linux")]
fn read_ppid_from_proc_status(pid_dir: &str) -> Option<u32> {
    let status = std::fs::read_to_string(format!("{pid_dir}/status")).ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("PPid:")
            && let Ok(ppid) = rest.trim().parse::<u32>()
            && ppid > 1
        {
            return Some(ppid);
        }
    }
    None
}

#[cfg(target_os = "linux")]
pub fn detect_parent_browser() -> BrowserIdentity {
    let mut cur_ppid = read_ppid_from_proc_status("/proc/self");
    let immediate_ppid = cur_ppid;
    for _ in 0..4 {
        let Some(ppid) = cur_ppid else {
            break;
        };
        let proc_dir = format!("/proc/{ppid}");
        let exe = std::fs::read_link(format!("{proc_dir}/exe"))
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let cmdline = std::fs::read(format!("{proc_dir}/cmdline"))
            .map(|bytes| {
                bytes
                    .into_iter()
                    .map(|b| if b == 0 { b' ' } else { b })
                    .collect::<Vec<u8>>()
            })
            .map(|v| String::from_utf8_lossy(&v).to_string())
            .unwrap_or_default();
        let (slug, name) = classify_browser_from_strings(&exe, &cmdline);
        if slug != "browser" {
            return BrowserIdentity {
                slug: slug.to_string(),
                name: name.to_string(),
                parent_pid: Some(ppid),
            };
        }
        cur_ppid = read_ppid_from_proc_status(&proc_dir);
    }
    BrowserIdentity {
        parent_pid: immediate_ppid,
        ..BrowserIdentity::default()
    }
}

#[cfg(target_os = "macos")]
pub fn detect_parent_browser() -> BrowserIdentity {
    use std::ffi::c_void;

    unsafe extern "C" {
        fn proc_pidpath(pid: libc::c_int, buffer: *mut c_void, buffersize: u32) -> libc::c_int;
        fn proc_pidinfo(
            pid: libc::c_int,
            flavor: libc::c_int,
            arg: u64,
            buffer: *mut c_void,
            buffersize: libc::c_int,
        ) -> libc::c_int;
    }

    fn pid_path(pid: u32) -> Option<String> {
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let ret = unsafe {
            proc_pidpath(
                pid as libc::c_int,
                buf.as_mut_ptr().cast::<c_void>(),
                buf.len() as u32,
            )
        };
        if ret <= 0 {
            return None;
        }
        let len = usize::try_from(ret).ok()?.min(buf.len());
        Some(String::from_utf8_lossy(&buf[..len]).to_string())
    }

    fn pid_parent(pid: u32) -> Option<u32> {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let ret = unsafe {
            proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast::<c_void>(),
                size,
            )
        };
        if ret == size && info.pbi_ppid > 1 {
            Some(info.pbi_ppid)
        } else {
            None
        }
    }

    let raw_ppid = unsafe { libc::getppid() };
    let immediate_ppid = u32::try_from(raw_ppid).ok().filter(|&p| p > 1);
    let mut cur_ppid = immediate_ppid;
    for _ in 0..4 {
        let Some(ppid) = cur_ppid else {
            break;
        };
        let exe = pid_path(ppid).unwrap_or_default();
        let (slug, name) = classify_browser_from_strings(&exe, "");
        if slug != "browser" {
            return BrowserIdentity {
                slug: slug.to_string(),
                name: name.to_string(),
                parent_pid: Some(ppid),
            };
        }
        cur_ppid = pid_parent(ppid);
    }
    BrowserIdentity {
        parent_pid: immediate_ppid,
        ..BrowserIdentity::default()
    }
}

#[cfg(windows)]
pub fn detect_parent_browser() -> BrowserIdentity {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    fn query_full_image_path(pid: u32) -> Option<String> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return None;
        }
        let _guard = HandleGuard(handle);
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) };
        if ok == 0 || len == 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }

    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap.is_null() || snap == INVALID_HANDLE_VALUE {
        return BrowserIdentity::default();
    }
    let _snap_guard = HandleGuard(snap);

    let mut procs: HashMap<u32, (u32, String)> = HashMap::new();
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    if unsafe { Process32FirstW(snap, &mut entry) } != 0 {
        loop {
            let nul_pos = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let exe_name = String::from_utf16_lossy(&entry.szExeFile[..nul_pos]);
            procs.insert(entry.th32ProcessID, (entry.th32ParentProcessID, exe_name));
            if unsafe { Process32NextW(snap, &mut entry) } == 0 {
                break;
            }
        }
    }

    let self_pid = std::process::id();
    let immediate_ppid = procs
        .get(&self_pid)
        .map(|(ppid, _)| *ppid)
        .filter(|&p| p > 0 && p != self_pid);
    let mut cur_ppid = immediate_ppid;
    let mut visited = Vec::with_capacity(4);
    for _ in 0..4 {
        let Some(ppid) = cur_ppid else {
            break;
        };
        if visited.contains(&ppid) {
            break;
        }
        visited.push(ppid);
        let exe_name = procs
            .get(&ppid)
            .map(|(_, name)| name.as_str())
            .unwrap_or("");
        let full_path = query_full_image_path(ppid).unwrap_or_default();
        let (slug, name) = classify_browser_from_strings(&full_path, exe_name);
        if slug != "browser" {
            return BrowserIdentity {
                slug: slug.to_string(),
                name: name.to_string(),
                parent_pid: Some(ppid),
            };
        }
        cur_ppid = procs
            .get(&ppid)
            .map(|(next, _)| *next)
            .filter(|&p| p > 0 && p != ppid);
    }

    BrowserIdentity {
        parent_pid: immediate_ppid,
        ..BrowserIdentity::default()
    }
}

#[cfg(all(unix, not(target_os = "linux"), not(target_os = "macos")))]
pub fn detect_parent_browser() -> BrowserIdentity {
    let raw_ppid = unsafe { libc::getppid() };
    let immediate_ppid = u32::try_from(raw_ppid).ok().filter(|&p| p > 1);
    BrowserIdentity {
        parent_pid: immediate_ppid,
        ..BrowserIdentity::default()
    }
}

#[cfg(unix)]
pub fn verify_peer_uid(stream: &tokio::net::UnixStream) -> io::Result<()> {
    let cred = stream.peer_cred()?;
    let expected = current_euid().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Unable to determine current effective UID for peer verification",
        )
    })?;
    if cred.uid() != expected {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "Peer UID {} does not match expected effective UID {}",
                cred.uid(),
                expected
            ),
        ));
    }
    Ok(())
}

fn validate_frame_len(len_bytes: [u8; 4], max: usize, label: &str) -> io::Result<usize> {
    let len = u32::from_le_bytes(len_bytes) as usize;
    if len == 0 || len > max {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Invalid {label} length: {len}"),
        ));
    }
    Ok(len)
}

pub fn read_native_message<R: Read>(reader: &mut R) -> io::Result<Option<Value>> {
    let mut len_buf = [0u8; 4];
    loop {
        match reader.read(&mut len_buf[..1]) {
            Ok(0) => return Ok(None),
            Ok(_) => break,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    reader.read_exact(&mut len_buf[1..])?;
    let len = validate_frame_len(len_buf, MAX_NATIVE_READ_BYTES, "native message")?;
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    let value: Value = serde_json::from_slice(&payload)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("Invalid JSON: {e}")))?;
    Ok(Some(value))
}

pub fn write_native_message<W: Write>(writer: &mut W, msg: &Value) -> io::Result<()> {
    write_native_message_with_chunk_target(writer, msg, TARGET_ENCODED_CHUNK_BYTES)
}

fn write_native_message_with_chunk_target<W: Write>(
    writer: &mut W,
    msg: &Value,
    target_encoded_chunk_bytes: usize,
) -> io::Result<()> {
    let serialized = serde_json::to_string(msg).map_err(|e| {
        io::Error::new(io::ErrorKind::InvalidInput, format!("Serialize error: {e}"))
    })?;
    if serialized.len() <= CHUNK_TRIGGER_BYTES {
        return write_raw_native_bytes(writer, serialized.as_bytes());
    }

    let parts = split_json_escaped_chunks(&serialized, target_encoded_chunk_bytes);
    let total = parts.len();
    if total > MAX_CHUNKS_PER_MESSAGE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "Native message requires {total} chunks, exceeding limit {MAX_CHUNKS_PER_MESSAGE}"
            ),
        ));
    }

    let chunk_id = Uuid::new_v4().to_string();
    let mut frames = Vec::with_capacity(total);
    for (index, part) in parts.into_iter().enumerate() {
        let envelope = json!({
            "__chunk": true,
            "id": chunk_id,
            "index": index,
            "total": total,
            "data": part,
        });
        let bytes = serde_json::to_vec(&envelope).map_err(|e| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("Chunk serialize error: {e}"),
            )
        })?;
        if bytes.len() > MAX_HOST_TO_EXT_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "Serialized native chunk ({} bytes) exceeds safety limit {}",
                    bytes.len(),
                    MAX_HOST_TO_EXT_BYTES
                ),
            ));
        }
        frames.push(bytes);
    }

    for bytes in &frames {
        write_raw_native_bytes(writer, bytes)?;
    }
    Ok(())
}

fn write_raw_native_bytes<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    let len: u32 = payload.len().try_into().map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Native message exceeds u32 max",
        )
    })?;
    writer.write_all(&len.to_le_bytes())?;
    writer.write_all(payload)?;
    writer.flush()
}

fn json_escaped_char_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\x08' | '\x0c' | '\n' | '\r' | '\t' => 2,
        c if (c as u32) < 0x20 => 6,
        _ => ch.len_utf8(),
    }
}

pub fn split_json_escaped_chunks(input: &str, max_encoded_bytes: usize) -> Vec<&str> {
    if input.is_empty() {
        return vec![""];
    }
    let limit = max_encoded_bytes.max(6);
    let mut chunks = Vec::new();
    let mut start = 0usize;
    let mut acc = 0usize;

    for (idx, ch) in input.char_indices() {
        let len = json_escaped_char_len(ch);
        if idx > start && acc + len > limit {
            chunks.push(&input[start..idx]);
            start = idx;
            acc = len;
        } else {
            acc += len;
        }
    }
    if start < input.len() {
        chunks.push(&input[start..]);
    }
    chunks
}

#[derive(Default)]
pub struct ChunkAssembler {
    pending: HashMap<String, PendingChunks>,
}

struct PendingChunks {
    total: usize,
    parts: Vec<Option<String>>,
    received: usize,
    total_bytes: usize,
    created_at: Instant,
}

impl ChunkAssembler {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, mut msg: Value) -> Result<Option<Value>, String> {
        let is_chunk = msg.get("__chunk").and_then(Value::as_bool).unwrap_or(false);
        if !is_chunk {
            return Ok(Some(msg));
        }

        let now = Instant::now();
        self.pending
            .retain(|_, entry| now.duration_since(entry.created_at) <= CHUNK_TTL);

        let obj = msg
            .as_object_mut()
            .ok_or_else(|| "Chunk frame must be a JSON object".to_string())?;
        let id = match obj.remove("id") {
            Some(Value::String(s)) if !s.is_empty() => s,
            _ => return Err("Chunk missing non-empty string id".to_string()),
        };
        let idx_u64 = obj
            .get("index")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Chunk missing index".to_string())?;
        let total_u64 = obj
            .get("total")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Chunk missing total".to_string())?;
        let index =
            usize::try_from(idx_u64).map_err(|_| format!("Chunk index out of range: {idx_u64}"))?;
        let total = usize::try_from(total_u64)
            .map_err(|_| format!("Chunk total out of range: {total_u64}"))?;
        let data = match obj.remove("data") {
            Some(Value::String(s)) => s,
            _ => return Err("Chunk missing data".to_string()),
        };

        if total == 0 || total > MAX_CHUNKS_PER_MESSAGE || index >= total {
            return Err(format!(
                "Invalid chunk bounds: index={index}, total={total}"
            ));
        }
        if !self.pending.contains_key(&id) && self.pending.len() >= MAX_PENDING_CHUNKS {
            return Err("Too many concurrent pending chunk streams".to_string());
        }

        let entry = self
            .pending
            .entry(id.clone())
            .or_insert_with(|| PendingChunks {
                total,
                parts: vec![None; total],
                received: 0,
                total_bytes: 0,
                created_at: now,
            });

        if entry.total != total {
            self.pending.remove(&id);
            return Err(format!("Mismatched chunk total for id={id}"));
        }

        let prev_len = entry.parts[index].as_ref().map_or(0, String::len);
        let Some(new_total_bytes) = entry
            .total_bytes
            .saturating_sub(prev_len)
            .checked_add(data.len())
        else {
            self.pending.remove(&id);
            return Err(format!("Chunk payload size overflow for id={id}"));
        };
        if new_total_bytes > MAX_SOCKET_FRAME_BYTES {
            self.pending.remove(&id);
            return Err(format!(
                "Reassembled chunk payload ({new_total_bytes} bytes) exceeds maximum {MAX_SOCKET_FRAME_BYTES}"
            ));
        }

        entry.total_bytes = new_total_bytes;
        if entry.parts[index].is_none() {
            entry.received += 1;
        }
        entry.parts[index] = Some(data);

        if entry.received < entry.total {
            return Ok(None);
        }

        let completed = self.pending.remove(&id).expect("entry exists");
        let mut joined = String::with_capacity(completed.total_bytes);
        for part in completed.parts {
            joined.push_str(&part.unwrap_or_default());
        }
        let parsed: Value = serde_json::from_str(&joined)
            .map_err(|e| format!("Failed to parse reassembled chunk JSON: {e}"))?;
        Ok(Some(parsed))
    }
}

pub async fn read_framed<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<Option<Value>> {
    let mut len_buf = [0u8; 4];
    loop {
        match reader.read(&mut len_buf[..1]).await {
            Ok(0) => return Ok(None),
            Ok(_) => break,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    reader.read_exact(&mut len_buf[1..]).await?;
    let len = validate_frame_len(len_buf, MAX_SOCKET_FRAME_BYTES, "socket frame")?;
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    let val: Value = serde_json::from_slice(&payload).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Invalid frame JSON: {e}"),
        )
    })?;
    Ok(Some(val))
}

pub async fn write_framed<W: AsyncWrite + Unpin>(writer: &mut W, msg: &Value) -> io::Result<()> {
    let payload = serde_json::to_vec(msg).map_err(|e| {
        io::Error::new(io::ErrorKind::InvalidInput, format!("Serialize error: {e}"))
    })?;
    if payload.len() > MAX_SOCKET_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "Socket frame ({} bytes) exceeds maximum {}",
                payload.len(),
                MAX_SOCKET_FRAME_BYTES
            ),
        ));
    }
    let len: u32 = payload
        .len()
        .try_into()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Socket frame exceeds u32 max"))?;
    writer.write_all(&len.to_le_bytes()).await?;
    writer.write_all(&payload).await?;
    writer.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn roundtrip_small_native_message() {
        let msg = json!({ "id": "1", "method": "cdpbridge_tabs", "params": { "action": "list" } });
        let mut buf = Vec::new();
        write_native_message(&mut buf, &msg).unwrap();

        let mut cursor = Cursor::new(buf);
        let decoded = read_native_message(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded, msg);
        assert!(read_native_message(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn roundtrip_large_chunked_native_message_with_unicode_and_quotes() {
        // Build > 1.5 MiB payload containing quotes and multi-byte Korean characters.
        let repeated = "안녕\"세상\"\\테스트_1234567890_".repeat(45_000);
        assert!(repeated.len() > 1_500_000);
        let msg = json!({ "id": "big-1", "ok": true, "result": { "data": repeated } });

        let mut buf = Vec::new();
        write_native_message(&mut buf, &msg).unwrap();

        let mut cursor = Cursor::new(buf);
        let mut assembler = ChunkAssembler::new();
        let mut frame_count = 0usize;
        let mut final_msg = None;

        while let Some(frame) = read_native_message(&mut cursor).unwrap() {
            frame_count += 1;
            // Verify every single native chunk fits well inside Chrome's 1 MiB Host->Ext cap.
            let frame_bytes = serde_json::to_vec(&frame).unwrap();
            assert!(
                frame_bytes.len() < 1_000_000,
                "chunk exceeded 1MB: {}",
                frame_bytes.len()
            );
            if let Some(assembled) = assembler.push(frame).unwrap() {
                final_msg = Some(assembled);
            }
        }

        assert!(frame_count >= 4, "expected >=4 chunks, got {frame_count}");
        assert_eq!(final_msg.unwrap(), msg);
    }

    #[test]
    fn chunking_heavy_control_chars_stays_under_1mb() {
        let heavy = "\x01".repeat(450_000);
        let msg = json!({ "id": "ctrl-1", "ok": true, "result": { "data": heavy } });

        let mut buf = Vec::new();
        write_native_message(&mut buf, &msg).unwrap();

        let mut cursor = Cursor::new(buf);
        let mut assembler = ChunkAssembler::new();
        let mut final_msg = None;

        while let Some(frame) = read_native_message(&mut cursor).unwrap() {
            let frame_bytes = serde_json::to_vec(&frame).unwrap();
            assert!(
                frame_bytes.len() <= MAX_HOST_TO_EXT_BYTES,
                "chunk exceeded limit: {} > {}",
                frame_bytes.len(),
                MAX_HOST_TO_EXT_BYTES
            );
            if let Some(assembled) = assembler.push(frame).unwrap() {
                final_msg = Some(assembled);
            }
        }

        assert_eq!(final_msg.unwrap(), msg);
    }

    #[test]
    fn write_native_message_prevalidates_before_writing_partial_chunks() {
        let big = "a".repeat(CHUNK_TRIGGER_BYTES + 100);
        let msg = json!({ "data": big });
        let mut buf = Vec::new();
        // Force > MAX_CHUNKS_PER_MESSAGE by using tiny chunk target.
        let err = write_native_message_with_chunk_target(&mut buf, &msg, 100).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
        assert!(
            buf.is_empty(),
            "must not flush partial chunks on validation failure"
        );
    }

    #[test]
    fn read_native_message_distinguishes_clean_eof_from_truncated_header() {
        let mut empty = Cursor::new(Vec::<u8>::new());
        assert!(read_native_message(&mut empty).unwrap().is_none());

        for partial_len in 1..=3 {
            let mut partial = Cursor::new(vec![0x10u8; partial_len]);
            let err = read_native_message(&mut partial).unwrap_err();
            assert_eq!(
                err.kind(),
                io::ErrorKind::UnexpectedEof,
                "partial_len={partial_len} must return UnexpectedEof"
            );
        }

        let mut zero_len = Cursor::new(0u32.to_le_bytes().to_vec());
        let err = read_native_message(&mut zero_len).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[tokio::test]
    async fn read_framed_distinguishes_clean_eof_from_truncated_header() {
        let mut empty = Cursor::new(Vec::<u8>::new());
        assert!(read_framed(&mut empty).await.unwrap().is_none());

        for partial_len in 1..=3 {
            let mut partial = Cursor::new(vec![0x10u8; partial_len]);
            let err = read_framed(&mut partial).await.unwrap_err();
            assert_eq!(
                err.kind(),
                io::ErrorKind::UnexpectedEof,
                "partial_len={partial_len} must return UnexpectedEof"
            );
        }

        let mut oversized =
            Cursor::new(((MAX_SOCKET_FRAME_BYTES as u32) + 1).to_le_bytes().to_vec());
        let err = read_framed(&mut oversized).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[tokio::test]
    async fn write_framed_rejects_oversized_payload_without_writing() {
        let too_big = "x".repeat(MAX_SOCKET_FRAME_BYTES + 1);
        let msg = json!({ "data": too_big });
        let mut buf = Vec::new();
        let err = write_framed(&mut buf, &msg).await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
        assert!(buf.is_empty());
    }

    #[tokio::test]
    async fn roundtrip_async_socket_frame() {
        let (mut client, mut server) = tokio::io::duplex(64 * 1024);
        let msg =
            json!({ "id": "abc", "method": "cdpbridge_click", "params": { "target": "ref_1" } });

        write_framed(&mut client, &msg).await.unwrap();
        drop(client);

        let got = read_framed(&mut server).await.unwrap().unwrap();
        assert_eq!(got, msg);
        assert!(read_framed(&mut server).await.unwrap().is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn verify_peer_uid_accepts_same_process_unix_pair() {
        let (a, _b) = tokio::net::UnixStream::pair().unwrap();
        verify_peer_uid(&a).unwrap();
    }

    #[test]
    fn chunk_assembler_enforces_bounds_and_byte_caps() {
        let mut asm = ChunkAssembler::new();

        // Empty id rejected.
        let err = asm
            .push(json!({ "__chunk": true, "id": "", "index": 0, "total": 1, "data": "{}" }))
            .unwrap_err();
        assert!(err.contains("id"), "unexpected err: {err}");

        // total == 0 rejected.
        let err = asm
            .push(json!({ "__chunk": true, "id": "z", "index": 0, "total": 0, "data": "{}" }))
            .unwrap_err();
        assert!(err.contains("bounds"), "unexpected err: {err}");

        // index >= total rejected.
        let err = asm
            .push(json!({ "__chunk": true, "id": "b", "index": 2, "total": 2, "data": "{}" }))
            .unwrap_err();
        assert!(err.contains("bounds"), "unexpected err: {err}");

        // total > MAX_CHUNKS_PER_MESSAGE rejected.
        let err = asm
            .push(json!({
                "__chunk": true,
                "id": "many",
                "index": 0,
                "total": MAX_CHUNKS_PER_MESSAGE + 1,
                "data": "{}"
            }))
            .unwrap_err();
        assert!(err.contains("bounds"), "unexpected err: {err}");

        // Mismatched total rejected.
        assert!(
            asm.push(json!({ "__chunk": true, "id": "mis", "index": 0, "total": 2, "data": "{" }))
                .unwrap()
                .is_none()
        );
        let err = asm
            .push(json!({ "__chunk": true, "id": "mis", "index": 1, "total": 3, "data": "}" }))
            .unwrap_err();
        assert!(err.contains("Mismatched"), "unexpected err: {err}");

        // Max concurrent pending streams enforced.
        let mut asm_cap = ChunkAssembler::new();
        for i in 0..MAX_PENDING_CHUNKS {
            assert!(
                asm_cap
                    .push(json!({
                        "__chunk": true,
                        "id": format!("stream-{i}"),
                        "index": 0,
                        "total": 2,
                        "data": "{"
                    }))
                    .unwrap()
                    .is_none()
            );
        }
        let err = asm_cap
            .push(json!({
                "__chunk": true,
                "id": "overflow",
                "index": 0,
                "total": 2,
                "data": "{"
            }))
            .unwrap_err();
        assert!(err.contains("Too many"), "unexpected err: {err}");

        // 64 MiB reassembled byte cap + duplicate slot replacement accounting.
        let mut asm_bytes = ChunkAssembler::new();
        let half_plus = "a".repeat(MAX_SOCKET_FRAME_BYTES / 2 + 10);
        // Chunk 0 (~32 MiB) accepted.
        assert!(
            asm_bytes
                .push(json!({
                    "__chunk": true,
                    "id": "big",
                    "index": 0,
                    "total": 2,
                    "data": half_plus
                }))
                .unwrap()
                .is_none()
        );
        // Overwriting chunk 0 with another ~32 MiB replaces rather than double-counting.
        let quote_wrapped = format!("\"{}", "b".repeat(MAX_SOCKET_FRAME_BYTES / 2 + 10));
        assert!(
            asm_bytes
                .push(json!({
                    "__chunk": true,
                    "id": "big",
                    "index": 0,
                    "total": 2,
                    "data": quote_wrapped
                }))
                .unwrap()
                .is_none()
        );
        // Chunk 1 pushing total past MAX_SOCKET_FRAME_BYTES fails.
        let err = asm_bytes
            .push(json!({
                "__chunk": true,
                "id": "big",
                "index": 1,
                "total": 2,
                "data": half_plus
            }))
            .unwrap_err();
        assert!(err.contains("exceeds maximum"), "unexpected err: {err}");
    }

    #[test]
    fn socket_path_precedence_and_non_zero_fallback() {
        let tmp = Path::new("/tmp");
        assert_eq!(
            resolve_socket_path(
                Some("/custom/bridge.sock"),
                Some("/run/user/1000"),
                Some(1000),
                42,
                tmp
            ),
            PathBuf::from("/custom/bridge.sock")
        );
        assert_eq!(
            resolve_socket_path(Some("   "), Some("/run/user/1000"), Some(1000), 42, tmp),
            PathBuf::from("/run/user/1000/cdpbridge.sock")
        );
        assert_eq!(
            resolve_socket_path(None, None, Some(1000), 42, tmp),
            PathBuf::from("/tmp/cdpbridge-1000/bridge.sock")
        );
        // Never falls back to uid 0 silently when euid is unavailable.
        assert_eq!(
            resolve_socket_path(None, Some(""), None, 9876, tmp),
            PathBuf::from("/tmp/cdpbridge-9876/bridge.sock")
        );

        let proc_sample = "Name:\tcdpbridge\nUid:\t1000\t2000\t2000\t2000\n";
        assert_eq!(parse_euid_from_proc_status(proc_sample), Some(2000));
        #[cfg(unix)]
        assert!(current_euid().is_some());

        // Directory resolution precedence.
        assert_eq!(
            resolve_socket_dir(
                Some("/custom/dir"),
                Some("/run/user/1000"),
                Some(1000),
                42,
                tmp
            ),
            PathBuf::from("/custom/dir")
        );
        assert_eq!(
            resolve_socket_dir(Some(" "), Some("/run/user/1000"), Some(1000), 42, tmp),
            PathBuf::from("/run/user/1000/cdpbridge")
        );
        assert_eq!(
            resolve_socket_dir(None, None, Some(1000), 42, tmp),
            PathBuf::from("/tmp/cdpbridge-1000/sockets")
        );

        // Windows socket dir precedence.
        assert_eq!(
            resolve_windows_socket_dir(
                Some(r"C:\custom\sock"),
                Some(r"C:\Users\u\AppData\Local"),
                tmp
            ),
            PathBuf::from(r"C:\custom\sock")
        );
        assert_eq!(
            resolve_windows_socket_dir(None, Some(r"C:\Users\u\AppData\Local"), tmp),
            PathBuf::from(r"C:\Users\u\AppData\Local")
                .join("CdpBridge")
                .join("sockets")
        );
        assert_eq!(
            resolve_windows_socket_dir(None, None, tmp),
            tmp.join("cdpbridge-sockets")
        );
    }

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_unc_and_plain() {
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\C:\Users\alice\doc.pdf"),
            r"C:\Users\alice\doc.pdf"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\file.txt"),
            r"\\server\share\file.txt"
        );
        assert_eq!(
            strip_windows_verbatim_prefix("/home/alice/doc.pdf"),
            "/home/alice/doc.pdf"
        );
    }

    #[test]
    fn browser_classification_from_exe_cmdline_and_hello() {
        assert_eq!(
            classify_browser_from_strings("/opt/google/chrome/chrome", ""),
            ("chrome", "Google Chrome")
        );
        assert_eq!(
            classify_browser_from_strings("/opt/google/chrome-beta/chrome", ""),
            ("chrome-beta", "Google Chrome Beta")
        );
        assert_eq!(
            classify_browser_from_strings("/opt/google/chrome-unstable/chrome", ""),
            ("chrome-unstable", "Google Chrome Dev")
        );
        assert_eq!(
            classify_browser_from_strings(
                "/opt/brave.com/brave/brave",
                "--user-data-dir=/home/u/.config/google-chrome-compat"
            ),
            ("brave", "Brave")
        );
        assert_eq!(
            classify_browser_from_strings("/opt/microsoft/msedge/msedge", ""),
            ("edge", "Microsoft Edge")
        );
        assert_eq!(
            classify_browser_from_strings("/opt/vivaldi/vivaldi-bin", ""),
            ("vivaldi", "Vivaldi")
        );
        assert_eq!(
            classify_browser_from_strings("/usr/bin/chromium", ""),
            ("chromium", "Chromium")
        );
        assert_eq!(
            classify_browser_from_strings("/opt/helium/helium", "--load-extension=/tmp/x"),
            ("helium", "Helium")
        );
        // macOS .app bundle paths
        assert_eq!(
            classify_browser_from_strings(
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                ""
            ),
            ("chrome", "Google Chrome")
        );
        assert_eq!(
            classify_browser_from_strings(
                "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
                ""
            ),
            ("chrome-canary", "Google Chrome Canary")
        );
        assert_eq!(
            classify_browser_from_strings(
                "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
                ""
            ),
            ("brave", "Brave")
        );
        assert_eq!(
            classify_browser_from_strings("/Applications/Arc.app/Contents/MacOS/Arc", ""),
            ("arc", "Arc")
        );
        assert_eq!(
            classify_browser_from_strings("/Applications/Helium.app/Contents/MacOS/Helium", ""),
            ("helium", "Helium")
        );
        // Windows .exe paths
        assert_eq!(
            classify_browser_from_strings(
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                ""
            ),
            ("chrome", "Google Chrome")
        );
        assert_eq!(
            classify_browser_from_strings(
                r"C:\Users\u\AppData\Local\Google\Chrome SxS\Application\chrome.exe",
                ""
            ),
            ("chrome-canary", "Google Chrome Canary")
        );
        assert_eq!(
            classify_browser_from_strings(
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                ""
            ),
            ("edge", "Microsoft Edge")
        );
        assert_eq!(
            classify_browser_from_strings(
                r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe",
                ""
            ),
            ("brave", "Brave")
        );
        // Ensure 'search' or 'archive' does not false-match Arc.
        assert_eq!(
            classify_browser_from_strings("/usr/bin/archive-tool", "--search"),
            ("browser", "Chromium Browser")
        );
        assert_eq!(
            classify_browser_from_strings("/usr/bin/python3", ""),
            ("browser", "Chromium Browser")
        );

        assert_eq!(
            classify_browser_from_hello(&json!({
                "brands": ["Chromium", "Brave"],
                "userAgent": "Mozilla/5.0 Chrome/130.0.0.0"
            })),
            Some(("brave", "Brave"))
        );
        assert_eq!(
            classify_browser_from_hello(&json!({
                "brands": [],
                "userAgent": "Mozilla/5.0 Chrome/130.0.0.0 Edg/130.0.0.0"
            })),
            Some(("edge", "Microsoft Edge"))
        );
    }

    #[test]
    fn normalize_browser_alias_unifies_dev_and_testing_aliases() {
        assert_eq!(normalize_browser_alias("chrome-dev"), "chrome-unstable");
        assert_eq!(normalize_browser_alias("chrome dev"), "chrome-unstable");
        assert_eq!(
            normalize_browser_alias("google-chrome-for-testing"),
            "chrome-testing"
        );
        assert_eq!(
            normalize_browser_alias("google chrome for testing"),
            "chrome-testing"
        );
        assert_eq!(
            normalize_browser_alias("chrome-for-testing"),
            "chrome-testing"
        );
        assert_eq!(normalize_browser_alias("msedge"), "edge");
        assert_eq!(normalize_browser_alias(" brave browser "), "brave");
        assert_eq!(normalize_browser_alias("vivaldi"), "vivaldi");
    }
}
