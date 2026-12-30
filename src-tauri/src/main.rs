// No console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Started by a coding agent's plugin: the MCP server on stdin/stdout, no window.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        return inkledger_lib::run_mcp();
    }
    // A script or hook saving issue work (`inkledger work save-plan|import …`): one answer, an exit code.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if std::env::args().nth(1).as_deref() == Some("work") {
        std::process::exit(inkledger_lib::run_work(std::env::args().skip(2).collect()));
    }
    // A Claude Code hook asking which issue timers a session left (`inkledger timer status|activity-dir`).
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if std::env::args().nth(1).as_deref() == Some("timer") {
        std::process::exit(inkledger_lib::run_timer(std::env::args().skip(2).collect()));
    }
    // Any other word is a command this version doesn't have; the app's own arguments start with a dash.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if let Some(word) = std::env::args().nth(1).filter(|a| !a.is_empty() && !a.starts_with('-')) {
        std::process::exit(inkledger_lib::run_unknown(&word));
    }
    inkledger_lib::run()
}
