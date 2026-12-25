mod install;
mod ipc;
mod mcp_server;
mod native_host;
mod protocol;
mod registry;
mod tools;

use std::future::Future;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let first = args.get(1).map(String::as_str);
    let invoked_by_browser = args[1..]
        .iter()
        .any(|arg| arg.starts_with("chrome-extension://") || arg.starts_with("--parent-window="));

    let res = if invoked_by_browser {
        // Chromium invokes native messaging hosts with `chrome-extension://<id>/` (and on Windows
        // also `--parent-window=<hwnd>`).
        run_async(async { native_host::run().await.map_err(|e| e.to_string()) })
    } else {
        match first {
            None | Some("native-host") => {
                run_async(async { native_host::run().await.map_err(|e| e.to_string()) })
            }
            Some("mcp") => run_async(async { mcp_server::run().await.map_err(|e| e.to_string()) }),
            Some("install") => install::run_install(&args[2..]),
            Some("uninstall") => install::run_uninstall(&args[2..]),
            Some("status" | "doctor") => run_async(install::run_status(&args[2..])),
            Some("--version" | "-V") => {
                println!("cdpbridge {}", env!("CARGO_PKG_VERSION"));
                Ok(())
            }
            Some("--help" | "-h" | "help") => {
                print_help();
                Ok(())
            }
            Some(other) => Err(format!("Unknown subcommand or argument: {other}")),
        }
    };

    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

fn run_async<F>(fut: F) -> Result<(), String>
where
    F: Future<Output = Result<(), String>>,
{
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("Failed creating Tokio runtime: {e}"))?;
    let out = rt.block_on(fut);
    rt.shutdown_timeout(std::time::Duration::from_millis(250));
    out
}

fn print_help() {
    let default_bin = if cfg!(windows) {
        "%LOCALAPPDATA%\\CdpBridge\\bin"
    } else {
        "~/.local/bin"
    };
    println!(
        "cdpbridge {}\n\
         Usage:\n\
         \tcdpbridge [native-host]          Run Chromium Native Messaging host + local IPC multiplexer\n\
         \tcdpbridge mcp                    Run MCP JSON-RPC 2.0 stdio server\n\
         \tcdpbridge install [OPTIONS]      Install binary, NativeMessagingHost, MCP config, Skill\n\
         \t  --extension-id <id>                    Extension ID (default: {})\n\
         \t  --browser <auto|all|list>              auto (installed browsers), all, or comma-separated\n\
         \t                                         (chrome,chrome-beta,chrome-unstable,chrome-canary,chrome-testing,chromium,helium,brave,edge,vivaldi,opera,arc)\n\
         \t  --bin-dir <dir>                        Target directory for binary (default: {default_bin})\n\
         \t  --mcp                                  Merge cdpbridge into ~/.gemini/config/mcp_config.json\n\
         \t  --mcp-config <path>                    Merge cdpbridge into a custom MCP JSON config file\n\
         \t  --skill <path/to/SKILL.md>             Install skill to ~/.gemini/config/skills/cdpbridge/\n\
         \tcdpbridge status|doctor [OPTIONS] Inspect installation and all connected browser bridges\n\
         \t  --extension-id <id>                    Expected extension ID\n\
         \t  --bin-dir <dir>                        Binary directory to inspect\n\
         \tcdpbridge uninstall [--browser <all|list>]\n\
         \t                                         Remove NativeMessagingHost, MCP entry, and Skill",
        env!("CARGO_PKG_VERSION"),
        protocol::DEFAULT_EXTENSION_ID
    );
}
