use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::protocol::{DEFAULT_EXTENSION_ID, NATIVE_HOST_NAME, home_dir};
use crate::registry::DiscoveryTarget;

#[cfg(windows)]
const BINARY_NAME: &str = "cdpbridge.exe";
#[cfg(not(windows))]
const BINARY_NAME: &str = "cdpbridge";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserTarget {
    Chrome,
    ChromeBeta,
    ChromeUnstable,
    ChromeCanary,
    ChromeTesting,
    Chromium,
    Helium,
    Brave,
    Edge,
    Vivaldi,
    Opera,
    Arc,
}

impl BrowserTarget {
    const ALL: [Self; 12] = [
        Self::Chrome,
        Self::ChromeBeta,
        Self::ChromeUnstable,
        Self::ChromeCanary,
        Self::ChromeTesting,
        Self::Chromium,
        Self::Helium,
        Self::Brave,
        Self::Edge,
        Self::Vivaldi,
        Self::Opera,
        Self::Arc,
    ];

    fn supported_on_current_os(self) -> bool {
        #[cfg(target_os = "linux")]
        {
            !matches!(self, Self::ChromeCanary | Self::Arc)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = self;
            true
        }
    }

    fn from_single(s: &str) -> Result<Self, String> {
        let lower = s.trim().to_ascii_lowercase();
        match crate::protocol::normalize_browser_alias(&lower) {
            "chrome" => Ok(Self::Chrome),
            "chrome-beta" => Ok(Self::ChromeBeta),
            "chrome-unstable" => Ok(Self::ChromeUnstable),
            "chrome-canary" => Ok(Self::ChromeCanary),
            "chrome-testing" => Ok(Self::ChromeTesting),
            "chromium" => Ok(Self::Chromium),
            "helium" => Ok(Self::Helium),
            "brave" => Ok(Self::Brave),
            "edge" => Ok(Self::Edge),
            "vivaldi" => Ok(Self::Vivaldi),
            "opera" => Ok(Self::Opera),
            "arc" => Ok(Self::Arc),
            other => Err(format!("Unsupported --browser value: {other}")),
        }
    }

    fn parse_install_arg(s: &str, home: &Path) -> Result<Vec<Self>, String> {
        let trimmed = s.trim();
        if trimmed.eq_ignore_ascii_case("auto") {
            let detected: Vec<Self> = Self::ALL
                .iter()
                .copied()
                .filter(|t| t.supported_on_current_os() && t.is_installed(home))
                .collect();
            return Ok(if detected.is_empty() {
                vec![Self::Chrome]
            } else {
                detected
            });
        }
        let targets = Self::parse_list_or_all(trimmed)?;
        let filtered: Vec<Self> = targets
            .into_iter()
            .filter(|t| t.supported_on_current_os())
            .collect();
        if filtered.is_empty() {
            return Err(format!(
                "None of the requested browsers ('{trimmed}') are supported on this OS"
            ));
        }
        Ok(filtered)
    }

    fn parse_uninstall_arg(s: &str) -> Result<Vec<Self>, String> {
        let targets = Self::parse_list_or_all(s.trim())?;
        Ok(targets
            .into_iter()
            .filter(|t| t.supported_on_current_os())
            .collect())
    }

    fn parse_list_or_all(trimmed: &str) -> Result<Vec<Self>, String> {
        if trimmed.eq_ignore_ascii_case("all") {
            return Ok(Self::ALL
                .iter()
                .copied()
                .filter(|t| t.supported_on_current_os())
                .collect());
        }
        let mut out = Vec::new();
        for part in trimmed.split(',') {
            let p = part.trim();
            if p.is_empty() {
                continue;
            }
            if p.eq_ignore_ascii_case("all") {
                return Ok(Self::ALL
                    .iter()
                    .copied()
                    .filter(|t| t.supported_on_current_os())
                    .collect());
            }
            let target = Self::from_single(p)?;
            if !out.contains(&target) {
                out.push(target);
            }
        }
        if out.is_empty() {
            return Err(
                "--browser requires at least one browser name, 'auto', or 'all'".to_string(),
            );
        }
        Ok(out)
    }

    #[cfg(any(target_os = "linux", not(any(target_os = "macos", windows)), test))]
    pub(crate) fn linux_config_root_dir(self, home: &Path) -> Option<PathBuf> {
        let cfg = home.join(".config");
        match self {
            Self::Chrome => Some(cfg.join("google-chrome")),
            Self::ChromeBeta => Some(cfg.join("google-chrome-beta")),
            Self::ChromeUnstable => Some(cfg.join("google-chrome-unstable")),
            Self::ChromeCanary => None,
            Self::ChromeTesting => Some(cfg.join("google-chrome-for-testing")),
            Self::Chromium => Some(cfg.join("chromium")),
            Self::Helium => Some(cfg.join("net.imput.helium")),
            Self::Brave => Some(cfg.join("BraveSoftware/Brave-Browser")),
            Self::Edge => Some(cfg.join("microsoft-edge")),
            Self::Vivaldi => Some(cfg.join("vivaldi")),
            Self::Opera => Some(cfg.join("opera")),
            Self::Arc => None,
        }
    }

    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn macos_config_root_dir(self, home: &Path) -> PathBuf {
        let app_sup = home.join("Library/Application Support");
        match self {
            Self::Chrome => app_sup.join("Google/Chrome"),
            Self::ChromeBeta => app_sup.join("Google/Chrome Beta"),
            Self::ChromeUnstable => app_sup.join("Google/Chrome Dev"),
            Self::ChromeCanary => app_sup.join("Google/Chrome Canary"),
            Self::ChromeTesting => app_sup.join("Google/ChromeForTesting"),
            Self::Chromium => app_sup.join("Chromium"),
            Self::Helium => app_sup.join("net.imput.helium"),
            Self::Brave => app_sup.join("BraveSoftware/Brave-Browser"),
            Self::Edge => app_sup.join("Microsoft Edge"),
            Self::Vivaldi => app_sup.join("Vivaldi"),
            Self::Opera => app_sup.join("com.operasoftware.Opera"),
            Self::Arc => app_sup.join("Arc/User Data"),
        }
    }

    #[cfg(any(windows, test))]
    pub(crate) fn windows_registry_subkey(self) -> String {
        let vendor = match self {
            Self::Chrome => r"Software\Google\Chrome",
            Self::ChromeBeta => r"Software\Google\Chrome Beta",
            Self::ChromeUnstable => r"Software\Google\Chrome Dev",
            Self::ChromeCanary => r"Software\Google\Chrome SxS",
            Self::ChromeTesting => r"Software\Google\Chrome for Testing",
            Self::Chromium => r"Software\Chromium",
            Self::Helium => r"Software\net.imput.helium",
            Self::Brave => r"Software\BraveSoftware\Brave-Browser",
            Self::Edge => r"Software\Microsoft\Edge",
            Self::Vivaldi => r"Software\Vivaldi",
            Self::Opera => r"Software\Opera Software",
            Self::Arc => r"Software\The Browser Company\Arc",
        };
        format!(r"{vendor}\NativeMessagingHosts\{NATIVE_HOST_NAME}")
    }

    #[cfg(any(windows, test))]
    pub(crate) fn windows_user_data_dir(
        self,
        local_app_data: &Path,
        roaming_app_data: &Path,
    ) -> PathBuf {
        match self {
            Self::Chrome => local_app_data.join(r"Google\Chrome\User Data"),
            Self::ChromeBeta => local_app_data.join(r"Google\Chrome Beta\User Data"),
            Self::ChromeUnstable => local_app_data.join(r"Google\Chrome Dev\User Data"),
            Self::ChromeCanary => local_app_data.join(r"Google\Chrome SxS\User Data"),
            Self::ChromeTesting => local_app_data.join(r"Google\Chrome for Testing\User Data"),
            Self::Chromium => local_app_data.join(r"Chromium\User Data"),
            Self::Helium => local_app_data.join(r"net.imput.helium\User Data"),
            Self::Brave => local_app_data.join(r"BraveSoftware\Brave-Browser\User Data"),
            Self::Edge => local_app_data.join(r"Microsoft\Edge\User Data"),
            Self::Vivaldi => local_app_data.join(r"Vivaldi\User Data"),
            Self::Opera => roaming_app_data.join(r"Opera Software\Opera Stable"),
            Self::Arc => local_app_data.join(r"Arc\User Data"),
        }
    }

    fn is_installed(self, home: &Path) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.macos_config_root_dir(home).exists()
        }
        #[cfg(target_os = "linux")]
        {
            self.linux_config_root_dir(home)
                .is_some_and(|dir| dir.exists())
        }
        #[cfg(windows)]
        {
            let local_ad = home.join("AppData").join("Local");
            let roaming_ad = home.join("AppData").join("Roaming");
            self.windows_user_data_dir(&local_ad, &roaming_ad).exists()
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
        {
            self.linux_config_root_dir(home)
                .is_some_and(|dir| dir.exists())
        }
    }

    fn slug(self) -> &'static str {
        match self {
            Self::Chrome => "chrome",
            Self::ChromeBeta => "chrome-beta",
            Self::ChromeUnstable => "chrome-unstable",
            Self::ChromeCanary => "chrome-canary",
            Self::ChromeTesting => "chrome-testing",
            Self::Chromium => "chromium",
            Self::Helium => "helium",
            Self::Brave => "brave",
            Self::Edge => "edge",
            Self::Vivaldi => "vivaldi",
            Self::Opera => "opera",
            Self::Arc => "arc",
        }
    }

    #[cfg(unix)]
    fn native_hosts_dir(self, home: &Path) -> Option<PathBuf> {
        #[cfg(target_os = "macos")]
        {
            Some(
                self.macos_config_root_dir(home)
                    .join("NativeMessagingHosts"),
            )
        }
        #[cfg(not(target_os = "macos"))]
        {
            self.linux_config_root_dir(home)
                .map(|dir| dir.join("NativeMessagingHosts"))
        }
    }
}

fn default_bin_dir(home: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        home.join("AppData")
            .join("Local")
            .join("CdpBridge")
            .join("bin")
    }
    #[cfg(not(windows))]
    {
        home.join(".local/bin")
    }
}

#[cfg(windows)]
fn windows_manifest_path(home: &Path) -> PathBuf {
    home.join("AppData")
        .join("Local")
        .join("CdpBridge")
        .join("hosts")
        .join(format!("{NATIVE_HOST_NAME}.json"))
}

fn same_file(a: &Path, b: &Path) -> bool {
    matches!(
        (std::fs::canonicalize(a), std::fs::canonicalize(b)),
        (Ok(x), Ok(y)) if x == y
    )
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(windows)]
    {
        path.extension().is_some_and(|e| {
            e.eq_ignore_ascii_case("exe")
                || e.eq_ignore_ascii_case("cmd")
                || e.eq_ignore_ascii_case("bat")
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        true
    }
}

fn atomic_write(path: &Path, bytes: &[u8], mode_override: Option<u32>) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;

    #[cfg(unix)]
    let target_perms = if let Some(mode) = mode_override {
        Some(std::fs::Permissions::from_mode(mode))
    } else {
        std::fs::metadata(path).ok().map(|m| m.permissions())
    };
    #[cfg(not(unix))]
    let _ = mode_override;

    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp_path = parent.join(format!(
        ".{file_name}.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));

    let res = (|| -> Result<(), String> {
        let mut open_opts = std::fs::OpenOptions::new();
        open_opts.write(true).create_new(true);
        #[cfg(unix)]
        if target_perms.is_some() {
            // Start restricted so secrets aren't briefly readable under the process umask before chmod.
            open_opts.mode(0o600);
        }
        let mut file = open_opts
            .open(&tmp_path)
            .map_err(|e| format!("Failed creating temp file {}: {e}", tmp_path.display()))?;
        file.write_all(bytes)
            .map_err(|e| format!("Failed writing temp file {}: {e}", tmp_path.display()))?;
        file.flush()
            .map_err(|e| format!("Failed flushing temp file {}: {e}", tmp_path.display()))?;
        drop(file);
        #[cfg(unix)]
        if let Some(perms) = target_perms {
            std::fs::set_permissions(&tmp_path, perms).map_err(|e| {
                format!("Failed setting permissions on {}: {e}", tmp_path.display())
            })?;
        }
        #[cfg(windows)]
        if path.exists() {
            let _ = std::fs::remove_file(path);
        }
        std::fs::rename(&tmp_path, path).map_err(|e| {
            format!(
                "Failed renaming {} to {}: {e}",
                tmp_path.display(),
                path.display()
            )
        })?;
        Ok(())
    })();

    if res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    res
}

fn install_binary_atomic(current_exe: &Path, target_bin: &Path) -> Result<(), String> {
    let target_bin_dir = target_bin
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let tmp_bin = target_bin_dir.join(format!(
        ".cdpbridge.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::copy(current_exe, &tmp_bin).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    if let Err(err) = std::fs::set_permissions(&tmp_bin, std::fs::Permissions::from_mode(0o755)) {
        let _ = std::fs::remove_file(&tmp_bin);
        return Err(err.to_string());
    }

    if let Err(err) = std::fs::rename(&tmp_bin, target_bin) {
        #[cfg(windows)]
        {
            // On Windows, a running executable cannot be overwritten directly, but it CAN be
            // renamed aside to `.old` before placing the new binary.
            let old_bin = target_bin.with_extension("exe.old");
            let _ = std::fs::remove_file(&old_bin);
            if target_bin.exists() && std::fs::rename(target_bin, &old_bin).is_ok() {
                if let Err(err2) = std::fs::rename(&tmp_bin, target_bin) {
                    let _ = std::fs::rename(&old_bin, target_bin);
                    let _ = std::fs::remove_file(&tmp_bin);
                    return Err(err2.to_string());
                }
                let _ = std::fs::remove_file(&old_bin);
                return Ok(());
            }
        }
        let _ = std::fs::remove_file(&tmp_bin);
        return Err(err.to_string());
    }
    Ok(())
}

fn resolve_against_cwd(path: PathBuf, cwd: &Path) -> PathBuf {
    if path.is_relative() {
        cwd.join(path)
    } else {
        path
    }
}

fn validate_extension_id(extension_id: &str) -> Result<(), String> {
    if extension_id.len() != 32 || !extension_id.bytes().all(|b| (b'a'..=b'p').contains(&b)) {
        return Err(format!(
            "Invalid Chrome extension ID '{extension_id}' (expected 32 lowercase letters a-p)"
        ));
    }
    Ok(())
}

fn host_path_string(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    {
        crate::protocol::strip_windows_verbatim_prefix(&raw)
    }
    #[cfg(not(windows))]
    {
        raw.into_owned()
    }
}

pub fn run_install(args: &[String]) -> Result<(), String> {
    let home = home_dir()?;
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    run_install_with_env(
        args,
        &home,
        &cwd,
        #[cfg(windows)]
        None,
    )
}

fn run_install_with_env(
    args: &[String],
    home: &Path,
    cwd: &Path,
    #[cfg(windows)] reg_prefix: Option<&str>,
) -> Result<(), String> {
    let mut extension_id = DEFAULT_EXTENSION_ID.to_string();
    let mut browser_arg: Option<String> = None;
    let mut install_mcp = false;
    let mut extra_mcp_configs: Vec<PathBuf> = Vec::new();
    let mut skill_src: Option<PathBuf> = None;
    let mut bin_dir: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--extension-id" => {
                i += 1;
                extension_id = args
                    .get(i)
                    .ok_or("--extension-id requires a value")?
                    .trim()
                    .to_string();
            }
            "--browser" => {
                i += 1;
                let b = args.get(i).ok_or("--browser requires a value")?;
                browser_arg = Some(b.to_string());
            }
            "--mcp" => {
                install_mcp = true;
            }
            "--mcp-config" => {
                i += 1;
                let p = args
                    .get(i)
                    .ok_or("--mcp-config requires a JSON file path")?;
                extra_mcp_configs.push(PathBuf::from(p));
            }
            "--skill" => {
                i += 1;
                let s = args.get(i).ok_or("--skill requires a path to SKILL.md")?;
                skill_src = Some(PathBuf::from(s));
            }
            "--bin-dir" => {
                i += 1;
                let d = args.get(i).ok_or("--bin-dir requires a directory path")?;
                bin_dir = Some(PathBuf::from(d));
            }
            other => return Err(format!("Unknown install flag: {other}")),
        }
        i += 1;
    }

    validate_extension_id(&extension_id)?;
    let browsers =
        BrowserTarget::parse_install_arg(browser_arg.as_deref().unwrap_or("auto"), home)?;

    let target_bin_dir = bin_dir
        .map(|d| resolve_against_cwd(d, cwd))
        .unwrap_or_else(|| default_bin_dir(home));
    std::fs::create_dir_all(&target_bin_dir).map_err(|e| e.to_string())?;
    let target_bin_dir = std::fs::canonicalize(&target_bin_dir).map_err(|e| e.to_string())?;
    let target_bin = target_bin_dir.join(BINARY_NAME);
    let target_bin_str = host_path_string(&target_bin);

    let current_exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if !same_file(&current_exe, &target_bin) {
        install_binary_atomic(&current_exe, &target_bin)?;
        println!("Installed binary: {target_bin_str}");
    } else {
        println!("Binary already at: {target_bin_str}");
    }

    let host_manifest = json!({
        "name": NATIVE_HOST_NAME,
        "description": "CdpBridge Native Messaging Host",
        "path": target_bin_str,
        "type": "stdio",
        "allowed_origins": [
            format!("chrome-extension://{extension_id}/")
        ]
    });
    let host_json = serde_json::to_string_pretty(&host_manifest).map_err(|e| e.to_string())? + "\n";

    #[cfg(unix)]
    for target in browsers {
        let Some(dir) = target.native_hosts_dir(home) else {
            continue;
        };
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let manifest_path = dir.join(format!("{NATIVE_HOST_NAME}.json"));
        atomic_write(&manifest_path, host_json.as_bytes(), None)?;
        println!(
            "Registered NativeMessagingHost ({}): {}",
            target.slug(),
            manifest_path.display()
        );
    }

    #[cfg(windows)]
    {
        let manifest_path = windows_manifest_path(home);
        atomic_write(&manifest_path, host_json.as_bytes(), None)?;
        let manifest_abs = std::fs::canonicalize(&manifest_path).unwrap_or(manifest_path);
        let manifest_str = host_path_string(&manifest_abs);
        println!("Wrote NativeMessagingHost manifest: {manifest_str}");

        for target in browsers {
            let subkey = win_reg::prefixed_subkey(reg_prefix, &target.windows_registry_subkey());
            win_reg::set_default_sz(&subkey, &manifest_str)?;
            println!(
                "Registered NativeMessagingHost ({}): HKCU\\{subkey}",
                target.slug()
            );
        }
    }

    if install_mcp {
        let mcp_path = home.join(".gemini/config/mcp_config.json");
        merge_mcp_config(&mcp_path, Path::new(&target_bin_str))?;
        println!(
            "Registered MCP server 'cdpbridge' in: {}",
            mcp_path.display()
        );
    }

    for extra_path in extra_mcp_configs {
        let resolved = resolve_against_cwd(extra_path, cwd);
        merge_mcp_config(&resolved, Path::new(&target_bin_str))?;
        println!(
            "Registered MCP server 'cdpbridge' in: {}",
            resolved.display()
        );
    }

    if let Some(src) = skill_src.map(|s| resolve_against_cwd(s, cwd)) {
        let skill_dir = home.join(".gemini/config/skills/cdpbridge");
        std::fs::create_dir_all(&skill_dir).map_err(|e| e.to_string())?;
        let dst = skill_dir.join("SKILL.md");
        if !same_file(&src, &dst) {
            let bytes = std::fs::read(&src)
                .map_err(|e| format!("Failed reading skill {}: {e}", src.display()))?;
            atomic_write(&dst, &bytes, None)?;
            println!("Installed skill: {}", dst.display());
        } else {
            println!("Skill already at: {}", dst.display());
        }
    }

    Ok(())
}

pub fn merge_mcp_config(mcp_path: &Path, binary_path: &Path) -> Result<(), String> {
    if let Some(parent) = mcp_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let mut root = if mcp_path.exists() {
        let raw = std::fs::read_to_string(mcp_path).map_err(|e| e.to_string())?;
        if raw.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str::<Value>(&raw)
                .map_err(|e| format!("Failed parsing {}: {e}", mcp_path.display()))?
        }
    } else {
        json!({})
    };

    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| format!("{} must be a JSON object", mcp_path.display()))?;

    let servers_val = root_obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let servers_obj = servers_val
        .as_object_mut()
        .ok_or_else(|| "mcpServers must be a JSON object".to_string())?;

    servers_obj.insert(
        "cdpbridge".to_string(),
        json!({
            "command": host_path_string(binary_path),
            "args": ["mcp"]
        }),
    );

    let mode_override = if mcp_path.exists() { None } else { Some(0o600) };
    let out = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())? + "\n";
    atomic_write(mcp_path, out.as_bytes(), mode_override)
}

pub fn run_uninstall(args: &[String]) -> Result<(), String> {
    let home = home_dir()?;
    run_uninstall_with_home(
        args,
        &home,
        #[cfg(windows)]
        None,
    )
}

fn run_uninstall_with_home(
    args: &[String],
    home: &Path,
    #[cfg(windows)] reg_prefix: Option<&str>,
) -> Result<(), String> {
    let mut browser_arg: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--browser" => {
                i += 1;
                let b = args.get(i).ok_or("--browser requires a value")?;
                browser_arg = Some(b.to_string());
            }
            other => return Err(format!("Unknown uninstall flag: {other}")),
        }
        i += 1;
    }

    let browsers = BrowserTarget::parse_uninstall_arg(browser_arg.as_deref().unwrap_or("all"))?;

    #[cfg(unix)]
    let remaining_browsers: Vec<&'static str> = {
        for target in browsers {
            let Some(dir) = target.native_hosts_dir(home) else {
                continue;
            };
            let manifest_path = dir.join(format!("{NATIVE_HOST_NAME}.json"));
            if manifest_path.exists() {
                std::fs::remove_file(&manifest_path).map_err(|e| e.to_string())?;
                println!("Removed NativeMessagingHost: {}", manifest_path.display());
            }
        }

        BrowserTarget::ALL
            .iter()
            .copied()
            .filter(|target| {
                target.supported_on_current_os()
                    && target
                        .native_hosts_dir(home)
                        .is_some_and(|d| d.join(format!("{NATIVE_HOST_NAME}.json")).exists())
            })
            .map(BrowserTarget::slug)
            .collect()
    };

    #[cfg(windows)]
    let remaining_browsers: Vec<&'static str> = {
        for target in browsers {
            let subkey = win_reg::prefixed_subkey(reg_prefix, &target.windows_registry_subkey());
            if win_reg::delete_key(&subkey)? {
                println!(
                    "Removed NativeMessagingHost ({}): HKCU\\{subkey}",
                    target.slug()
                );
            }
        }

        let remaining: Vec<&'static str> = BrowserTarget::ALL
            .iter()
            .copied()
            .filter(|target| {
                let subkey =
                    win_reg::prefixed_subkey(reg_prefix, &target.windows_registry_subkey());
                win_reg::get_default_sz(&subkey).is_some()
            })
            .map(BrowserTarget::slug)
            .collect();

        if remaining.is_empty() {
            let manifest_path = windows_manifest_path(home);
            if manifest_path.exists() {
                std::fs::remove_file(&manifest_path).map_err(|e| e.to_string())?;
                println!("Removed manifest: {}", manifest_path.display());
            }
        }
        remaining
    };

    if !remaining_browsers.is_empty() {
        println!(
            "Kept shared MCP config & skill because other browser manifests remain: {}",
            remaining_browsers.join(", ")
        );
        return Ok(());
    }

    let mcp_path = home.join(".gemini/config/mcp_config.json");
    if mcp_path.exists() {
        let raw = std::fs::read_to_string(&mcp_path).map_err(|e| e.to_string())?;
        let mut root = serde_json::from_str::<Value>(&raw)
            .map_err(|e| format!("Failed parsing {}: {e}", mcp_path.display()))?;
        if let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut)
            && servers.remove("cdpbridge").is_some()
        {
            let out = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())? + "\n";
            atomic_write(&mcp_path, out.as_bytes(), None)?;
            println!("Removed 'cdpbridge' from {}", mcp_path.display());
        }
    }

    let skill_dir = home.join(".gemini/config/skills/cdpbridge");
    if skill_dir.exists() {
        std::fs::remove_dir_all(&skill_dir).map_err(|e| e.to_string())?;
        println!("Removed skill directory: {}", skill_dir.display());
    }

    Ok(())
}

pub async fn run_status(args: &[String]) -> Result<(), String> {
    let home = home_dir()?;
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let target = DiscoveryTarget::from_env();
    run_status_with_env(
        args,
        &home,
        &cwd,
        &target,
        #[cfg(windows)]
        None,
    )
    .await
}

async fn run_status_with_env(
    args: &[String],
    home: &Path,
    cwd: &Path,
    target: &DiscoveryTarget,
    #[cfg(windows)] reg_prefix: Option<&str>,
) -> Result<(), String> {
    let mut extension_id = DEFAULT_EXTENSION_ID.to_string();
    let mut bin_dir: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--extension-id" => {
                i += 1;
                extension_id = args
                    .get(i)
                    .ok_or("--extension-id requires a value")?
                    .trim()
                    .to_string();
            }
            "--bin-dir" => {
                i += 1;
                let d = args.get(i).ok_or("--bin-dir requires a directory path")?;
                bin_dir = Some(PathBuf::from(d));
            }
            other => return Err(format!("Unknown status flag: {other}")),
        }
        i += 1;
    }

    validate_extension_id(&extension_id)?;

    let bin_path = bin_dir
        .map(|d| resolve_against_cwd(d, cwd))
        .unwrap_or_else(|| default_bin_dir(home))
        .join(BINARY_NAME);
    let bin_state = if is_executable_file(&bin_path) {
        "installed"
    } else if bin_path.exists() {
        "WARNING: not an executable file"
    } else {
        "missing"
    };
    println!("Binary:      {} ({bin_state})", bin_path.display());

    let expected_origin = format!("chrome-extension://{extension_id}/");
    let mut found_manifests = 0usize;

    #[cfg(unix)]
    for browser_target in BrowserTarget::ALL {
        if !browser_target.supported_on_current_os() {
            continue;
        }
        let Some(dir) = browser_target.native_hosts_dir(home) else {
            continue;
        };
        let manifest_path = dir.join(format!("{NATIVE_HOST_NAME}.json"));
        if manifest_path.exists() {
            found_manifests += 1;
            let detail = inspect_host_manifest(&manifest_path, &expected_origin);
            println!(
                "Host JSON:   [{}] {} ({detail})",
                browser_target.slug(),
                manifest_path.display()
            );
        }
    }

    #[cfg(windows)]
    for browser_target in BrowserTarget::ALL {
        let subkey =
            win_reg::prefixed_subkey(reg_prefix, &browser_target.windows_registry_subkey());
        if let Some(manifest_str) = win_reg::get_default_sz(&subkey) {
            found_manifests += 1;
            let detail = inspect_host_manifest(Path::new(&manifest_str), &expected_origin);
            println!(
                "Host Reg:    [{}] HKCU\\{subkey} -> {manifest_str} ({detail})",
                browser_target.slug()
            );
        }
    }

    if found_manifests == 0 {
        println!("Host JSON:   none registered");
    }

    let mcp_path = home.join(".gemini/config/mcp_config.json");
    let mcp_detail = inspect_mcp_config(&mcp_path);
    println!("MCP Config:  {} ({mcp_detail})", mcp_path.display());

    let skill_path = home.join(".gemini/config/skills/cdpbridge/SKILL.md");
    println!(
        "Skill:       {} ({})",
        skill_path.display(),
        if skill_path.exists() {
            "installed"
        } else {
            "missing"
        }
    );

    match target {
        DiscoveryTarget::SingleSocket(sock) => {
            println!("IPC path:    {}", sock.display());
        }
        DiscoveryTarget::Directory { dir, legacy_socket } => {
            println!("IPC dir:     {}", dir.display());
            if let Some(leg) = legacy_socket {
                println!("Legacy sock: {}", leg.display());
            }
        }
    }

    let hosts = crate::registry::discover_hosts(target).await;
    if hosts.is_empty() {
        println!("Live Bridge: NOT RUNNING (no connected browsers)");
    } else {
        println!("Live Bridge: CONNECTED ({} instance(s))", hosts.len());
        for host in hosts {
            println!(
                "  - {} -> {}",
                host.display_label(),
                serde_json::to_string_pretty(&host.to_summary_json()).unwrap_or_default()
            );
        }
    }

    Ok(())
}

fn inspect_host_manifest(manifest_path: &Path, expected_origin: &str) -> String {
    let Ok(raw) = std::fs::read_to_string(manifest_path) else {
        return "unreadable".to_string();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return "invalid JSON".to_string();
    };
    let bin_path = val.get("path").and_then(Value::as_str).unwrap_or("");
    let bin_ok = !bin_path.is_empty() && is_executable_file(Path::new(bin_path));
    let type_ok = val.get("type").and_then(Value::as_str) == Some("stdio");
    let origin_ok = val
        .get("allowed_origins")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(expected_origin)));

    if bin_ok && type_ok && origin_ok {
        return format!("present, path+type+origin OK ({bin_path})");
    }

    let mut warnings = Vec::new();
    if !bin_ok {
        if bin_path.is_empty() {
            warnings.push("host path missing".to_string());
        } else if Path::new(bin_path).exists() {
            warnings.push(format!("host path not executable file ({bin_path})"));
        } else {
            warnings.push(format!("host path missing ({bin_path})"));
        }
    }
    if !type_ok {
        let got_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        warnings.push(format!("type '{got_type}' != 'stdio'"));
    }
    if !origin_ok {
        warnings.push("allowed_origins mismatch".to_string());
    }
    format!("WARNING: {}", warnings.join("; "))
}

fn inspect_mcp_config(mcp_path: &Path) -> String {
    if !mcp_path.exists() {
        return "cdpbridge not registered".to_string();
    }
    let Ok(raw) = std::fs::read_to_string(mcp_path) else {
        return "WARNING: unreadable".to_string();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return "WARNING: invalid JSON".to_string();
    };
    let Some(entry) = val.get("mcpServers").and_then(|s| s.get("cdpbridge")) else {
        return "cdpbridge not registered".to_string();
    };
    let cmd = entry.get("command").and_then(Value::as_str).unwrap_or("");
    if cmd.is_empty() {
        return "WARNING: cdpbridge command missing".to_string();
    }
    if !is_executable_file(Path::new(cmd)) {
        return format!("WARNING: cdpbridge command missing or not executable ({cmd})");
    }
    format!("cdpbridge registered ({cmd})")
}

#[cfg(windows)]
mod win_reg {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE,
        REG_SZ, RegCloseKey, RegCreateKeyExW, RegDeleteKeyW, RegOpenKeyExW, RegQueryValueExW,
        RegSetValueExW,
    };

    struct HkeyGuard(HKEY);
    impl Drop for HkeyGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    RegCloseKey(self.0);
                }
            }
        }
    }

    fn to_wide_nul(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn prefixed_subkey(prefix: Option<&str>, subkey: &str) -> String {
        match prefix {
            Some(p) if !p.is_empty() => format!(r"{p}\{subkey}"),
            _ => subkey.to_string(),
        }
    }

    pub fn set_default_sz(subkey: &str, value: &str) -> Result<(), String> {
        let wide_subkey = to_wide_nul(subkey);
        let mut hkey: HKEY = ptr::null_mut();
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                wide_subkey.as_ptr(),
                0,
                ptr::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                ptr::null(),
                &mut hkey,
                ptr::null_mut(),
            )
        };
        if status != ERROR_SUCCESS {
            return Err(format!(
                "Failed creating registry key HKCU\\{subkey} (error {status})"
            ));
        }
        let _guard = HkeyGuard(hkey);

        let wide_val = to_wide_nul(value);
        let byte_len = (wide_val.len() * std::mem::size_of::<u16>()) as u32;
        let status = unsafe {
            RegSetValueExW(
                hkey,
                ptr::null(),
                0,
                REG_SZ,
                wide_val.as_ptr().cast::<u8>(),
                byte_len,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(format!(
                "Failed writing registry value HKCU\\{subkey} (error {status})"
            ));
        }
        Ok(())
    }

    pub fn get_default_sz(subkey: &str) -> Option<String> {
        let wide_subkey = to_wide_nul(subkey);
        let mut hkey: HKEY = ptr::null_mut();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                wide_subkey.as_ptr(),
                0,
                KEY_READ,
                &mut hkey,
            )
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        let _guard = HkeyGuard(hkey);

        let mut val_type: u32 = 0;
        let mut byte_len: u32 = 0;
        let status = unsafe {
            RegQueryValueExW(
                hkey,
                ptr::null(),
                ptr::null_mut(),
                &mut val_type,
                ptr::null_mut(),
                &mut byte_len,
            )
        };
        if status != ERROR_SUCCESS
            || (val_type != REG_SZ && val_type != REG_EXPAND_SZ)
            || byte_len == 0
        {
            return None;
        }

        let u16_len = (byte_len as usize).div_ceil(2);
        let mut buf = vec![0u16; u16_len];
        let mut actual_bytes = (buf.len() * 2) as u32;
        let status = unsafe {
            RegQueryValueExW(
                hkey,
                ptr::null(),
                ptr::null_mut(),
                &mut val_type,
                buf.as_mut_ptr().cast::<u8>(),
                &mut actual_bytes,
            )
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        let words = (actual_bytes as usize) / 2;
        let slice = &buf[..words.min(buf.len())];
        let trimmed_len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        Some(String::from_utf16_lossy(&slice[..trimmed_len]))
    }

    pub fn delete_key(subkey: &str) -> Result<bool, String> {
        let wide_subkey = to_wide_nul(subkey);
        let status = unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, wide_subkey.as_ptr()) };
        if status == ERROR_SUCCESS {
            Ok(true)
        } else if status == ERROR_FILE_NOT_FOUND {
            Ok(false)
        } else {
            Err(format!(
                "Failed deleting registry key HKCU\\{subkey} (error {status})"
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_file_returns_false_for_missing_files_and_true_for_matching_files() {
        let dir =
            std::env::temp_dir().join(format!("cdpbridge-same-file-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.txt");
        let missing1 = dir.join("missing1.txt");
        let missing2 = dir.join("missing2.txt");

        assert!(!same_file(&missing1, &missing2));
        std::fs::write(&a, b"hi").unwrap();
        assert!(!same_file(&a, &missing1));
        assert!(same_file(&a, &a));

        #[cfg(unix)]
        {
            let b = dir.join("b.txt");
            std::os::unix::fs::symlink(&a, &b).unwrap();
            assert!(same_file(&a, &b));
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_preserves_permissions_and_applies_override() {
        let dir = std::env::temp_dir().join(format!("cdpbridge-aw-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("config.json");

        atomic_write(&file, b"v1", Some(0o640)).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"v1");
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o640
        );

        atomic_write(&file, b"v2", None).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"v2");
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o640
        );

        atomic_write(&file, b"v3", Some(0o400)).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"v3");
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o400
        );

        // No stray .tmp files left behind.
        let entries: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(entries.len(), 1);

        #[cfg(unix)]
        let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_mcp_config_preserves_existing_servers_and_errors_on_corrupt_json() {
        let dir =
            std::env::temp_dir().join(format!("cdpbridge-install-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let fresh_mcp = dir.join("fresh/mcp_config.json");
        merge_mcp_config(&fresh_mcp, Path::new("/tmp/cdpbridge")).unwrap();
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&fresh_mcp).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let mcp_path = dir.join("mcp_config.json");
        std::fs::write(
            &mcp_path,
            r#"{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["@playwright/mcp"],
      "env": { "SECRET_KEEP": "keep-me" }
    }
  }
}
"#,
        )
        .unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&mcp_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        merge_mcp_config(&mcp_path, Path::new("/tmp/cdpbridge")).unwrap();
        let parsed: Value =
            serde_json::from_str(&std::fs::read_to_string(&mcp_path).unwrap()).unwrap();
        assert_eq!(
            parsed["mcpServers"]["playwright"]["env"]["SECRET_KEEP"],
            "keep-me"
        );
        assert_eq!(
            parsed["mcpServers"]["cdpbridge"]["command"],
            "/tmp/cdpbridge"
        );
        assert_eq!(parsed["mcpServers"]["cdpbridge"]["args"][0], "mcp");
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&mcp_path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let bad_path = dir.join("bad.json");
        std::fs::write(&bad_path, "{ not json").unwrap();
        assert!(merge_mcp_config(&bad_path, Path::new("/tmp/cdpbridge")).is_err());

        std::fs::write(&bad_path, "[]").unwrap();
        assert!(merge_mcp_config(&bad_path, Path::new("/tmp/cdpbridge")).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspect_host_manifest_and_mcp_config_report_warnings() {
        let dir = std::env::temp_dir().join(format!("cdpbridge-inspect-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let exec_bin = dir.join(if cfg!(windows) {
            "bridge-exec.exe"
        } else {
            "bridge-exec"
        });
        std::fs::write(&exec_bin, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&exec_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let nonexec_bin = dir.join("bridge-noexec.txt");
        std::fs::write(&nonexec_bin, b"data").unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&nonexec_bin, std::fs::Permissions::from_mode(0o644)).unwrap();

        let origin = format!("chrome-extension://{DEFAULT_EXTENSION_ID}/");
        let manifest = dir.join("host.json");

        std::fs::write(
            &manifest,
            json!({
                "path": exec_bin.to_string_lossy(),
                "type": "stdio",
                "allowed_origins": [origin]
            })
            .to_string(),
        )
        .unwrap();
        let ok_msg = inspect_host_manifest(&manifest, &origin);
        assert!(ok_msg.contains("OK"), "got: {ok_msg}");

        std::fs::write(
            &manifest,
            json!({
                "path": nonexec_bin.to_string_lossy(),
                "type": "stdio",
                "allowed_origins": [origin]
            })
            .to_string(),
        )
        .unwrap();
        let noexec_msg = inspect_host_manifest(&manifest, &origin);
        assert!(
            noexec_msg.contains("WARNING") && noexec_msg.contains("not executable"),
            "got: {noexec_msg}"
        );

        std::fs::write(
            &manifest,
            json!({
                "path": exec_bin.to_string_lossy(),
                "type": "pipe",
                "allowed_origins": ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"]
            })
            .to_string(),
        )
        .unwrap();
        let bad_type_msg = inspect_host_manifest(&manifest, &origin);
        assert!(
            bad_type_msg.contains("WARNING")
                && bad_type_msg.contains("stdio")
                && bad_type_msg.contains("allowed_origins"),
            "got: {bad_type_msg}"
        );

        std::fs::write(&manifest, "{bad").unwrap();
        assert_eq!(inspect_host_manifest(&manifest, &origin), "invalid JSON");

        let mcp = dir.join("mcp.json");
        std::fs::write(
            &mcp,
            json!({ "mcpServers": { "cdpbridge": { "command": nonexec_bin.to_string_lossy(), "args": ["mcp"] } } }).to_string(),
        )
        .unwrap();
        assert!(inspect_mcp_config(&mcp).contains("WARNING"));

        std::fs::write(
            &mcp,
            json!({ "mcpServers": { "cdpbridge": { "command": exec_bin.to_string_lossy(), "args": ["mcp"] } } }).to_string(),
        )
        .unwrap();
        assert!(inspect_mcp_config(&mcp).contains("cdpbridge registered"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cross_platform_browser_paths_and_registry_keys_are_well_formed() {
        let home = Path::new("/home/tester");
        assert_eq!(
            BrowserTarget::Helium.linux_config_root_dir(home),
            Some(PathBuf::from("/home/tester/.config/net.imput.helium"))
        );
        assert_eq!(
            BrowserTarget::ChromeCanary.linux_config_root_dir(home),
            None
        );
        assert_eq!(BrowserTarget::Arc.linux_config_root_dir(home), None);

        let mac_home = Path::new("/Users/tester");
        assert_eq!(
            BrowserTarget::Chrome.macos_config_root_dir(mac_home),
            PathBuf::from("/Users/tester/Library/Application Support/Google/Chrome")
        );
        assert_eq!(
            BrowserTarget::ChromeCanary.macos_config_root_dir(mac_home),
            PathBuf::from("/Users/tester/Library/Application Support/Google/Chrome Canary")
        );
        assert_eq!(
            BrowserTarget::Helium.macos_config_root_dir(mac_home),
            PathBuf::from("/Users/tester/Library/Application Support/net.imput.helium")
        );
        assert_eq!(
            BrowserTarget::Arc.macos_config_root_dir(mac_home),
            PathBuf::from("/Users/tester/Library/Application Support/Arc/User Data")
        );

        assert_eq!(
            BrowserTarget::Chrome.windows_registry_subkey(),
            r"Software\Google\Chrome\NativeMessagingHosts\com.cdpbridge.host"
        );
        assert_eq!(
            BrowserTarget::Edge.windows_registry_subkey(),
            r"Software\Microsoft\Edge\NativeMessagingHosts\com.cdpbridge.host"
        );
        assert_eq!(
            BrowserTarget::Brave.windows_registry_subkey(),
            r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.cdpbridge.host"
        );
        assert_eq!(
            BrowserTarget::Helium.windows_registry_subkey(),
            r"Software\net.imput.helium\NativeMessagingHosts\com.cdpbridge.host"
        );
        assert_eq!(
            BrowserTarget::ChromeCanary.windows_registry_subkey(),
            r"Software\Google\Chrome SxS\NativeMessagingHosts\com.cdpbridge.host"
        );
        let lad = Path::new(r"C:\Users\tester\AppData\Local");
        let rad = Path::new(r"C:\Users\tester\AppData\Roaming");
        assert_eq!(
            BrowserTarget::Chrome.windows_user_data_dir(lad, rad),
            lad.join(r"Google\Chrome\User Data")
        );
        assert_eq!(
            BrowserTarget::Opera.windows_user_data_dir(lad, rad),
            rad.join(r"Opera Software\Opera Stable")
        );
    }

    #[test]
    fn run_install_relative_bin_dir_and_self_copy_skill_and_uninstall() {
        let base =
            std::env::temp_dir().join(format!("cdpbridge-e2e-inst-{}", uuid::Uuid::new_v4()));
        let home = base.join("home");
        let work = base.join("work");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&work).unwrap();

        #[cfg(windows)]
        let test_reg_prefix = format!(
            r"Software\CdpBridgeUnitTest\{}",
            uuid::Uuid::new_v4().simple()
        );

        let src_skill = base.join("SKILL.md");
        std::fs::write(&src_skill, "# CdpBridge Chrome Skill\n").unwrap();
        let custom_mcp = base.join("custom-mcp.json");

        let install_args = vec![
            "--bin-dir".to_string(),
            "./rel-bin".to_string(),
            "--mcp".to_string(),
            "--mcp-config".to_string(),
            custom_mcp.to_string_lossy().to_string(),
            "--skill".to_string(),
            src_skill.to_string_lossy().to_string(),
        ];
        run_install_with_env(
            &install_args,
            &home,
            &work,
            #[cfg(windows)]
            Some(&test_reg_prefix),
        )
        .unwrap();

        let expected_bin = std::fs::canonicalize(work.join("rel-bin"))
            .unwrap()
            .join(BINARY_NAME);
        assert!(is_executable_file(&expected_bin));

        let custom_parsed: Value =
            serde_json::from_str(&std::fs::read_to_string(&custom_mcp).unwrap()).unwrap();
        assert_eq!(
            custom_parsed["mcpServers"]["cdpbridge"]["command"],
            host_path_string(&expected_bin)
        );

        #[cfg(unix)]
        let manifest_path = BrowserTarget::Chrome
            .native_hosts_dir(&home)
            .unwrap()
            .join(format!("{NATIVE_HOST_NAME}.json"));
        #[cfg(windows)]
        let manifest_path = windows_manifest_path(&home);

        let manifest: Value =
            serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
        let recorded_path = PathBuf::from(manifest["path"].as_str().unwrap());
        assert!(
            recorded_path.is_absolute(),
            "manifest path must be absolute: {recorded_path:?}"
        );
        assert_eq!(
            host_path_string(&recorded_path),
            host_path_string(&expected_bin)
        );

        let installed_skill = home.join(".gemini/config/skills/cdpbridge/SKILL.md");
        assert_eq!(
            std::fs::read_to_string(&installed_skill).unwrap(),
            "# CdpBridge Chrome Skill\n"
        );

        // Self-copying --skill pointing at the installed SKILL.md must NOT truncate it to 0 bytes.
        let self_skill_args = vec![
            "--bin-dir".to_string(),
            "./rel-bin".to_string(),
            "--skill".to_string(),
            installed_skill.to_string_lossy().to_string(),
        ];
        run_install_with_env(
            &self_skill_args,
            &home,
            &work,
            #[cfg(windows)]
            Some(&test_reg_prefix),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&installed_skill).unwrap(),
            "# CdpBridge Chrome Skill\n"
        );

        let mcp_path = home.join(".gemini/config/mcp_config.json");
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&mcp_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let mut mcp_val: Value =
            serde_json::from_str(&std::fs::read_to_string(&mcp_path).unwrap()).unwrap();
        mcp_val["mcpServers"]["keep-other"] = json!({ "command": "echo", "args": [] });
        atomic_write(
            &mcp_path,
            (serde_json::to_string_pretty(&mcp_val).unwrap() + "\n").as_bytes(),
            Some(0o600),
        )
        .unwrap();

        run_uninstall_with_home(
            &[],
            &home,
            #[cfg(windows)]
            Some(&test_reg_prefix),
        )
        .unwrap();
        assert!(!manifest_path.exists());
        assert!(!installed_skill.exists());
        let after_mcp: Value =
            serde_json::from_str(&std::fs::read_to_string(&mcp_path).unwrap()).unwrap();
        assert!(after_mcp["mcpServers"].get("cdpbridge").is_none());
        assert_eq!(after_mcp["mcpServers"]["keep-other"]["command"], "echo");
        #[cfg(unix)]
        assert_eq!(
            std::fs::metadata(&mcp_path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        std::fs::write(&mcp_path, "{corrupt json").unwrap();
        assert!(
            run_uninstall_with_home(
                &[],
                &home,
                #[cfg(windows)]
                Some(&test_reg_prefix),
            )
            .is_err()
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn run_status_accepts_flags_and_rejects_unknown_flags() {
        let base =
            std::env::temp_dir().join(format!("cdpbridge-status-test-{}", uuid::Uuid::new_v4()));
        let home = base.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let target = DiscoveryTarget::SingleSocket(base.join("missing.sock"));

        #[cfg(windows)]
        let test_reg_prefix = format!(
            r"Software\CdpBridgeUnitTest\{}",
            uuid::Uuid::new_v4().simple()
        );

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            assert!(
                run_status_with_env(
                    &["--bogus".to_string()],
                    &home,
                    &base,
                    &target,
                    #[cfg(windows)]
                    Some(&test_reg_prefix),
                )
                .await
                .is_err()
            );
            run_status_with_env(
                &[
                    "--extension-id".to_string(),
                    DEFAULT_EXTENSION_ID.to_string(),
                    "--bin-dir".to_string(),
                    base.to_string_lossy().to_string(),
                ],
                &home,
                &base,
                &target,
                #[cfg(windows)]
                Some(&test_reg_prefix),
            )
            .await
            .unwrap();
        });

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn browser_auto_detection_and_comma_list_work() {
        let base =
            std::env::temp_dir().join(format!("cdpbridge-auto-test-{}", uuid::Uuid::new_v4()));
        let home = base.join("home");
        #[cfg(target_os = "macos")]
        {
            std::fs::create_dir_all(BrowserTarget::Chrome.macos_config_root_dir(&home)).unwrap();
            std::fs::create_dir_all(BrowserTarget::Helium.macos_config_root_dir(&home)).unwrap();
            std::fs::create_dir_all(BrowserTarget::Brave.macos_config_root_dir(&home)).unwrap();
            std::fs::create_dir_all(BrowserTarget::Vivaldi.macos_config_root_dir(&home)).unwrap();
        }
        #[cfg(target_os = "linux")]
        {
            std::fs::create_dir_all(BrowserTarget::Chrome.linux_config_root_dir(&home).unwrap())
                .unwrap();
            std::fs::create_dir_all(BrowserTarget::Helium.linux_config_root_dir(&home).unwrap())
                .unwrap();
            std::fs::create_dir_all(BrowserTarget::Brave.linux_config_root_dir(&home).unwrap())
                .unwrap();
            std::fs::create_dir_all(BrowserTarget::Vivaldi.linux_config_root_dir(&home).unwrap())
                .unwrap();
        }
        #[cfg(windows)]
        {
            let lad = home.join("AppData/Local");
            let rad = home.join("AppData/Roaming");
            std::fs::create_dir_all(BrowserTarget::Chrome.windows_user_data_dir(&lad, &rad))
                .unwrap();
            std::fs::create_dir_all(BrowserTarget::Helium.windows_user_data_dir(&lad, &rad))
                .unwrap();
            std::fs::create_dir_all(BrowserTarget::Brave.windows_user_data_dir(&lad, &rad))
                .unwrap();
            std::fs::create_dir_all(BrowserTarget::Vivaldi.windows_user_data_dir(&lad, &rad))
                .unwrap();
        }

        let detected = BrowserTarget::parse_install_arg("auto", &home).unwrap();
        assert_eq!(
            detected,
            vec![
                BrowserTarget::Chrome,
                BrowserTarget::Helium,
                BrowserTarget::Brave,
                BrowserTarget::Vivaldi
            ]
        );

        let comma = BrowserTarget::parse_install_arg(
            "edge, brave, edge, helium, chrome-beta, chrome-dev, google-chrome-for-testing",
            &home,
        )
        .unwrap();
        assert_eq!(
            comma,
            vec![
                BrowserTarget::Edge,
                BrowserTarget::Brave,
                BrowserTarget::Helium,
                BrowserTarget::ChromeBeta,
                BrowserTarget::ChromeUnstable,
                BrowserTarget::ChromeTesting,
            ]
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn partial_browser_uninstall_preserves_shared_mcp_and_skill_until_last_manifest() {
        let base =
            std::env::temp_dir().join(format!("cdpbridge-uninst-part-{}", uuid::Uuid::new_v4()));
        let home = base.join("home");

        #[cfg(windows)]
        let test_reg_prefix = format!(
            r"Software\CdpBridgeUnitTest\{}",
            uuid::Uuid::new_v4().simple()
        );

        #[cfg(unix)]
        let (chrome_manifest, brave_manifest) = {
            let cm = BrowserTarget::Chrome
                .native_hosts_dir(&home)
                .unwrap()
                .join(format!("{NATIVE_HOST_NAME}.json"));
            let bm = BrowserTarget::Brave
                .native_hosts_dir(&home)
                .unwrap()
                .join(format!("{NATIVE_HOST_NAME}.json"));
            std::fs::create_dir_all(cm.parent().unwrap()).unwrap();
            std::fs::create_dir_all(bm.parent().unwrap()).unwrap();
            std::fs::write(&cm, "{}").unwrap();
            std::fs::write(&bm, "{}").unwrap();
            (cm, bm)
        };

        #[cfg(windows)]
        {
            let mp = windows_manifest_path(&home);
            std::fs::create_dir_all(mp.parent().unwrap()).unwrap();
            std::fs::write(&mp, "{}").unwrap();
            let mp_str = host_path_string(&mp);
            win_reg::set_default_sz(
                &win_reg::prefixed_subkey(
                    Some(&test_reg_prefix),
                    &BrowserTarget::Chrome.windows_registry_subkey(),
                ),
                &mp_str,
            )
            .unwrap();
            win_reg::set_default_sz(
                &win_reg::prefixed_subkey(
                    Some(&test_reg_prefix),
                    &BrowserTarget::Brave.windows_registry_subkey(),
                ),
                &mp_str,
            )
            .unwrap();
        }

        let mcp_path = home.join(".gemini/config/mcp_config.json");
        std::fs::create_dir_all(mcp_path.parent().unwrap()).unwrap();
        std::fs::write(
            &mcp_path,
            r#"{"mcpServers":{"cdpbridge":{"command":"x"},"other":{"command":"y"}}}"#,
        )
        .unwrap();
        let skill_dir = home.join(".gemini/config/skills/cdpbridge");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "skill").unwrap();

        run_uninstall_with_home(
            &["--browser".to_string(), "brave".to_string()],
            &home,
            #[cfg(windows)]
            Some(&test_reg_prefix),
        )
        .unwrap();
        #[cfg(unix)]
        {
            assert!(!brave_manifest.exists());
            assert!(chrome_manifest.exists());
        }
        assert!(skill_dir.exists());
        let mid_mcp: Value =
            serde_json::from_str(&std::fs::read_to_string(&mcp_path).unwrap()).unwrap();
        assert!(mid_mcp["mcpServers"].get("cdpbridge").is_some());

        run_uninstall_with_home(
            &["--browser".to_string(), "chrome".to_string()],
            &home,
            #[cfg(windows)]
            Some(&test_reg_prefix),
        )
        .unwrap();
        #[cfg(unix)]
        assert!(!chrome_manifest.exists());
        assert!(!skill_dir.exists());
        let end_mcp: Value =
            serde_json::from_str(&std::fs::read_to_string(&mcp_path).unwrap()).unwrap();
        assert!(end_mcp["mcpServers"].get("cdpbridge").is_none());
        assert!(end_mcp["mcpServers"].get("other").is_some());

        let _ = std::fs::remove_dir_all(&base);
    }
}
