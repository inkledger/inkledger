//! Signed updates of the desktop app (tauri-plugin-updater). The app follows the server it shows:
//! it reads that server's version itself (GET /api/version on the page's own origin, never a
//! version the page hands over), and installs only the GitHub Release of exactly that version,
//! newer than its own, signed with the key in tauri.conf.json (plugins.updater.pubkey, with
//! requireSignedVersion: the signature carries the version it was made for).

use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State, Url, Webview};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::ai_local::AiLocalState;
use crate::i18n::{fault, tr};
use crate::lan::LanState;

/// The public repository whose releases carry the app (contracts/version.ts RELEASE_REPO).
const RELEASE_REPO: &str = "inkledger/inkledger";

/// The update update_check found, kept for update_install (never one the page describes).
#[derive(Default)]
pub struct UpdateState(Mutex<Option<Update>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current_version: String,
    notes: Option<String>,
}

/// What `update-progress` carries while the update downloads.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

/// The part of /api/version the app reads.
#[derive(Deserialize)]
struct ServerVersion {
    version: String,
    released: bool,
}

/// A plain "x.y.z" as numbers; nothing else (a pre-release, "../..", junk).
pub(crate) fn strict_version(raw: &str) -> Option<(u64, u64, u64)> {
    let mut parts = raw.split('.');
    let mut next = || {
        parts.next().filter(|p| !p.is_empty() && p.len() <= 9 && p.bytes().all(|b| b.is_ascii_digit())).and_then(|p| p.parse::<u64>().ok())
    };
    let v = (next()?, next()?, next()?);
    if raw.split('.').count() != 3 {
        return None;
    }
    Some(v)
}

/// Where the files of the release of `version` are downloaded from (a checked version only):
/// the GitHub Release, or `simulator` (a local release simulator's base URL).
fn release_base_from(simulator: Option<&str>, version: &str) -> String {
    match simulator {
        Some(base) => format!("{}/v{version}/", base.trim_end_matches('/')),
        None => format!("https://github.com/{RELEASE_REPO}/releases/download/v{version}/"),
    }
}

/// release_base_from with the simulator a debug build may be pointed at (INKLEDGER_UPDATER_BASE,
/// docs/native.md "Testing the updater"); a release build always uses GitHub.
fn release_base(version: &str) -> String {
    #[cfg(debug_assertions)]
    let simulator = std::env::var("INKLEDGER_UPDATER_BASE").ok();
    #[cfg(not(debug_assertions))]
    let simulator: Option<String> = None;
    release_base_from(simulator.as_deref(), version)
}

/// Whether an update announced by the release's latest.json may be installed: exactly the
/// server's version, newer than this app, downloaded from that release's own files. The
/// manifest itself isn't signed: these hold even when it lies.
pub(crate) fn acceptable(current: &str, server: &str, announced: &str, url: &str, base: &str) -> Result<(), String> {
    let server = strict_version(server).ok_or_else(|| tr("update.bad_version").to_string())?;
    let announced_v = strict_version(announced).ok_or_else(|| tr("update.mismatch").to_string())?;
    if announced_v != server {
        return Err(tr("update.mismatch").into());
    }
    // An app whose own version can't be read is not updated by guess.
    let current = strict_version(current).ok_or_else(|| tr("update.bad_version").to_string())?;
    if announced_v <= current {
        return Err(tr("update.not_newer").into());
    }
    let file = url.strip_prefix(base).ok_or_else(|| tr("update.mismatch").to_string())?;
    let plain = !file.is_empty() && !file.contains(['/', '\\', '?', '#', '%']) && file != "." && file != "..";
    if plain {
        Ok(())
    } else {
        Err(tr("update.mismatch").into())
    }
}

/// What update_check keeps of what the plugin found: only an update whose own version and URL
/// pass acceptable() (`version_url` reads them).
fn vetted<U>(
    found: Option<U>,
    version_url: impl Fn(&U) -> (String, String),
    current: &str,
    server: &str,
    base: &str,
) -> Result<Option<U>, String> {
    let Some(update) = found else { return Ok(None) };
    let (version, url) = version_url(&update);
    acceptable(current, server, &version, &url, base)?;
    Ok(Some(update))
}

/// The update a check kept, for update_install; none when the last check found none (or failed).
fn kept<U: Clone>(slot: &Mutex<Option<U>>) -> Result<U, String> {
    slot.lock().map_err(fault)?.clone().ok_or_else(|| tr("update.none").to_string())
}

/// The server's version, read from the page's own origin by the app.
async fn server_version(page: &Url) -> Result<String, String> {
    if !matches!(page.scheme(), "http" | "https") {
        return Err(tr("update.bad_version").into());
    }
    let origin = Url::parse(&page.origin().ascii_serialization()).map_err(fault)?;
    let url = origin.join("api/version").map_err(fault)?;
    // A LAN server's certificate is the local CA's, which only the webview was told to trust
    // (as in reachable): the version alone can't install anything the checks below refuse.
    let lan = crate::on_lan(origin.host_str().unwrap_or_default());
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .tls_danger_accept_invalid_certs(lan)
        .build()
        .map_err(fault)?;
    let res = client.get(url).send().await.map_err(|_| tr("update.unreachable").to_string())?;
    if !res.status().is_success() {
        return Err(tr("update.unreachable").into());
    }
    let info: ServerVersion = res.json().await.map_err(|_| tr("update.bad_version").to_string())?;
    if !info.released {
        return Err(tr("update.no_release").into());
    }
    strict_version(&info.version).ok_or_else(|| tr("update.bad_version").to_string())?;
    Ok(info.version)
}

/// Looks for the release of the server's version: None when this app is already there (or ahead).
#[tauri::command]
pub async fn update_check(app: AppHandle, webview: Webview, state: State<'_, UpdateState>) -> Result<Option<UpdateInfo>, String> {
    crate::ensure_trusted(&app, &webview)?;
    // A new check forgets the last one's update, whatever it finds (or fails on).
    *state.0.lock().map_err(fault)? = None;
    let page = webview.url().map_err(fault)?;
    let version = server_version(&page).await?;
    let current = app.package_info().version.to_string();
    if strict_version(&version) <= strict_version(&current) {
        return Ok(None);
    }
    let base = release_base(&version);
    let endpoint = Url::parse(&format!("{base}latest.json")).map_err(fault)?;
    let wanted = version.clone();
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(fault)?
        .timeout(Duration::from_secs(60))
        // Newer only, and only the server's own version (never a downgrade, never a skip ahead).
        .version_comparator(move |current, release| release.version > current && release.version.to_string() == wanted)
        .build()
        .map_err(fault)?;
    let found = updater.check().await.map_err(fault)?;
    let Some(update) = vetted(found, |u| (u.version.clone(), u.download_url.to_string()), &current, &version, &base)? else {
        return Ok(None);
    };
    let info = UpdateInfo { version: update.version.clone(), current_version: current, notes: update.body.clone() };
    *state.0.lock().map_err(fault)? = Some(update);
    Ok(Some(info))
}

/// Downloads, checks and installs the update update_check found, then restarts the app. When a
/// local AI run or the Wi-Fi sharing would be cut, it answers what (`"ai-local"`, `"lan"`)
/// and installs nothing until called again with `confirmed`.
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    webview: Webview,
    state: State<'_, UpdateState>,
    ai: State<'_, AiLocalState>,
    lan: State<'_, LanState>,
    confirmed: bool,
) -> Result<Vec<String>, String> {
    crate::ensure_trusted(&app, &webview)?;
    let update = kept(&state.0)?;
    // Still the version of the server this page shows (another profile may have opened since the check).
    let server = server_version(&webview.url().map_err(fault)?).await?;
    if update.version != server {
        return Err(tr("update.mismatch").into());
    }
    if !confirmed {
        let mut busy = vec![];
        if ai.is_running() {
            busy.push("ai-local".to_string());
        }
        if crate::lan::status(&lan).running {
            busy.push("lan".to_string());
        }
        if !busy.is_empty() {
            return Ok(busy);
        }
    }
    let mut downloaded = 0u64;
    let progress = app.clone();
    // Downloaded and its signature checked first: nothing is stopped for an update that fails there.
    let bytes = update
        .download(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = progress.emit("update-progress", Progress { downloaded, total });
            },
            || {},
        )
        .await
        .map_err(fault)?;
    // Before installing: on Windows install() starts the installer and exits this process at once, so
    // the local run's child is stopped now (as when the app quits). The Wi-Fi sharing starts again with the app.
    ai.stop_all();
    update.install(bytes).map_err(fault)?;
    // macOS: the new bundle is in place.
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::{acceptable, kept, release_base_from, strict_version, vetted};
    use std::sync::Mutex;

    const BASE: &str = "https://github.com/inkledger/inkledger/releases/download/v0.3.2/";
    const MAC: &str = "https://github.com/inkledger/inkledger/releases/download/v0.3.2/inkledger_0.3.2_apple-silicon.app.tar.gz";

    #[test]
    fn only_plain_versions_are_read() {
        assert_eq!(strict_version("0.3.2"), Some((0, 3, 2)));
        for hostile in
            ["", "0.3", "0.3.2.1", "0.3.2-rc.1", "v0.3.2", "../0.3.2", "0.3.2/../../x", "0..3", " 0.3.2", "1234567890.0.0", "0.3.2%2F"]
        {
            assert_eq!(strict_version(hostile), None, "{hostile}");
        }
    }

    #[test]
    fn the_release_base_is_the_versions_own() {
        assert_eq!(release_base_from(None, "0.3.2"), BASE);
        assert_eq!(release_base_from(Some("http://127.0.0.1:8765/"), "0.3.2"), "http://127.0.0.1:8765/v0.3.2/");
    }

    /// What the plugin returns goes through acceptable(): its version and URL, not the endpoint's word.
    #[test]
    fn what_the_plugin_found_is_vetted() {
        let read = |u: &(String, String)| u.clone();
        let found = |v: &str, url: &str| Some((v.to_string(), url.to_string()));
        assert_eq!(vetted(found("0.3.2", MAC), read, "0.3.1", "0.3.2", BASE), Ok(found("0.3.2", MAC)));
        assert_eq!(vetted(None::<(String, String)>, read, "0.3.1", "0.3.2", BASE), Ok(None));
        let elsewhere = "https://github.com/inkledger/inkledger/releases/download/v0.3.2/../v0.3.0/x.tar.gz";
        assert!(vetted(found("0.3.2", elsewhere), read, "0.3.1", "0.3.2", BASE).is_err());
        assert!(vetted(found("0.3.0", MAC), read, "0.3.1", "0.3.2", BASE).is_err());
    }

    /// A check that found nothing leaves nothing to install.
    #[test]
    fn after_a_check_that_found_nothing_install_has_nothing() {
        let slot: Mutex<Option<String>> = Mutex::new(Some("0.3.2".into()));
        // update_check forgets the last update first, then keeps only what it vetted.
        *slot.lock().unwrap() = None;
        *slot.lock().unwrap() = vetted(None::<String>, |v| (v.clone(), String::new()), "0.3.1", "0.3.2", BASE).unwrap();
        assert_eq!(kept(&slot), Err(crate::i18n::tr("update.none").to_string()));
    }

    #[test]
    fn a_newer_release_of_the_servers_version_is_accepted() {
        assert_eq!(acceptable("0.3.1", "0.3.2", "0.3.2", MAC, BASE), Ok(()));
    }

    #[test]
    fn a_downgrade_or_the_same_version_is_refused() {
        assert!(acceptable("0.3.2", "0.3.2", "0.3.2", MAC, BASE).is_err());
        assert!(acceptable("0.4.0", "0.3.2", "0.3.2", MAC, BASE).is_err());
    }

    #[test]
    fn a_version_other_than_the_servers_is_refused() {
        // The manifest isn't signed: it may announce a version the server doesn't run.
        assert!(acceptable("0.3.1", "0.3.2", "0.3.3", MAC, BASE).is_err());
        assert!(acceptable("0.3.1", "0.3.2", "0.3.2-rc.1", MAC, BASE).is_err());
        assert!(acceptable("0.3.1", "junk", "0.3.2", MAC, BASE).is_err());
    }

    #[test]
    fn files_outside_the_release_are_refused() {
        for url in [
            "https://github.com/inkledger/inkledger/releases/download/v0.3.0/inkledger_0.3.0_apple-silicon.app.tar.gz",
            "https://github.com/inkledger/inkledger/releases/download/v0.3.2/../v0.3.0/x.tar.gz",
            "https://github.com/inkledger/inkledger/releases/download/v0.3.2/%2E%2E/v0.3.0/x.tar.gz",
            "https://github.com/inkledger/inkledger/releases/download/v0.3.2/sub/x.tar.gz",
            "https://github.com/inkledger/inkledger/releases/download/v0.3.2/",
            "https://github.com/someone/else/releases/download/v0.3.2/inkledger_0.3.2_apple-silicon.app.tar.gz",
            "https://evil.example/inkledger/inkledger/releases/download/v0.3.2/x.tar.gz",
            "http://github.com/inkledger/inkledger/releases/download/v0.3.2/x.tar.gz",
        ] {
            assert!(acceptable("0.3.1", "0.3.2", "0.3.2", url, BASE).is_err(), "{url}");
        }
    }
}
