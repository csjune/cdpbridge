use std::collections::HashMap;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::ipc::{IpcStream, is_stale_connect_error};
#[cfg(unix)]
use crate::protocol::current_euid;
use crate::protocol::{
    classify_browser_from_hello, explicit_socket_override, legacy_socket_path,
    normalize_browser_alias, read_framed, socket_dir, write_framed,
};

const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const STALE_SOCKET_MIN_AGE: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DiscoveryTarget {
    SingleSocket(PathBuf),
    Directory {
        dir: PathBuf,
        legacy_socket: Option<PathBuf>,
    },
}

impl DiscoveryTarget {
    pub fn from_env() -> Self {
        if let Some(explicit) = explicit_socket_override() {
            Self::SingleSocket(explicit)
        } else {
            Self::Directory {
                dir: socket_dir(),
                legacy_socket: legacy_socket_path(),
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostEndpoint {
    pub instance_id: String,
    pub browser: String,
    pub browser_name: String,
    pub profile_id: String,
    pub profile_name: String,
    pub extension_id: String,
    pub host_version: String,
    pub extension_version: String,
    pub code_version: String,
    pub host_pid: Option<u32>,
    pub parent_pid: Option<u32>,
    pub connected_since_epoch_ms: u64,
    pub pending_requests: u64,
    pub socket_path: PathBuf,
    pub is_legacy: bool,
}

impl HostEndpoint {
    pub fn to_summary_json(&self) -> Value {
        json!({
            "browserId": self.instance_id,
            "browser": self.browser,
            "browserName": self.browser_name,
            "profileId": (!self.profile_id.is_empty()).then_some(&self.profile_id),
            "profileName": (!self.profile_name.is_empty()).then_some(&self.profile_name),
            "extensionId": (!self.extension_id.is_empty()).then_some(&self.extension_id),
            "hostVersion": self.host_version,
            "extensionVersion": (!self.extension_version.is_empty()).then_some(&self.extension_version),
            "codeVersion": (!self.code_version.is_empty()).then_some(&self.code_version),
            "hostPid": self.host_pid,
            "parentPid": self.parent_pid,
            "connectedSinceEpochMs": self.connected_since_epoch_ms,
            "pendingRequests": self.pending_requests,
            "socketPath": self.socket_path.to_string_lossy(),
            "legacy": self.is_legacy,
        })
    }

    pub fn display_label(&self) -> String {
        if !self.profile_name.is_empty() {
            format!(
                "{} ({} / {})",
                self.instance_id, self.browser_name, self.profile_name
            )
        } else {
            format!("{} ({})", self.instance_id, self.browser_name)
        }
    }
}

pub fn compute_instance_id(
    browser_slug: &str,
    profile_id: Option<&str>,
    host_pid: Option<u32>,
    is_legacy: bool,
) -> String {
    let clean_slug: String = browser_slug
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect();
    let slug = if clean_slug.is_empty() {
        "browser".to_string()
    } else {
        clean_slug
    };

    if let Some(pid_hex) = profile_id {
        let alnum: String = pid_hex
            .trim()
            .to_ascii_lowercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .collect();
        if !alnum.is_empty() {
            let short = &alnum[..alnum.len().min(4)];
            return format!("{slug}-{short}");
        }
    }
    if let Some(pid) = host_pid {
        return format!("{slug}-p{pid}");
    }
    if is_legacy {
        return format!("{slug}-legacy");
    }
    slug
}

fn maybe_remove_stale_socket(path: &Path) {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return;
    };
    if meta.file_type().is_symlink() {
        return;
    }
    #[cfg(unix)]
    if let Some(euid) = current_euid()
        && meta.uid() != euid
    {
        return;
    }
    let old_enough = meta
        .modified()
        .ok()
        .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
        .is_some_and(|age| age >= STALE_SOCKET_MIN_AGE);
    if old_enough {
        let _ = std::fs::remove_file(path);
    }
}

pub async fn probe_endpoint_on_stream(
    stream: &mut IpcStream,
    path: &Path,
    is_legacy: bool,
) -> Result<HostEndpoint, String> {
    let req = json!({
        "id": Uuid::new_v4().to_string(),
        "method": "__bridge_status",
        "params": {}
    });
    tokio::time::timeout(PROBE_TIMEOUT, write_framed(stream, &req))
        .await
        .map_err(|_| "Timed out writing __bridge_status".to_string())?
        .map_err(|e| format!("Failed writing __bridge_status: {e}"))?;
    let resp = tokio::time::timeout(PROBE_TIMEOUT, read_framed(stream))
        .await
        .map_err(|_| "Timed out reading __bridge_status".to_string())?
        .map_err(|e| format!("Failed reading __bridge_status: {e}"))?
        .ok_or_else(|| "Bridge socket closed during __bridge_status".to_string())?;
    if resp.get("ok").and_then(Value::as_bool) != Some(true) {
        let err = resp
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("__bridge_status returned ok=false");
        return Err(err.to_string());
    }
    let result = resp
        .get("result")
        .ok_or_else(|| "__bridge_status response missing result".to_string())?;
    let ext_info = result.get("extensionInfo").filter(|v| !v.is_null());

    let mut browser = result
        .get("browser")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();
    let mut browser_name = result
        .get("browserName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();

    if browser.is_empty() {
        if let Some((slug, name)) = ext_info.and_then(classify_browser_from_hello) {
            browser = slug.to_string();
            browser_name = name.to_string();
        } else if is_legacy {
            browser = "chrome".to_string();
            browser_name = "Google Chrome".to_string();
        } else {
            browser = "browser".to_string();
            browser_name = "Chromium Browser".to_string();
        }
    } else if browser_name.is_empty() {
        browser_name = browser.clone();
    }

    let profile_id = result
        .get("profileId")
        .and_then(Value::as_str)
        .or_else(|| {
            ext_info
                .and_then(|v| v.get("profileId"))
                .and_then(Value::as_str)
        })
        .unwrap_or("")
        .trim()
        .to_string();
    let profile_name = result
        .get("profileName")
        .and_then(Value::as_str)
        .or_else(|| {
            ext_info
                .and_then(|v| v.get("profileName"))
                .and_then(Value::as_str)
        })
        .unwrap_or("")
        .trim()
        .to_string();
    let extension_id = ext_info
        .and_then(|v| v.get("extensionId"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let extension_version = ext_info
        .and_then(|v| v.get("version"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let code_version = ext_info
        .and_then(|v| v.get("codeVersion"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let host_pid = result
        .get("hostPid")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());
    let parent_pid = result
        .get("parentPid")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok());

    let instance_id = result
        .get("instanceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            compute_instance_id(
                &browser,
                (!profile_id.is_empty()).then_some(profile_id.as_str()),
                host_pid,
                is_legacy,
            )
        });

    Ok(HostEndpoint {
        instance_id,
        browser,
        browser_name,
        profile_id,
        profile_name,
        extension_id,
        host_version: result
            .get("hostVersion")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string(),
        extension_version,
        code_version,
        host_pid,
        parent_pid,
        connected_since_epoch_ms: result
            .get("connectedSinceEpochMs")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        pending_requests: result
            .get("pendingRequests")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        socket_path: path.to_path_buf(),
        is_legacy,
    })
}

async fn probe_endpoint(
    path: PathBuf,
    is_legacy: bool,
    allow_stale_cleanup: bool,
) -> Option<HostEndpoint> {
    let connect_res = tokio::time::timeout(PROBE_TIMEOUT, IpcStream::connect(&path)).await;
    let mut stream = match connect_res {
        Ok(Ok(s)) => s,
        Ok(Err(err)) => {
            if allow_stale_cleanup && is_stale_connect_error(&err) {
                maybe_remove_stale_socket(&path);
            }
            return None;
        }
        Err(_) => return None,
    };

    if stream.verify_peer().is_err() {
        return None;
    }

    probe_endpoint_on_stream(&mut stream, &path, is_legacy)
        .await
        .ok()
}

pub async fn discover_hosts(target: &DiscoveryTarget) -> Vec<HostEndpoint> {
    let mut candidates: Vec<(PathBuf, bool, bool)> = Vec::new();
    match target {
        DiscoveryTarget::SingleSocket(path) => {
            candidates.push((path.clone(), false, false));
        }
        DiscoveryTarget::Directory { dir, legacy_socket } => {
            if let Ok(entries) = std::fs::read_dir(dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if name.starts_with('.') || !name.ends_with(".sock") {
                        continue;
                    }
                    candidates.push((path, false, true));
                }
            }
            if let Some(legacy) = legacy_socket {
                let exists = std::fs::symlink_metadata(legacy).is_ok();
                if exists && !candidates.iter().any(|(p, _, _)| p == legacy) {
                    candidates.push((legacy.clone(), true, false));
                }
            }
        }
    }

    let mut set = JoinSet::new();
    for (path, is_legacy, allow_stale_cleanup) in candidates {
        set.spawn(probe_endpoint(path, is_legacy, allow_stale_cleanup));
    }

    let mut raw_hosts = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(Some(host)) = res {
            raw_hosts.push(host);
        }
    }

    dedup_and_finalize_hosts(raw_hosts)
}

fn dedup_and_finalize_hosts(hosts: Vec<HostEndpoint>) -> Vec<HostEndpoint> {
    let mut keyed: HashMap<(String, String, String), HostEndpoint> = HashMap::new();
    let mut unkeyed: Vec<HostEndpoint> = Vec::new();

    for host in hosts {
        if !host.browser.is_empty() && !host.extension_id.is_empty() && !host.profile_id.is_empty()
        {
            let key = (
                host.browser.clone(),
                host.extension_id.clone(),
                host.profile_id.clone(),
            );
            match keyed.get(&key) {
                Some(existing)
                    if (
                        existing.connected_since_epoch_ms,
                        existing.host_pid.unwrap_or(0),
                    ) >= (host.connected_since_epoch_ms, host.host_pid.unwrap_or(0)) => {}
                _ => {
                    keyed.insert(key, host);
                }
            }
        } else {
            unkeyed.push(host);
        }
    }

    let mut combined: Vec<HostEndpoint> = keyed.into_values().chain(unkeyed).collect();
    combined.sort_by(|a, b| {
        a.browser
            .cmp(&b.browser)
            .then_with(|| a.profile_name.cmp(&b.profile_name))
            .then_with(|| a.instance_id.cmp(&b.instance_id))
            .then_with(|| a.connected_since_epoch_ms.cmp(&b.connected_since_epoch_ms))
    });

    // Disambiguate rare instance_id collisions (e.g. matching 4-char profile_id prefix).
    let mut counts: HashMap<String, usize> = HashMap::new();
    for h in &combined {
        *counts.entry(h.instance_id.clone()).or_insert(0) += 1;
    }
    let mut seen: HashMap<String, usize> = HashMap::new();
    for h in &mut combined {
        let base = h.instance_id.clone();
        if counts.get(&base).copied().unwrap_or(0) > 1 {
            if let Some(pid) = h.host_pid {
                let with_pid = format!("{base}-p{pid}");
                if !counts.contains_key(&with_pid) && !seen.contains_key(&with_pid) {
                    h.instance_id = with_pid.clone();
                    seen.insert(with_pid, 1);
                    continue;
                }
            }
            let seq = seen.entry(base.clone()).or_insert(0);
            *seq += 1;
            if *seq > 1 {
                h.instance_id = format!("{base}-{}", *seq);
            }
        }
    }

    combined.sort_by(|a, b| {
        a.browser
            .cmp(&b.browser)
            .then_with(|| a.profile_name.cmp(&b.profile_name))
            .then_with(|| a.instance_id.cmp(&b.instance_id))
    });
    combined
}

fn format_host_choices(hosts: &[&HostEndpoint]) -> String {
    hosts
        .iter()
        .map(|h| h.display_label())
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn resolve_host<'a>(
    hosts: &'a [HostEndpoint],
    selector: Option<&str>,
) -> Result<&'a HostEndpoint, String> {
    if hosts.is_empty() {
        return Err(
            "No connected CdpBridge browsers found. Make sure a Chromium browser is running and the CdpBridge extension is enabled (`cdpbridge status`).".to_string()
        );
    }

    let trimmed = selector.map(str::trim).filter(|s| !s.is_empty());
    let Some(raw_sel) = trimmed else {
        if hosts.len() == 1 {
            return Ok(&hosts[0]);
        }
        let all_refs: Vec<&HostEndpoint> = hosts.iter().collect();
        return Err(format!(
            "Currently {} browser/profile instances are connected; specify the target with the `browser` parameter. Connected: [{}]. Check with `cdpbridge_tabs(action=\"browsers\")` or `cdpbridge_tabs(action=\"list\")` and pass e.g. `browser=\"{}\"`.",
            hosts.len(),
            format_host_choices(&all_refs),
            hosts[0].instance_id
        ));
    };

    let lower = raw_sel.to_ascii_lowercase();
    let alias = normalize_browser_alias(&lower);

    // Priority 1: exact browserId / instanceId match.
    if let Some(exact) = hosts
        .iter()
        .find(|h| h.instance_id.eq_ignore_ascii_case(&lower))
    {
        return Ok(exact);
    }

    // Priority 2: exact "<browser>:<profileName>" match (including browser alias prefix).
    let colon_split = lower.split_once(':').map(|(prefix, profile_part)| {
        let normalized_prefix = normalize_browser_alias(prefix);
        (prefix, normalized_prefix, profile_part)
    });
    let bp_matches: Vec<&HostEndpoint> = hosts
        .iter()
        .filter(|h| {
            if h.profile_name.is_empty() {
                return false;
            }
            if let Some((prefix, norm_prefix, profile_part)) = colon_split {
                (h.browser.eq_ignore_ascii_case(prefix)
                    || h.browser.eq_ignore_ascii_case(norm_prefix))
                    && h.profile_name.eq_ignore_ascii_case(profile_part)
            } else {
                false
            }
        })
        .collect();
    if bp_matches.len() == 1 {
        return Ok(bp_matches[0]);
    }
    if bp_matches.len() > 1 {
        return Err(format!(
            "Multiple browser:profile instances match '{raw_sel}': [{}]. Specify `browserId` directly.",
            format_host_choices(&bp_matches)
        ));
    }

    // Priority 3: exact profileName match.
    let profile_matches: Vec<&HostEndpoint> = hosts
        .iter()
        .filter(|h| !h.profile_name.is_empty() && h.profile_name.eq_ignore_ascii_case(&lower))
        .collect();
    if profile_matches.len() == 1 {
        return Ok(profile_matches[0]);
    }
    if profile_matches.len() > 1 {
        return Err(format!(
            "Profile name '{raw_sel}' is used across multiple browsers: [{}]. Specify `browserId` or `<browser>:<profileName>` (e.g. `{}:{}`).",
            format_host_choices(&profile_matches),
            profile_matches[0].browser,
            profile_matches[0].profile_name
        ));
    }

    // Priority 4: exact browser slug match (exact or normalized alias).
    let browser_matches: Vec<&HostEndpoint> = hosts
        .iter()
        .filter(|h| h.browser.eq_ignore_ascii_case(&lower) || h.browser.eq_ignore_ascii_case(alias))
        .collect();
    if browser_matches.len() == 1 {
        return Ok(browser_matches[0]);
    }
    if browser_matches.len() > 1 {
        return Err(format!(
            "Browser '{raw_sel}' has {} open profiles: [{}]. Specify `browserId` or a profile alias.",
            browser_matches.len(),
            format_host_choices(&browser_matches)
        ));
    }

    let all_refs: Vec<&HostEndpoint> = hosts.iter().collect();
    Err(format!(
        "Browser/profile '{raw_sel}' not found. Connected: [{}]",
        format_host_choices(&all_refs)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{BrowserIdentity, ensure_private_dir};

    fn sample_host(
        instance_id: &str,
        browser: &str,
        browser_name: &str,
        profile_name: &str,
        profile_id: &str,
        host_pid: u32,
    ) -> HostEndpoint {
        HostEndpoint {
            instance_id: instance_id.to_string(),
            browser: browser.to_string(),
            browser_name: browser_name.to_string(),
            profile_id: profile_id.to_string(),
            profile_name: profile_name.to_string(),
            extension_id: crate::protocol::DEFAULT_EXTENSION_ID.to_string(),
            host_version: env!("CARGO_PKG_VERSION").to_string(),
            extension_version: "0.2.7".to_string(),
            code_version: "0.2.7".to_string(),
            host_pid: Some(host_pid),
            parent_pid: Some(100),
            connected_since_epoch_ms: 1_000,
            pending_requests: 0,
            socket_path: PathBuf::from(format!("/tmp/{instance_id}.sock")),
            is_legacy: false,
        }
    }

    #[test]
    fn compute_instance_id_formats_cleanly() {
        assert_eq!(
            compute_instance_id("chrome", Some("a3f1e2c4"), Some(99), false),
            "chrome-a3f1"
        );
        assert_eq!(
            compute_instance_id("Brave", Some("9b2011dd"), Some(99), false),
            "brave-9b20"
        );
        assert_eq!(
            compute_instance_id("edge", None, Some(456), false),
            "edge-p456"
        );
        assert_eq!(
            compute_instance_id("chrome", None, None, true),
            "chrome-legacy"
        );
    }

    #[test]
    fn resolve_host_handles_single_multi_aliases_and_ambiguity() {
        assert!(resolve_host(&[], None).is_err());

        let h_chrome_work = sample_host(
            "chrome-a111",
            "chrome",
            "Google Chrome",
            "Work",
            "a1110000",
            101,
        );
        let h_chrome_home = sample_host(
            "chrome-b222",
            "chrome",
            "Google Chrome",
            "Personal",
            "b2220000",
            102,
        );
        let h_brave_work = sample_host("brave-c333", "brave", "Brave", "Work", "c3330000", 103);

        // Single host works with None or whitespace selector.
        assert_eq!(
            resolve_host(std::slice::from_ref(&h_chrome_work), None)
                .unwrap()
                .instance_id,
            "chrome-a111"
        );
        assert_eq!(
            resolve_host(std::slice::from_ref(&h_chrome_work), Some("  "))
                .unwrap()
                .instance_id,
            "chrome-a111"
        );

        let multi = vec![
            h_chrome_work.clone(),
            h_chrome_home.clone(),
            h_brave_work.clone(),
        ];

        // Multi-host without selector rejects with clear guidance.
        let no_sel_err = resolve_host(&multi, None).unwrap_err();
        assert!(no_sel_err.contains("chrome-a111"));
        assert!(no_sel_err.contains("brave-c333"));

        // Exact browserId works.
        assert_eq!(
            resolve_host(&multi, Some("chrome-b222"))
                .unwrap()
                .instance_id,
            "chrome-b222"
        );

        // Unique browser alias works.
        assert_eq!(
            resolve_host(&multi, Some("Brave Browser"))
                .unwrap()
                .instance_id,
            "brave-c333"
        );

        // Unique profile name works.
        assert_eq!(
            resolve_host(&multi, Some("Personal")).unwrap().instance_id,
            "chrome-b222"
        );

        // Ambiguous browser slug lists profiles.
        let amb_browser = resolve_host(&multi, Some("chrome")).unwrap_err();
        assert!(amb_browser.contains("chrome-a111"));
        assert!(amb_browser.contains("chrome-b222"));

        // Ambiguous profileName across browsers fails cleanly, while browser:profile succeeds.
        let amb_profile = resolve_host(&multi, Some("Work")).unwrap_err();
        assert!(amb_profile.contains("chrome:Work") || amb_profile.contains("chrome-a111"));
        assert_eq!(
            resolve_host(&multi, Some("brave:Work"))
                .unwrap()
                .instance_id,
            "brave-c333"
        );

        // Unknown selector fails listing choices.
        let unknown_err = resolve_host(&multi, Some("vivaldi")).unwrap_err();
        assert!(unknown_err.contains("chrome-a111"));
        assert!(unknown_err.contains("brave-c333"));
    }

    #[tokio::test]
    async fn discover_hosts_finds_multiple_instances_dedups_and_cleans_stale() {
        use tokio::sync::oneshot;

        let dir = crate::protocol::test_temp_dir("cdpbridge-reg");
        ensure_private_dir(&dir).unwrap();

        let sock1 = dir.join("chrome-101-aa11.sock");
        let sock2 = dir.join("brave-102-bb22.sock");
        let (to_r1, mut to_w1) = std::io::pipe().unwrap();
        let (mut from_r1, from_w1) = std::io::pipe().unwrap();
        let (to_r2, mut to_w2) = std::io::pipe().unwrap();
        let (mut from_r2, from_w2) = std::io::pipe().unwrap();
        let (sh_tx1, sh_rx1) = oneshot::channel::<()>();
        let (sh_tx2, sh_rx2) = oneshot::channel::<()>();

        let s1 = sock1.clone();
        let t1 = tokio::spawn(async move {
            crate::native_host::serve_streams_with_identity(
                to_r1,
                from_w1,
                s1,
                BrowserIdentity {
                    slug: "chrome".to_string(),
                    name: "Google Chrome".to_string(),
                    parent_pid: Some(1111),
                },
                async move {
                    let _ = sh_rx1.await;
                },
            )
            .await
            .unwrap();
        });

        let s2 = sock2.clone();
        let t2 = tokio::spawn(async move {
            crate::native_host::serve_streams_with_identity(
                to_r2,
                from_w2,
                s2,
                BrowserIdentity {
                    slug: "brave".to_string(),
                    name: "Brave".to_string(),
                    parent_pid: Some(2222),
                },
                async move {
                    let _ = sh_rx2.await;
                },
            )
            .await
            .unwrap();
        });

        for _ in 0..40 {
            if sock1.exists() && sock2.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert!(sock1.exists() && sock2.exists());

        crate::protocol::write_native_message(
            &mut to_w1,
            &json!({
                "type": "extension_hello",
                "version": "0.2.7",
                "codeVersion": "0.2.7",
                "extensionId": crate::protocol::DEFAULT_EXTENSION_ID,
                "profileId": "a3f10000",
                "profileName": "Work"
            }),
        )
        .unwrap();
        let ack1 =
            tokio::task::spawn_blocking(move || crate::protocol::read_native_message(&mut from_r1))
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        assert_eq!(ack1["type"], "host_ack");
        assert_eq!(ack1["instanceId"], "chrome-a3f1");
        assert_eq!(ack1["browser"], "chrome");

        crate::protocol::write_native_message(
            &mut to_w2,
            &json!({
                "type": "extension_hello",
                "version": "0.2.7",
                "codeVersion": "0.2.7",
                "extensionId": crate::protocol::DEFAULT_EXTENSION_ID,
                "profileId": "9b200000",
                "profileName": "Personal"
            }),
        )
        .unwrap();
        let ack2 =
            tokio::task::spawn_blocking(move || crate::protocol::read_native_message(&mut from_r2))
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        assert_eq!(ack2["type"], "host_ack");
        assert_eq!(ack2["instanceId"], "brave-9b20");
        assert_eq!(ack2["browser"], "brave");

        // Plant a dead bound endpoint and verify discover_hosts ignores/skips fresh or cleans old.
        let dead_sock = dir.join("dead-old.sock");
        crate::ipc::create_dead_endpoint_for_test(&dead_sock).unwrap();
        assert!(dead_sock.exists());

        let target = DiscoveryTarget::Directory {
            dir: dir.clone(),
            legacy_socket: None,
        };
        let discovered = discover_hosts(&target).await;
        assert_eq!(discovered.len(), 2);
        assert_eq!(discovered[0].instance_id, "brave-9b20");
        assert_eq!(discovered[0].profile_name, "Personal");
        assert_eq!(discovered[1].instance_id, "chrome-a3f1");
        assert_eq!(discovered[1].profile_name, "Work");

        // Verify deduplication logic keeps the newer host for identical (browser, extension_id, profile_id).
        let mut h_old = discovered[1].clone();
        h_old.connected_since_epoch_ms = 100;
        let mut h_new = discovered[1].clone();
        h_new.connected_since_epoch_ms = 200;
        let deduped = dedup_and_finalize_hosts(vec![h_old, h_new, discovered[0].clone()]);
        assert_eq!(deduped.len(), 2);
        assert_eq!(deduped[1].connected_since_epoch_ms, 200);

        let _ = sh_tx1.send(());
        let _ = sh_tx2.send(());
        drop(to_w1);
        drop(to_w2);
        t1.await.unwrap();
        t2.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn m5_resolve_host_normalizes_alias_before_colon_and_preserves_profile_colons() {
        let mk = |id: &str, browser: &str, profile: &str| HostEndpoint {
            instance_id: id.into(),
            browser: browser.into(),
            browser_name: browser.into(),
            profile_id: "0000".into(),
            profile_name: profile.into(),
            extension_id: "ext".into(),
            host_version: "0.2.3".into(),
            extension_version: "0.2.11".into(),
            code_version: "0.2.11".into(),
            host_pid: Some(1),
            parent_pid: Some(1),
            connected_since_epoch_ms: 1,
            pending_requests: 0,
            socket_path: PathBuf::from("/tmp/x.sock"),
            is_legacy: false,
        };
        let hosts = vec![
            mk("chrome-1111", "chrome", "work"),
            mk("edge-2222", "edge", "team:qa"),
        ];

        assert_eq!(
            resolve_host(&hosts, Some("google-chrome:work"))
                .unwrap()
                .instance_id,
            "chrome-1111"
        );
        assert_eq!(
            resolve_host(&hosts, Some("msedge:team:qa"))
                .unwrap()
                .instance_id,
            "edge-2222"
        );

        let dev_and_cft = vec![
            mk("chrome-unstable-1", "chrome-unstable", "dev"),
            mk("chrome-testing-2", "chrome-testing", "qa"),
        ];
        assert_eq!(
            resolve_host(&dev_and_cft, Some("chrome-dev"))
                .unwrap()
                .instance_id,
            "chrome-unstable-1"
        );
        assert_eq!(
            resolve_host(&dev_and_cft, Some("google-chrome-for-testing"))
                .unwrap()
                .instance_id,
            "chrome-testing-2"
        );
    }
}
