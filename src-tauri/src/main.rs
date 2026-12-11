// No console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Started by a coding agent's plugin: the MCP server on stdin/stdout, no window.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        return inkledger_lib::run_mcp();
    }
    inkledger_lib::run()
}
