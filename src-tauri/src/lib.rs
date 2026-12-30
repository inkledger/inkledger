//! Native shell of inkledger: the window shows the user's server (the same web
//! app as in the browser). The local page (ui/index.html) asks for its
//! address on first run, and whenever the server can't be reached.

// The MCP server's tool list (agent.rs tools()) is one json! literal, deeper than the default 128.
#![recursion_limit = "256"]

use std::time::Duration;

#[cfg(desktop)]
mod agent;
#[cfg(desktop)]
mod agent_cli;
#[cfg(desktop)]
mod ai_local;
#[cfg(desktop)]
mod clones;
#[cfg(desktop)]
mod code;
#[cfg(desktop)]
mod code_reading;
#[cfg(desktop)]
mod code_tools;
mod i18n;
#[cfg(desktop)]
mod idle;
#[cfg(desktop)]
mod lan;
#[cfg(desktop)]
mod mcp;
#[cfg(desktop)]
mod presence;
mod profiles;
#[cfg(desktop)]
mod shortcuts;
#[cfg(desktop)]
mod skills;
#[cfg(desktop)]
mod tailscale;
#[cfg(desktop)]
mod tray;
#[cfg(desktop)]
mod update;
#[cfg(desktop)]
mod widget;

use i18n::{fault, tr, trf};
use tauri::{AppHandle, Manager, Url};

/// Launched at login (autostart): start hidden in the menu bar.
#[cfg(desktop)]
const HIDDEN_ARG: &str = "--hidden";

/// Where the bundled pages are served: the CLI's dev server in `tauri dev`
/// (nothing is embedded then), else the app's own origin.
fn local_origin(dev_url: Option<&Url>) -> Url {
    if let Some(dev) = dev_url {
        return dev.clone();
    }
    #[cfg(any(windows, target_os = "android"))]
    let origin = "http://tauri.localhost/";
    #[cfg(not(any(windows, target_os = "android")))]
    let origin = "tauri://localhost/";
    Url::parse(origin).expect("valid local origin")
}

/// The profiles page (ui/index.html), as the main window navigates back to it.
fn local_page(app: &AppHandle, query: &str) -> Url {
    let dev = if tauri::is_dev() { app.config().build.dev_url.as_ref() } else { None };
    let mut url = local_origin(dev).join("index.html").expect("valid local page");
    url.set_query(query.strip_prefix('?').filter(|q| !q.is_empty()));
    url
}

/// This machine or a bare IP: served over plain http (no certificate).
fn is_local_host(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    host == "localhost" || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// A Mac on the same Wi-Fi (private address or Bonjour name): its HTTPS uses
/// the local CA (lan.rs), which only the webview is asked to trust.
pub(crate) fn on_lan(host: &str) -> bool {
    host.ends_with(".local") || host.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| ip.is_private())
}

/// Normalized server origin: http(s) only, no path, no credentials. Without a
/// scheme: http for localhost and IPs, https otherwise (Tailscale names).
fn parse_server(raw: &str) -> Result<Url, String> {
    let raw = raw.trim();
    let with_scheme = if raw.contains("://") {
        raw.to_string()
    } else {
        let host = raw.split(['/', ':']).next().unwrap_or_default();
        let scheme = if is_local_host(host) || raw.starts_with('[') { "http" } else { "https" };
        format!("{scheme}://{raw}")
    };
    let url = Url::parse(&with_scheme).map_err(|_| tr("err.invalid_address").to_string())?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return Err(tr("err.use_http").into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(tr("err.no_credentials").into());
    }
    let host = url.host_str().ok_or_else(|| tr("err.no_host").to_string())?;
    let origin = match url.port() {
        Some(p) => format!("{}://{}:{}/", url.scheme(), host, p),
        None => format!("{}://{}/", url.scheme(), host),
    };
    Url::parse(&origin).map_err(|_| tr("err.invalid_address").to_string())
}

/// The server is inkledger and answers over its scheme (TLS included):
/// `GET /api/health` → `{"status":"ok"}`. Done here, not in the page, so the
/// webview's network rules don't get in the way.
pub(crate) async fn reachable(server: &Url) -> Result<(), String> {
    let unreachable = |why: &str| unreachable_message(server, why);
    // The probe only reads /api/health; on the LAN the certificate is the
    // local CA's, which the webview (not this client) has been told to trust.
    let lan = on_lan(server.host_str().unwrap_or_default());
    let builder = reqwest::Client::builder().timeout(Duration::from_secs(6)).tls_danger_accept_invalid_certs(lan);
    // The system's own check needs a JVM set up for it on Android: Mozilla's roots instead.
    #[cfg(mobile)]
    let builder =
        builder.tls_certs_only(webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().filter_map(|c| reqwest::Certificate::from_der(c).ok()));
    let client = builder.build().map_err(fault)?;
    let health = server.join("api/health").map_err(fault)?;
    let res = client.get(health).send().await.map_err(|e| {
        if e.is_timeout() {
            unreachable(tr("err.no_response"))
        } else if e.is_connect() {
            unreachable(tr("err.refused"))
        } else {
            unreachable(tr("err.network"))
        }
    })?;
    if !res.status().is_success() {
        return Err(unreachable(&format!("HTTP {}", res.status().as_u16())));
    }
    let body: serde_json::Value = res.json().await.map_err(|_| tr("err.not_inkledger").to_string())?;
    if body.get("status").and_then(|s| s.as_str()) == Some("ok") {
        Ok(())
    } else {
        Err(tr("err.not_inkledger").into())
    }
}

/// Why a server can't be reached, with the hint that fits it: Tailscale only
/// for Tailscale names; a server on this machine just has to be running.
pub(crate) fn unreachable_message(server: &Url, why: &str) -> String {
    let host = server.host_str().unwrap_or_default();
    let place = match server.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_string(),
    };
    let key = if host.ends_with(".ts.net") {
        "err.unreachable_ts"
    } else if is_local_host(host) {
        "err.unreachable_local"
    } else {
        "err.unreachable_other"
    };
    trf(key, &[("place", &place), ("why", why)])
}

const LAN_KEY: &str = "lan";

/// Remembers the server shared on the Wi-Fi and its extra names (None: not shared).
#[cfg(desktop)]
pub(crate) fn remember_lan(app: &AppHandle, shared: Option<(&str, &[String])>) {
    use tauri_plugin_store::StoreExt;
    if let Ok(store) = app.store("settings.json") {
        match shared {
            Some((t, names)) => store.set(LAN_KEY, serde_json::json!({ "target": t, "names": names })),
            None => {
                store.delete(LAN_KEY);
            }
        }
        let _ = store.save();
    }
}

#[cfg(desktop)]
fn remembered_lan(app: &AppHandle) -> Option<(Url, Vec<String>)> {
    use tauri_plugin_store::StoreExt;
    let v = app.store("settings.json").ok()?.get(LAN_KEY)?;
    // Older versions stored just the URL.
    let target = v["target"].as_str().or(v.as_str())?;
    let names: Vec<String> =
        v["names"].as_array().map(|a| a.iter().filter_map(|n| n.as_str().map(str::to_string)).collect()).unwrap_or_default();
    // A name an older version took that isn't a host name now: left out, the sharing goes on.
    let (names, dropped): (Vec<String>, Vec<String>) = names.into_iter().partition(|n| lan::valid_lan_name(&n.trim().to_lowercase()));
    if !dropped.is_empty() {
        eprintln!("[lan] names left out (not host names): {}", dropped.join(", "));
    }
    Some((Url::parse(target).ok()?, names))
}

/// A page the window may show: the bundled pages, or a saved server (a profile).
/// `profiles` are the saved origins ("http://localhost:3000").
pub(crate) fn trusted_url(url: &Url, profiles: &[String]) -> bool {
    match url.scheme() {
        "tauri" | "asset" => true,
        "about" => url.as_str() == "about:blank",
        // A download made by a page (blob:<its origin>/…) is that page's.
        "http" | "https" | "blob" => {
            // Windows and Android serve the bundled pages from http(s)://tauri.localhost.
            if cfg!(any(windows, target_os = "android"))
                && url.scheme() != "blob"
                && url.host_str() == Some("tauri.localhost")
                && url.port().is_none()
            {
                return true;
            }
            let origin = url.origin().ascii_serialization();
            profiles.iter().any(|p| p == &origin)
        }
        _ => false,
    }
}

/// A page the window may show: the app's own (in `tauri dev` served by the CLI's dev server,
/// e.g. http://127.0.0.1:1430, which is no saved server) or a saved server's.
fn trusted_page(app: &AppHandle, url: &Url) -> bool {
    let dev = if tauri::is_dev() { app.config().build.dev_url.as_ref() } else { None };
    is_dev_page(dev, url) || trusted_url(url, &saved_origins(app))
}

/// The dev server's page (same origin as the dev URL); never in a release build (no dev URL).
fn is_dev_page(dev_url: Option<&Url>, url: &Url) -> bool {
    dev_url.is_some_and(|d| d.origin() == url.origin())
}

/// One of the app's own pages, not a server's.
#[cfg(desktop)]
fn own_page(url: &Url, local: &Url, dev: Option<&Url>) -> bool {
    is_dev_page(dev, url) || url.origin() == local.origin() || matches!(url.scheme(), "tauri" | "asset")
}

/// Where the floating widget belongs, from the main window's page: a saved server's origin,
/// none (the app's own pages), or unchanged (a sign-in page or redirect on the way).
#[cfg(desktop)]
pub(crate) fn widget_target(app: &AppHandle) -> widget::Target {
    let Some(url) = main_window(app).ok().and_then(|w| w.url().ok()) else { return widget::Target::NoServer };
    let dev = if tauri::is_dev() { app.config().build.dev_url.as_ref() } else { None };
    target_of(&url, &saved_origins(app), &local_page(app, ""), dev)
}

#[cfg(desktop)]
fn target_of(url: &Url, saved: &[String], local: &Url, dev: Option<&Url>) -> widget::Target {
    let origin = url.origin().ascii_serialization();
    if own_page(url, local, dev) {
        return widget::Target::NoServer;
    }
    if matches!(url.scheme(), "http" | "https") && saved.iter().any(|s| s == &origin) {
        if let Ok(server) = Url::parse(&origin) {
            return widget::Target::Server(server);
        }
    }
    widget::Target::Passing
}

fn saved_origins(app: &AppHandle) -> Vec<String> {
    profiles::load(app).list.into_iter().map(|p| p.url).collect()
}

/// Native commands answer only a page the window may show: a site that got into the
/// window some other way (a link to another tailnet host, a local port) gets nothing.
pub(crate) fn ensure_trusted(app: &AppHandle, webview: &tauri::Webview) -> Result<(), String> {
    let url = webview.url().map_err(fault)?;
    if trusted_page(app, &url) {
        Ok(())
    } else {
        Err(tr("err.untrusted_page").into())
    }
}

/// Pages the remote capability gives native commands to (capabilities/remote.json):
/// Tailscale names and this machine's ports. Other saved HTTPS servers get the same at
/// runtime (grant_saved), so a page has native commands when either says so (has_native).
pub(crate) fn native_scope(url: &Url) -> bool {
    match url.host_str() {
        Some(h) if url.scheme() == "https" && h.ends_with(".ts.net") => true,
        Some("localhost" | "127.0.0.1") => url.scheme() == "http",
        _ => false,
    }
}

/// A page that would get native commands must be the app's or a saved server's: another
/// tailnet host or local port opens in the browser instead (http, https, mailto). Pages
/// out of that scope get no native command anyway, and stay in the window: the sign-in
/// page of a proxy in front of the server, its http → https or canonical-name redirects.
fn navigation_guard() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|webview, url| {
            if trusted_page(webview.app_handle(), url) {
                return true;
            }
            if matches!(url.scheme(), "http" | "https") && !has_native(url) {
                return true;
            }
            if matches!(url.scheme(), "http" | "https" | "mailto") {
                use tauri_plugin_opener::OpenerExt;
                let _ = webview.app_handle().opener().open_url(url.as_str(), None::<&str>);
            }
            false
        })
        .build()
}

/// The app's config, icons and capabilities (one expansion: it embeds Info.plist on macOS).
fn context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

/// capabilities/remote.json, read again for the servers it can't name.
const REMOTE_CAPABILITY: &str = include_str!("../capabilities/remote.json");
/// capabilities/widget.json (the floating widget's window), the same way.
const WIDGET_CAPABILITY: &str = include_str!("../capabilities/widget.json");

/// Origins given capabilities/remote.json's commands at runtime in this run (none removed:
/// Tauri can't, and a page no longer saved isn't trusted and leaves the window).
static GRANTED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// A saved server remote.json can't name (any HTTPS host but Tailscale's): it needs a
/// runtime grant. Plain http elsewhere than this machine never gets native commands.
fn needs_grant(url: &Url) -> bool {
    url.scheme() == "https" && !native_scope(url)
}

/// Whether a page gets native commands: remote.json's scope or a runtime grant.
fn has_native(url: &Url) -> bool {
    native_scope(url) || GRANTED.lock().is_ok_and(|g| g.contains(&url.origin().ascii_serialization()))
}

/// A capability file (remote.json, widget.json) for one more origin: the same windows and
/// permissions, that origin only.
fn server_capability(json: &str, id: &str, origin: &str) -> tauri::ipc::CapabilityBuilder {
    let remote: serde_json::Value = serde_json::from_str(json).expect("capabilities/*.json");
    let strings = |key: &str| -> Vec<String> {
        remote[key].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect()
    };
    let cap = tauri::ipc::CapabilityBuilder::new(id).remote(origin.to_string()).windows(strings("windows"));
    strings("permissions").into_iter().fold(cap, |cap, p| cap.permission(p))
}

/// Gives every saved HTTPS server outside remote.json's scope (a company name, not *.ts.net)
/// the commands remote.json gives, as it does on Tailscale: at start and when one is added.
fn grant_saved(app: &AppHandle) {
    let Ok(mut granted) = GRANTED.lock() else { return };
    for origin in saved_origins(app) {
        let Ok(url) = Url::parse(&origin) else { continue };
        let origin = url.origin().ascii_serialization();
        if !needs_grant(&url) || granted.contains(&origin) {
            continue;
        }
        let n = granted.len();
        match app.add_capability(server_capability(REMOTE_CAPABILITY, &format!("server-{n}"), &origin)) {
            Ok(()) => granted.push(origin.clone()),
            Err(e) => eprintln!("[acl] {origin}: {e}"),
        }
        // The floating widget's window gets only its own commands there (widget.json).
        if let Err(e) = app.add_capability(server_capability(WIDGET_CAPABILITY, &format!("widget-server-{n}"), &origin)) {
            eprintln!("[acl] widget {origin}: {e}");
        }
    }
}

fn main_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    app.get_webview_window("main").ok_or_else(|| tr("err.no_window").to_string())
}

/// After any change: the menus list the profiles.
fn profiles_changed(app: &AppHandle) {
    #[cfg(desktop)]
    {
        if let Ok(menu) = app_menu(app) {
            let _ = app.set_menu(menu);
        }
        tray::rebuild(app);
    }
    #[cfg(mobile)]
    let _ = app;
}

/// Language of the native side ("en" | "it").
#[tauri::command]
fn get_locale() -> &'static str {
    i18n::current().code()
}

/// The web app's language: validated, kept, and the menus/tray follow it.
#[tauri::command]
fn set_locale(app: AppHandle, locale: String) -> Result<(), String> {
    i18n::set(&app, &locale)?;
    profiles_changed(&app);
    Ok(())
}

/// The profiles and which one is open.
#[tauri::command]
fn list_profiles(app: AppHandle) -> profiles::Profiles {
    profiles::load(&app)
}

/// Check a server, make it the active profile (added if new) and open it.
async fn open_url(app: &AppHandle, raw: &str, name: Option<&str>) -> Result<(), String> {
    let server = parse_server(raw)?;
    reachable(&server).await?;
    let mut p = profiles::load(app);
    p.upsert(&server, name);
    profiles::save(app, &p)?;
    profiles_changed(app);
    grant_saved(app);
    main_window(app)?.navigate(server).map_err(fault)
}

/// Add (or rename) a profile and open it — the connect page.
#[tauri::command]
async fn add_profile(app: AppHandle, webview: tauri::Webview, url: String, name: Option<String>) -> Result<(), String> {
    ensure_trusted(&app, &webview)?;
    open_url(&app, &url, name.as_deref()).await
}

/// Switch to a saved profile.
#[tauri::command]
async fn open_profile(app: AppHandle, webview: tauri::Webview, url: String) -> Result<(), String> {
    ensure_trusted(&app, &webview)?;
    open_url(&app, &url, None).await
}

#[tauri::command]
fn rename_profile(app: AppHandle, url: String, name: String) -> Result<(), String> {
    let mut p = profiles::load(&app);
    if !p.rename(&url, &name) {
        return Err(tr("err.invalid_name").into());
    }
    profiles::save(&app, &p)?;
    profiles_changed(&app);
    Ok(())
}

/// A page may remove this server's profile without a question: the app's own, or that server's.
/// (Elsewhere than macOS and Windows no consent or link can be given, so there is none to lose.)
#[cfg(any(target_os = "macos", windows))]
fn removes_unasked(page: &Url, local: &Url, dev: Option<&Url>, server: &str) -> bool {
    own_page(page, local, dev) || page.origin().ascii_serialization() == server
}

/// Removes a profile. Asked by another server's page, the user confirms it (kept if they don't).
#[tauri::command]
async fn remove_profile(app: AppHandle, webview: tauri::Webview, url: String) -> Result<(), String> {
    ensure_trusted(&app, &webview)?;
    #[cfg(any(target_os = "macos", windows))]
    if let Ok(server) = parse_server(&url) {
        let page = webview.url().map_err(fault)?;
        let dev = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };
        let server = server.origin().ascii_serialization();
        if !removes_unasked(&page, &local_page(&app, ""), dev.as_ref(), &server) {
            let message = trf("profile.remove_body", &[("page", &page.origin().ascii_serialization()), ("server", &server)]);
            if !code::confirm(&app, tr("profile.remove_title").to_string(), message).await? {
                return Ok(());
            }
        }
    }
    let mut p = profiles::load(&app);
    p.remove(&url);
    // Its consent to run Claude Code goes with it, and its agent link (the key revokes itself).
    #[cfg(desktop)]
    if let Ok(server) = parse_server(&url) {
        let origin = server.origin().ascii_serialization();
        ai_local::forget(&app, &origin);
        tauri::async_runtime::spawn(async move { agent::unlink(&origin).await });
    }
    profiles::save(&app, &p)?;
    profiles_changed(&app);
    Ok(())
}

/// The page says who is signed in on its server: shown next to the profile.
#[tauri::command]
fn set_profile_info(app: AppHandle, webview: tauri::Webview, user: String, jira: String) -> Result<(), String> {
    let url = webview.url().map_err(fault)?;
    let mut p = profiles::load(&app);
    let Some(profile) = p.get_mut(&profiles::key(&parse_server(url.as_str())?)) else { return Ok(()) };
    if profile.user.as_deref() == Some(user.as_str()) && profile.jira.as_deref() == Some(jira.as_str()) {
        return Ok(());
    }
    profile.user = Some(user);
    profile.jira = Some(jira);
    profiles::save(&app, &p)?;
    profiles_changed(&app);
    Ok(())
}

/// Sign-out from the app (the page has ended the session): this server's
/// profile is removed, the others keep theirs; back to the profiles page.
#[tauri::command]
fn forget_server(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    let url = webview.url().map_err(fault)?;
    let mut p = profiles::load(&app);
    p.remove(&profiles::key(&parse_server(url.as_str())?));
    #[cfg(desktop)]
    {
        let origin = url.origin().ascii_serialization();
        ai_local::forget(&app, &origin);
        tauri::async_runtime::spawn(async move { agent::unlink(&origin).await });
    }
    profiles::save(&app, &p)?;
    profiles_changed(&app);
    main_window(&app)?.navigate(local_page(&app, "?change=1")).map_err(fault)
}

/// The start page with the profiles, to add the first one (or pick another).
#[tauri::command]
fn manage_profiles(app: AppHandle) -> Result<(), String> {
    change_server(&app, None);
    Ok(())
}

/// The server the window shows now (its origin), if it shows one.
fn current_server(app: &AppHandle) -> Option<Url> {
    let url = main_window(app).ok()?.url().ok()?;
    let here = local_page(app, "");
    if url.origin() == here.origin() || !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    parse_server(url.as_str()).ok()
}

/// Menu "Manage servers…": the servers live in the app's Settings; the
/// start page only when no server is open.
fn manage_servers(app: &AppHandle) {
    match current_server(app).and_then(|s| s.join("settings/servers").ok()) {
        Some(url) => {
            if let Ok(window) = main_window(app) {
                let _ = window.navigate(url);
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        None => change_server(app, None),
    }
}

/// To the start page, optionally telling why; it offers the way back to the
/// server the window came from.
fn change_server(app: &AppHandle, error: Option<&str>) {
    let from = current_server(app).or_else(|| profiles::load(app).active.and_then(|a| Url::parse(&a).ok()));
    let mut url = local_page(app, "?change=1");
    if let Some(e) = error {
        url.query_pairs_mut().append_pair("error", e);
    }
    if let Some(from) = from {
        url.query_pairs_mut().append_pair("from", from.as_str().trim_end_matches('/'));
    }
    if let Ok(window) = main_window(app) {
        let _ = window.navigate(url);
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Switch from a menu: on failure the profiles page says why.
#[cfg(desktop)]
fn switch_from_menu(app: &AppHandle, url: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = open_url(&app, &url, None).await {
            change_server(&app, Some(&e));
        }
    });
}

/// "Server" menu: one entry per profile (the open one ticked), then manage.
/// `prefix` keeps the app menu's and the tray's item ids apart.
#[cfg(desktop)]
pub(crate) fn server_submenu(app: &AppHandle, prefix: &str) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    use tauri::menu::{CheckMenuItem, MenuItem, PredefinedMenuItem, Submenu};
    let p = profiles::load(app);
    let menu = Submenu::with_id(app, format!("{prefix}server"), tr("menu.server"), true)?;
    for profile in &p.list {
        let label = match &profile.user {
            Some(u) => format!("{} — {}", profile.name, u),
            None => profile.name.clone(),
        };
        let active = p.active.as_deref() == Some(profile.url.as_str());
        menu.append(&CheckMenuItem::with_id(app, format!("{prefix}profile:{}", profile.url), label, true, active, None::<&str>)?)?;
    }
    if !p.list.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    menu.append(&MenuItem::with_id(app, format!("{prefix}change-server"), tr("menu.manage"), true, None::<&str>)?)?;
    Ok(menu)
}

#[cfg(desktop)]
fn app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuItem, Submenu};
    let menu = tauri::menu::Menu::default(app)?;
    // The window has no browser buttons: Back/Forward live here (⌘[ ⌘]).
    let go = Submenu::with_items(
        app,
        tr("menu.go"),
        true,
        &[
            &MenuItem::with_id(app, "app-back", tr("menu.back"), true, Some("CmdOrCtrl+["))?,
            &MenuItem::with_id(app, "app-forward", tr("menu.forward"), true, Some("CmdOrCtrl+]"))?,
        ],
    )?;
    menu.append(&go)?;
    menu.append(&server_submenu(app, "app-")?)?;
    Ok(menu)
}

/// Back/forward in the window's own history (the app keeps its place).
#[cfg(desktop)]
fn history_step(app: &AppHandle, back: bool) {
    if let Ok(w) = main_window(app) {
        let _ = w.eval(if back { "history.back()" } else { "history.forward()" });
    }
}

/// A "Server" menu choice (id without its prefix); false if it isn't one.
#[cfg(desktop)]
pub(crate) fn on_server_menu(app: &AppHandle, id: &str) -> bool {
    if id == "change-server" {
        manage_servers(app);
        true
    } else if let Some(url) = id.strip_prefix("profile:") {
        switch_from_menu(app, url.to_string());
        true
    } else {
        false
    }
}

/// Native permissions as far as the system tells them: "granted",
/// "denied", "prompt" (not asked yet) or "unknown" (the system doesn't say).
#[tauri::command]
fn notification_permission(app: AppHandle) -> String {
    #[cfg(target_os = "macos")]
    {
        // The desktop plugin always says "granted"; macOS decides silently.
        let _ = app;
        "unknown".into()
    }
    #[cfg(not(target_os = "macos"))]
    match tauri_plugin_notification::NotificationExt::notification(&app).permission_state() {
        Ok(tauri_plugin_notification::PermissionState::Granted) => "granted".into(),
        Ok(tauri_plugin_notification::PermissionState::Denied) => "denied".into(),
        Ok(_) => "prompt".into(),
        Err(_) => "unknown".into(),
    }
}

#[tauri::command]
fn request_notification_permission(app: AppHandle) -> String {
    use tauri_plugin_notification::{NotificationExt, PermissionState};
    match app.notification().request_permission() {
        Ok(PermissionState::Granted) => "granted".into(),
        Ok(PermissionState::Denied) => "denied".into(),
        Ok(_) => "prompt".into(),
        Err(_) => "unknown".into(),
    }
}

/// System settings panes the permissions guide links to (fixed list: the
/// page can't open arbitrary URLs).
fn settings_url(pane: &str) -> Option<&'static str> {
    #[cfg(target_os = "macos")]
    return match pane {
        "notifications" => Some("x-apple.systempreferences:com.apple.Notifications-Settings.extension"),
        "login-items" => Some("x-apple.systempreferences:com.apple.LoginItems-Settings.extension"),
        "keyboard" => Some("x-apple.systempreferences:com.apple.Keyboard-Settings.extension"),
        "focus" => Some("x-apple.systempreferences:com.apple.Focus-Settings.extension"),
        _ => None,
    };
    #[cfg(windows)]
    return match pane {
        "notifications" => Some("ms-settings:notifications"),
        "login-items" => Some("ms-settings:startupapps"),
        "focus" => Some("ms-settings:quiethours"),
        _ => None,
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = pane;
        None
    }
}

#[tauri::command]
fn open_system_settings(app: AppHandle, pane: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let url = settings_url(&pane).ok_or_else(|| tr("err.setting_unavailable").to_string())?;
    app.opener().open_url(url, None::<&str>).map_err(fault)
}

/// Bring the main window forward (the page asks, e.g. after an away stretch), on one of its own
/// pages when `path` names one (the widget's "Open issue"): the main page goes there itself
/// (`open-path`). Anything but a path of the app's own ("/…", never "//host") is ignored.
#[tauri::command]
fn show_window(app: AppHandle, path: Option<String>) {
    #[cfg(desktop)]
    tray::show_main(&app);
    if let Some(p) = path.filter(|p| app_path(p)) {
        use tauri::Emitter;
        let _ = app.emit_to("main", "open-path", p);
    }
}

/// A path of the app's own pages: "/…", never another host ("//host", "/\\host"), a scheme or a control character.
fn app_path(p: &str) -> bool {
    p.starts_with('/')
        && !p.starts_with("//")
        && !p.starts_with("/\\")
        && p.len() <= 2000
        && !p.chars().any(|c| c.is_control() || c == '\\')
}

/// A system notification (Notification Center on macOS).
#[tauri::command]
fn notify(app: AppHandle, title: String, body: Option<String>) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    let mut n = app.notification().builder().title(title);
    if let Some(body) = body {
        n = n.body(body);
    }
    n.show().map_err(fault)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ShortcutInfo {
    keys: &'static str,
    label: &'static str,
    ok: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeInfo {
    version: String,
    /// "macos", "windows", "linux", "ios", "android".
    platform: &'static str,
    /// The architecture this binary runs as ("aarch64", "x86_64"): which Mac build a download link
    /// names (contracts/version.ts bootstrapDownloads), as the updater picks darwin-<arch>.
    arch: &'static str,
    desktop: bool,
    autostart: Option<bool>,
    shortcuts: Vec<ShortcutInfo>,
}

/// What the Settings page shows about the app.
#[tauri::command]
fn native_info(app: AppHandle) -> NativeInfo {
    #[cfg(desktop)]
    {
        use tauri_plugin_autostart::ManagerExt;
        let failed = app.state::<shortcuts::Failed>();
        let failed = failed.0.lock().map(|f| f.clone()).unwrap_or_default();
        NativeInfo {
            version: app.package_info().version.to_string(),
            platform: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            desktop: true,
            autostart: app.autolaunch().is_enabled().ok(),
            shortcuts: shortcuts::ALL
                .iter()
                .map(|s| ShortcutInfo { keys: s.keys, label: tr(s.label), ok: !failed.contains(&s.keys) })
                .collect(),
        }
    }
    #[cfg(mobile)]
    NativeInfo {
        version: app.package_info().version.to_string(),
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        desktop: false,
        autostart: None,
        shortcuts: vec![],
    }
}

/// Open at login (hidden in the menu bar).
#[tauri::command]
fn set_autostart(app: AppHandle, webview: tauri::Webview, enabled: bool) -> Result<(), String> {
    ensure_trusted(&app, &webview)?;
    #[cfg(desktop)]
    let result = {
        use tauri_plugin_autostart::ManagerExt;
        let a = app.autolaunch();
        if enabled { a.enable() } else { a.disable() }.map_err(fault)
    };
    #[cfg(mobile)]
    let result = {
        let _ = (app, enabled);
        Err(tr("err.not_on_mobile").to_string())
    };
    result
}

/// `inkledger work …`: issue work from a shell (agent_cli.rs); no window, no Tauri. The exit code.
#[cfg(desktop)]
pub fn run_work(args: Vec<String>) -> i32 {
    #[cfg(windows)]
    attach_console();
    agent_cli::run(args)
}

/// `inkledger timer …`: a session's issue timers for a Claude Code hook (agent_cli.rs); no window. The exit code.
#[cfg(desktop)]
pub fn run_timer(args: Vec<String>) -> i32 {
    #[cfg(windows)]
    attach_console();
    agent_cli::run_timer(args)
}

/// `inkledger <word>` with a word it doesn't know: says so, no window (it once opened the app in silence). The exit code.
#[cfg(desktop)]
pub fn run_unknown(word: &str) -> i32 {
    #[cfg(windows)]
    attach_console();
    eprintln!("inkledger: unknown command {word}\nusage: inkledger [mcp | work … | timer …]");
    2
}

/// The release exe is a GUI-subsystem program (main.rs): it starts without a console. Started with
/// pipes (a plugin, a hook, `$(...)`, PowerShell output captured) its stdout is the pipe and nothing
/// changes; typed in cmd or PowerShell it has no stdout or no stderr (only one redirected), so it
/// borrows the console of the shell that started it, when there is one, for its answer line and
/// errors (docs/native.md, Windows).
#[cfg(windows)]
fn attach_console() {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Console::{AttachConsole, GetStdHandle, ATTACH_PARENT_PROCESS, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE};
    // SAFETY: neither call takes pointers; a failed attach (no parent console) leaves things as they were.
    unsafe {
        // Either one missing (stdout piped but errors typed into the shell, or the other way round).
        let missing = |h: windows_sys::Win32::Foundation::HANDLE| h.is_null() || h == INVALID_HANDLE_VALUE;
        if missing(GetStdHandle(STD_OUTPUT_HANDLE)) || missing(GetStdHandle(STD_ERROR_HANDLE)) {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}

/// `inkledger mcp`: the MCP server coding agents start (mcp.rs); no window, no Tauri.
#[cfg(desktop)]
pub fn run_mcp() {
    mcp::run();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(navigation_guard())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            list_profiles,
            get_locale,
            set_locale,
            add_profile,
            open_profile,
            rename_profile,
            remove_profile,
            set_profile_info,
            forget_server,
            manage_profiles,
            notification_permission,
            request_notification_permission,
            open_system_settings,
            notify,
            native_info,
            set_autostart,
            show_window,
            #[cfg(desktop)]
            tray::set_tray_state,
            #[cfg(desktop)]
            tray::set_tray_timers,
            #[cfg(desktop)]
            widget::set_widget_enabled,
            #[cfg(desktop)]
            widget::widget_status,
            #[cfg(desktop)]
            widget::widget_attention,
            #[cfg(desktop)]
            widget::widget_show,
            #[cfg(desktop)]
            widget::widget_hide,
            #[cfg(desktop)]
            widget::widget_minimize,
            #[cfg(desktop)]
            lan::lan_status,
            #[cfg(desktop)]
            lan::lan_start,
            #[cfg(desktop)]
            lan::lan_stop,
            #[cfg(desktop)]
            tailscale::tailscale_info,
            #[cfg(desktop)]
            tailscale::tailscale_serve,
            #[cfg(desktop)]
            code::code_roots,
            #[cfg(desktop)]
            code::code_allow_root,
            #[cfg(desktop)]
            code::code_ls,
            #[cfg(desktop)]
            code::code_find,
            #[cfg(desktop)]
            code::code_grep,
            #[cfg(desktop)]
            code::code_read,
            #[cfg(desktop)]
            code::code_git_log,
            #[cfg(desktop)]
            code::code_git_show,
            #[cfg(desktop)]
            ai_local::ai_local_detect,
            #[cfg(desktop)]
            ai_local::ai_local_consent,
            #[cfg(desktop)]
            ai_local::ai_local_revoke,
            #[cfg(desktop)]
            ai_local::ai_local_inspect,
            #[cfg(desktop)]
            ai_local::ai_local_run,
            #[cfg(desktop)]
            ai_local::ai_local_cancel,
            #[cfg(desktop)]
            ai_local::ai_local_take,
            #[cfg(desktop)]
            agent::agent_link_status,
            #[cfg(desktop)]
            agent::agent_link_confirm,
            #[cfg(desktop)]
            agent::agent_link_store,
            #[cfg(desktop)]
            agent::agent_unlink,
            #[cfg(desktop)]
            update::update_check,
            #[cfg(desktop)]
            update::update_install,
        ]);

    // Desktop: one instance (opens maximized, tauri.conf.json), launch at login,
    // a "Server" menu, the menu bar timer, global shortcuts and system idle.
    // Closing the window keeps the app in the menu bar.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| tray::show_main(app)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec![HIDDEN_ARG])))
        .manage(tray::TrayState::default())
        .manage(lan::LanState::default())
        .manage(shortcuts::Failed::default())
        .manage(ai_local::AiLocalState::default())
        // Signed updates from the server's release (update.rs); the page's commands, not the plugin's own.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::UpdateState::default())
        // The floating widget follows the server the main window shows (a profile switch is a page load).
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Finished {
                widget::resync(webview.app_handle());
            }
        })
        .on_window_event(|window, event| match event {
            // Closing the window keeps the app (main) or just hides the widget (⌘W on it): its page shows it again.
            tauri::WindowEvent::CloseRequested { api, .. } if matches!(window.label(), "main" | widget::LABEL) => {
                api.prevent_close();
                let _ = window.hide();
            }
            tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) if window.label() == widget::LABEL => {
                widget::remember_frame(window);
            }
            tauri::WindowEvent::Destroyed if window.label() == widget::LABEL => widget::forget_window(),
            _ => {}
        })
        .setup(|app| {
            i18n::init(app.handle());
            grant_saved(app.handle());
            app.set_menu(app_menu(app.handle())?)?;
            app.on_menu_event(|app, event| match event.id().as_ref().strip_prefix("app-") {
                Some("back") => history_step(app, true),
                Some("forward") => history_step(app, false),
                Some(id) => {
                    on_server_menu(app, id);
                }
                None => {}
            });
            tray::create(app.handle())?;
            shortcuts::register(app.handle())?;
            idle::spawn(app.handle().clone());
            // Shared on the Wi-Fi last time: share again.
            if let Some((target, names)) = remembered_lan(app.handle()) {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let state = handle.state::<lan::LanState>();
                    if let Err(e) = lan::start(&handle, &state, target, &names).await {
                        eprintln!("[lan] not restarted: {e}");
                    }
                });
            }
            // Started at login: stay in the menu bar.
            if std::env::args().any(|a| a == HIDDEN_ARG) {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            Ok(())
        });

    #[cfg(mobile)]
    let builder = builder.setup(|app| {
        i18n::init(app.handle());
        grant_saved(app.handle());
        Ok(())
    });

    let app = builder.build(context()).expect("error while building inkledger");
    app.run(|_app, _event| {
        // Quitting: a planning run is stopped with its program.
        #[cfg(desktop)]
        if let tauri::RunEvent::Exit = _event {
            if let Some(state) = _app.try_state::<ai_local::AiLocalState>() {
                state.stop_all();
            }
        }
        // Dock icon clicked with the window hidden: show it again.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            tray::show_main(_app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{app_path, native_scope, needs_grant, parse_server, trusted_url};

    /// The widget's "Open issue" opens one of the app's own pages, never anything else.
    #[test]
    fn show_window_opens_only_the_apps_own_paths() {
        assert!(app_path("/issues/3/10042?k=APP-7"));
        assert!(app_path("/issues/APP-7?c=3"));
        for bad in ["", "issues/1", "//evil.example/x", "/\\evil.example", "https://evil.example/", "/a\nb", "/a\\b"] {
            assert!(!app_path(bad), "{bad}");
        }
        assert!(!app_path(&format!("/{}", "a".repeat(2000))));
    }

    fn capability(json: &str) -> serde_json::Value {
        serde_json::from_str(json).unwrap()
    }

    fn strings(v: &serde_json::Value) -> Vec<String> {
        v.as_array().unwrap().iter().filter_map(|p| p.as_str()).map(str::to_string).collect()
    }

    /// Every command build.rs declares is granted to the server's page by capabilities/remote.json, and nothing else is.
    #[test]
    fn the_remote_capability_grants_exactly_the_declared_commands() {
        let build = include_str!("../build.rs");
        let declared: Vec<String> = build
            .split("let commands = &[")
            .nth(1)
            .and_then(|s| s.split("];").next())
            .unwrap()
            .split('"')
            .skip(1)
            .step_by(2)
            .map(|c| format!("allow-{}", c.replace('_', "-")))
            .collect();
        let remote: serde_json::Value = serde_json::from_str(include_str!("../capabilities/remote.json")).unwrap();
        let mut granted: Vec<String> = remote["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p.as_str())
            .filter(|p| p.starts_with("allow-"))
            .map(str::to_string)
            .collect();
        let mut declared_sorted = declared.clone();
        declared_sorted.sort();
        granted.sort();
        assert_eq!(granted, declared_sorted);
        assert!(declared.iter().any(|c| c == "allow-ai-local-run"));
        assert_eq!(strings(&remote["windows"]), ["main"]);
    }

    /// Of the opener, the server's page gets the opening of a web or mail address alone.
    #[test]
    fn the_remote_capability_opens_addresses_and_nothing_else() {
        let remote = capability(include_str!("../capabilities/remote.json"));
        let opener: Vec<String> = strings(&remote["permissions"]).into_iter().filter(|p| p.starts_with("opener:")).collect();
        assert_eq!(opener, ["opener:allow-open-url", "opener:allow-default-urls"]);
    }

    /// The app's own page and the server's own remove a profile at once; another server's page asks the user.
    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn a_server_s_page_removes_only_its_own_profile_unasked() {
        let local = super::local_origin(None).join("index.html").unwrap();
        let dev = Url::parse("http://127.0.0.1:1430/").unwrap();
        let alone =
            |page: &str, dev: Option<&Url>| super::removes_unasked(&Url::parse(page).unwrap(), &local, dev, "http://localhost:3000");
        assert!(alone("http://localhost:3000/settings/servers", None));
        assert!(alone(local.as_str(), None));
        assert!(alone("http://127.0.0.1:1430/index.html", Some(&dev)));
        for other in [
            "https://my-mac.tail1.ts.net/settings/servers",
            "http://localhost:47823/",
            "https://localhost:3000/",
            "http://127.0.0.1:1430/",
            "about:blank",
        ] {
            assert!(!alone(other, None), "{other}");
        }
    }

    /// The floating widget's window gets its own commands, on the same pages as the main window,
    /// and nothing else of the app: no file, code, agent, profile or notification command.
    #[test]
    fn the_widget_capability_is_the_widget_window_s_alone() {
        let widget = capability(include_str!("../capabilities/widget.json"));
        let remote = capability(include_str!("../capabilities/remote.json"));
        assert_eq!(strings(&widget["windows"]), ["widget"]);
        assert_eq!(strings(&widget["remote"]["urls"]), strings(&remote["remote"]["urls"]));
        let mut granted = strings(&widget["permissions"]);
        granted.sort();
        assert_eq!(
            granted,
            [
                "allow-native-info",
                "allow-show-window",
                "allow-widget-attention",
                "allow-widget-hide",
                "allow-widget-minimize",
                "allow-widget-show",
                "allow-widget-status",
                "core:event:default",
                "core:window:allow-start-dragging",
            ]
        );
        // The Settings switch is on the main window.
        let main = strings(&remote["permissions"]);
        for p in ["allow-set-widget-enabled", "allow-widget-status"] {
            assert!(main.iter().any(|m| m == p), "{p}");
        }
    }

    #[test]
    fn the_widget_follows_the_saved_server_the_main_window_shows() {
        use crate::widget::Target;
        let saved = vec!["http://localhost:3000".to_string(), "https://my-mac.tail1.ts.net".to_string()];
        let local = super::local_origin(None).join("index.html").unwrap();
        let dev = Url::parse("http://127.0.0.1:1430/").unwrap();
        let t = |u: &str, dev: Option<&Url>| super::target_of(&Url::parse(u).unwrap(), &saved, &local, dev);
        assert_eq!(t("http://localhost:3000/issues?x=1", None), Target::Server(Url::parse("http://localhost:3000/").unwrap()));
        assert_eq!(t("https://my-mac.tail1.ts.net/settings", None), Target::Server(Url::parse("https://my-mac.tail1.ts.net/").unwrap()));
        assert_eq!(t(local.as_str(), None), Target::NoServer);
        assert_eq!(t("http://127.0.0.1:1430/index.html?change=1", Some(&dev)), Target::NoServer);
        // A proxy's sign-in page or another port: on the way, the widget stays as it is.
        for passing in ["https://login.example.com/authorize", "http://localhost:3001/", "about:blank"] {
            assert_eq!(t(passing, None), Target::Passing, "{passing}");
        }
    }
    use tauri::Url;

    #[test]
    fn the_window_trusts_only_its_pages_and_saved_servers() {
        let saved = vec!["http://localhost:3000".to_string(), "https://my-mac.tail1.ts.net".to_string()];
        let ok = |u: &str| trusted_url(&Url::parse(u).unwrap(), &saved);
        for yes in [
            "tauri://localhost/index.html?from=x",
            "http://localhost:3000/issues",
            "https://my-mac.tail1.ts.net/settings",
            "https://my-mac.tail1.ts.net:443/",
            "blob:http://localhost:3000/4f1c2d",
            "about:blank",
        ] {
            assert!(ok(yes), "{yes}");
        }
        for no in [
            "https://evil.tail2.ts.net/",
            "https://my-mac.tail1.ts.net.evil.com/",
            "http://localhost:3001/",
            "http://127.0.0.1:3000/",
            "https://localhost:3000/",
            "blob:https://evil.example/1",
            "file:///etc/passwd",
            "data:text/html,<script>x</script>",
            "javascript:alert(1)",
            "http://tauri.localhost:8080/",
        ] {
            assert!(!ok(no), "{no}");
        }
        // The bundled pages' address on Windows and Android, only there.
        assert_eq!(ok("http://tauri.localhost/index.html"), cfg!(any(windows, target_os = "android")));
    }

    #[test]
    fn only_pages_with_native_commands_are_kept_out() {
        let scope = |u: &str| native_scope(&Url::parse(u).unwrap());
        for yes in ["https://evil.tail2.ts.net/", "http://localhost:3001/", "http://127.0.0.1:9999/x"] {
            assert!(scope(yes), "{yes}");
        }
        // A sign-in page in front of the server, or its redirects: no native command there.
        for no in [
            "https://login.example.com/authorize",
            "https://sso.corp.example/",
            "http://my-mac.example.lan:47823/",
            "https://localhost:3000/",
        ] {
            assert!(!scope(no), "{no}");
        }
    }

    /// remote.json's and widget.json's commands resolve for a saved server's origin at runtime (Tauri panics if not).
    #[test]
    fn a_saved_server_gets_the_remote_capability() {
        use tauri::Manager;
        let app = tauri::test::mock_builder().build(super::context()).unwrap();
        app.add_capability(super::server_capability(super::REMOTE_CAPABILITY, "server-0", "https://ikl.example.com")).unwrap();
        app.add_capability(super::server_capability(super::WIDGET_CAPABILITY, "widget-server-0", "https://ikl.example.com")).unwrap();
    }

    /// A saved server's runtime grant covers its origin's pages, nothing else.
    #[test]
    fn a_granted_server_gets_only_its_own_origin() {
        use std::str::FromStr;
        use tauri::utils::acl::RemoteUrlPattern;
        let url = |u: &str| Url::parse(u).unwrap();
        for (origin, yes, no) in [
            ("https://ikl.example.com", "https://ikl.example.com/settings?x=1#y", "https://ikl.example.com:8443/"),
            ("https://host.example:47823", "https://host.example:47823/x", "https://host.example/x"),
            ("https://192.168.1.20:47843", "https://192.168.1.20:47843/", "http://192.168.1.20:47843/"),
        ] {
            let pattern = RemoteUrlPattern::from_str(origin).unwrap();
            assert!(pattern.test(&url(yes)), "{origin} ∌ {yes}");
            assert!(!pattern.test(&url(no)), "{origin} ∋ {no}");
            assert!(!pattern.test(&url("https://evil.example/")), "{origin}");
            assert!(!pattern.test(&url(&format!("https://evil.example/{origin}"))), "{origin}");
        }
        // Tailscale and this machine are remote.json's own; plain http elsewhere gets nothing.
        for (u, grant) in [
            ("https://ikl.example.com/", true),
            ("https://my-mac.tail1.ts.net/", false),
            ("http://localhost:3000/", false),
            ("http://ikl.example.com/", false),
            ("http://[::1]:3000/", false),
        ] {
            assert_eq!(needs_grant(&url(u)), grant, "{u}");
        }
    }

    #[test]
    fn normalizes_server_addresses() {
        assert_eq!(parse_server("mac.tail1234.ts.net").unwrap().as_str(), "https://mac.tail1234.ts.net/");
        assert_eq!(parse_server("localhost:3000").unwrap().as_str(), "http://localhost:3000/");
        assert_eq!(parse_server("127.0.0.1:47823").unwrap().as_str(), "http://127.0.0.1:47823/");
        // Another Mac on the Wi-Fi: HTTPS through its local CA.
        assert_eq!(parse_server("192.168.1.20:47843").unwrap().as_str(), "https://192.168.1.20:47843/");
        assert_eq!(parse_server("My-Mac.local:47843").unwrap().as_str(), "https://my-mac.local:47843/");
        assert_eq!(parse_server(" http://127.0.0.1:47823/board ").unwrap().as_str(), "http://127.0.0.1:47823/");
        assert!(parse_server("ftp://x").is_err());
        assert!(parse_server("https://u:p@x.ts.net").is_err());
        assert!(parse_server("").is_err());
    }

    /// One HTTP client and one crypto library (aws-lc-rs, with its post-quantum key exchange) in the binary.
    #[test]
    fn the_app_links_one_http_client_and_one_crypto_library() {
        let lock = include_str!("../Cargo.lock");
        let count = |name: &str| lock.lines().filter(|l| *l == format!("name = \"{name}\"")).count();
        assert_eq!((count("reqwest"), count("aws-lc-rs")), (1, 1));
        // Others list ring as an option nobody turns on: rustls lists it only when it is its crypto.
        for name in ["inkledger", "rcgen", "rustls"] {
            let package = lock.split("[[package]]").find(|p| p.starts_with(&format!("\nname = \"{name}\"\n"))).unwrap();
            assert!(package.contains("\"aws-lc-rs\"") && !package.contains("\"ring\""), "{package}");
        }
    }

    /// One-shot HTTP server answering `body` on 127.0.0.1.
    fn serve_once(body: &'static str) -> u16 {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let _ = write!(
                    s,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
            }
        });
        port
    }

    #[test]
    fn the_dev_server_page_is_the_apps_own_only_in_dev() {
        let dev = tauri::Url::parse("http://127.0.0.1:1430/").unwrap();
        let page = tauri::Url::parse("http://127.0.0.1:1430/index.html?error=x").unwrap();
        assert!(super::is_dev_page(Some(&dev), &page));
        assert!(!super::is_dev_page(Some(&dev), &tauri::Url::parse("http://127.0.0.1:3000/").unwrap()));
        assert!(!super::is_dev_page(None, &page), "a release build has no dev server");
    }

    #[test]
    fn local_page_follows_the_dev_server() {
        let dev = tauri::Url::parse("http://localhost:1430/").unwrap();
        assert_eq!(super::local_origin(Some(&dev)).join("index.html").unwrap().as_str(), "http://localhost:1430/index.html");
        let bundled = super::local_origin(None).join("index.html").unwrap();
        assert!(bundled.as_str().ends_with("localhost/index.html"), "{bundled}");
    }

    #[test]
    fn hints_tailscale_only_for_tailscale_names() {
        let msg = |u: &str| super::unreachable_message(&parse_server(u).unwrap(), "x");
        assert!(msg("localhost:3000").contains("localhost:3000 is unreachable"));
        assert!(!msg("localhost:3000").contains("Tailscale"));
        assert!(!msg("127.0.0.1:47823").contains("Tailscale"));
        assert!(msg("my-mac.tail1.ts.net").contains("Tailscale"));
        assert!(!msg("jira.example.com").contains("Tailscale"));
    }

    #[test]
    fn probes_the_health_endpoint() {
        let check = |url: &str| tauri::async_runtime::block_on(super::reachable(&parse_server(url).unwrap()));
        let ok = serve_once(r#"{"status":"ok"}"#);
        assert!(check(&format!("http://127.0.0.1:{ok}")).is_ok());
        let other = serve_once(r#"{"hello":1}"#);
        assert!(check(&format!("http://127.0.0.1:{other}")).is_err());
        // Plain-http server reached over https: TLS fails, no hang.
        let plain = serve_once(r#"{"status":"ok"}"#);
        assert!(check(&format!("https://127.0.0.1:{plain}")).is_err());
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert!(check(&format!("http://127.0.0.1:{closed}")).is_err());
    }
}
