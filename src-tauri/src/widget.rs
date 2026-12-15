//! Floating widget: a small always-on-top window (label `widget`) showing the server's
//! `/widget` page: every timer, and one alert at a time that comes to the front without
//! taking the keyboard. It lives on the origin of the profile the main window has open and
//! follows a switch; on/off and its frame are kept in the app's settings. The page decides
//! when it shows (`widget_show`, `widget_hide`, `widget_attention`); its commands are in
//! capabilities/widget.json, which gives that window nothing else of the app.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_store::StoreExt;

use crate::i18n::fault;

pub const LABEL: &str = "widget";
const STORE: &str = "settings.json";
const KEY: &str = "widget";
/// Logical sizes: the default, and the limits the user can resize within.
const DEFAULT_SIZE: (f64, f64) = (340.0, 440.0);
const MIN_SIZE: (f64, f64) = (300.0, 220.0);
const MAX_SIZE: (f64, f64) = (560.0, 900.0);
/// Distance from the screen's edges of the first placement (top right).
const MARGIN: f64 = 16.0;
/// How much of a remembered frame must fall on a screen for it to be kept there.
const MIN_VISIBLE: f64 = 48.0;

/// A rectangle in logical pixels (a window frame or a screen's work area).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn overlap(&self, other: &Rect) -> (f64, f64) {
        let w = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
        let h = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
        (w.max(0.0), h.max(0.0))
    }
}

/// What the store keeps under "widget". Every field has a default: an older or damaged entry
/// reads as "off, never placed".
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub enabled: bool,
    /// Where the user left it (logical pixels), if they ever moved or resized it.
    pub frame: Option<Rect>,
}

impl Settings {
    fn from_value(v: Option<serde_json::Value>) -> Settings {
        v.and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
    }
}

pub fn load(app: &AppHandle) -> Settings {
    Settings::from_value(app.store(STORE).ok().and_then(|s| s.get(KEY)))
}

fn save(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let store = app.store(STORE).map_err(fault)?;
    store.set(KEY, serde_json::to_value(settings).map_err(fault)?);
    // The store also saves by itself (debounced): a frame saved on every move isn't written each time.
    Ok(())
}

fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    v.max(lo).min(hi.max(lo))
}

/// Where the widget opens: the remembered frame on the screen that shows most of it, sized
/// within the limits and moved fully inside that screen's work area; otherwise (never placed,
/// or its screen is gone) the top right of the first area (the primary screen). No area known:
/// the remembered frame as it is, or None (the system places it).
pub fn placement(saved: Option<Rect>, areas: &[Rect]) -> Option<Rect> {
    let size = |r: Option<Rect>| {
        let (w, h) = r.map(|r| (r.width, r.height)).unwrap_or(DEFAULT_SIZE);
        (clamp(w, MIN_SIZE.0, MAX_SIZE.0), clamp(h, MIN_SIZE.1, MAX_SIZE.1))
    };
    let (w, h) = size(saved);
    let on_screen = saved.and_then(|s| {
        areas
            .iter()
            .map(|a| (a, s.overlap(a)))
            .filter(|(_, (ow, oh))| *ow >= MIN_VISIBLE && *oh >= MIN_VISIBLE)
            .max_by(|(_, x), (_, y)| (x.0 * x.1).total_cmp(&(y.0 * y.1)))
            .map(|(a, _)| (*a, s))
    });
    let (area, x, y) = match (on_screen, areas.first()) {
        (Some((a, s)), _) => (a, s.x, s.y),
        (None, Some(a)) => (*a, a.x + a.width - w - MARGIN, a.y + MARGIN),
        (None, None) => return saved.map(|s| Rect { x: s.x, y: s.y, width: w, height: h }),
    };
    let (w, h) = (w.min(area.width), h.min(area.height));
    Some(Rect { x: clamp(x, area.x, area.x + area.width - w), y: clamp(y, area.y, area.y + area.height - h), width: w, height: h })
}

/// The screens' work areas in logical pixels, the primary one first.
fn work_areas(app: &AppHandle) -> Vec<Rect> {
    let logical = |m: &tauri::Monitor| {
        let a = m.work_area();
        let s = m.scale_factor();
        Rect {
            x: f64::from(a.position.x) / s,
            y: f64::from(a.position.y) / s,
            width: f64::from(a.size.width) / s,
            height: f64::from(a.size.height) / s,
        }
    };
    let primary = app.primary_monitor().ok().flatten().map(|m| logical(&m));
    let others = app.available_monitors().unwrap_or_default().iter().map(logical).filter(|r| Some(*r) != primary).collect::<Vec<_>>();
    primary.into_iter().chain(others).collect()
}

/// The server the widget shows (its origin), as the last reconcile left it.
static ORIGIN: Mutex<Option<String>> = Mutex::new(None);
/// One reconcile at a time (they run off the main thread, see `resync`).
static SYNC: Mutex<()> = Mutex::new(());

fn set_origin(origin: Option<String>) {
    if let Ok(mut o) = ORIGIN.lock() {
        *o = origin;
    }
}

/// What the main window shows, for the widget.
#[derive(Debug, PartialEq)]
pub enum Target {
    /// A saved server (its origin): the widget shows its /widget page.
    Server(Url),
    /// The app's own pages (profiles, connect): no server, no widget.
    NoServer,
    /// Anything else (a proxy's sign-in page, a redirect on the way): the widget stays as it is.
    Passing,
}

fn create(app: &AppHandle, origin: &Url, frame: Option<Rect>) -> tauri::Result<WebviewWindow> {
    let url = origin.join("widget").map_err(tauri::Error::InvalidUrl)?;
    let place = placement(frame, &work_areas(app));
    let (w, h) = place.map(|r| (r.width, r.height)).unwrap_or(DEFAULT_SIZE);
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .title("inkledger")
        .inner_size(w, h)
        .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
        .max_inner_size(MAX_SIZE.0, MAX_SIZE.1)
        .resizable(true)
        .decorations(false)
        .transparent(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .focused(false)
        // Hidden until the page has something to show (widget_show / widget_attention).
        .visible(false)
        // A click on it while another app is in front acts at once (answer an alert).
        .accept_first_mouse(true)
        .disable_drag_drop_handler();
    let builder = match place {
        Some(r) => builder.position(r.x, r.y),
        None => builder,
    };
    builder.build()
}

/// Brings the widget to the reconciled state: on/off, and on the main window's server. Off
/// the main thread only: building a webview window there deadlocks on Windows.
fn sync(app: &AppHandle) {
    let Ok(_one) = SYNC.lock() else { return };
    let settings = load(app);
    let existing = app.get_webview_window(LABEL);
    let target = if settings.enabled { crate::widget_target(app) } else { Target::NoServer };
    match target {
        Target::Passing => {}
        Target::NoServer => {
            set_origin(None);
            if let Some(w) = existing {
                let _ = w.destroy();
            }
        }
        Target::Server(origin) => {
            let key = origin.origin().ascii_serialization();
            let same = ORIGIN.lock().map(|o| o.as_deref() == Some(key.as_str())).unwrap_or(false);
            match existing {
                Some(_) if same => {}
                // Another profile: the same window on the new server, hidden until its page decides.
                Some(w) => {
                    let _ = w.hide();
                    match origin.join("widget") {
                        Ok(url) if w.navigate(url.clone()).is_ok() => set_origin(Some(key)),
                        _ => set_origin(None),
                    }
                }
                None => match create(app, &origin, settings.frame) {
                    Ok(_) => set_origin(Some(key)),
                    Err(e) => eprintln!("[widget] not created: {e}"),
                },
            }
        }
    }
}

/// Reconcile soon, off the main thread (a page load, a menu click, a command).
pub fn resync(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || sync(&app));
}

fn set_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let settings = Settings { enabled, ..load(app) };
    save(app, &settings)?;
    // The user's choice is written now, not left to the debounce (frames are).
    app.store(STORE).map_err(fault)?.save().map_err(fault)?;
    crate::tray::rebuild(app);
    resync(app);
    Ok(())
}

/// Tray: the "Floating widget" item flips it.
pub fn toggle(app: &AppHandle) {
    if let Err(e) = set_enabled(app, !load(app).enabled) {
        eprintln!("[widget] {e}");
    }
}

/// Moved or resized by the user: remembered in logical pixels for the next start.
pub fn remember_frame(window: &tauri::Window) {
    let (Ok(pos), Ok(size), Ok(scale)) = (window.outer_position(), window.inner_size(), window.scale_factor()) else { return };
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let frame = Rect {
        x: f64::from(pos.x) / scale,
        y: f64::from(pos.y) / scale,
        width: f64::from(size.width) / scale,
        height: f64::from(size.height) / scale,
    };
    let app = window.app_handle();
    let settings = load(app);
    if settings.frame != Some(frame) {
        let _ = save(app, &Settings { frame: Some(frame), ..settings });
    }
}

/// The window went away (destroyed by a reconcile, or by the system).
pub fn forget_window() {
    set_origin(None);
}

/// Shows the widget in front of every window, other apps' too (it floats), without taking the
/// keyboard: made unable to become the key window just for the show (macOS orders it front
/// without making it key, Windows shows it without activating it), then able again, so a click
/// on it focuses it as usual.
fn show_quietly(w: &WebviewWindow) -> Result<(), String> {
    if w.is_focused().unwrap_or(false) {
        return w.show().map_err(fault);
    }
    let _ = w.set_focusable(false);
    let shown = w.show().map_err(fault);
    let _ = w.set_focusable(true);
    shown
}

fn widget(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(LABEL)
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetStatus {
    /// The user's setting.
    enabled: bool,
    /// The window is on screen now.
    open: bool,
}

/// Turns the widget on (created hidden on the open server; its page shows it when there is
/// something to show) or off (its window closed). Kept across restarts.
#[tauri::command]
pub async fn set_widget_enabled(app: AppHandle, webview: tauri::Webview, enabled: bool) -> Result<(), String> {
    crate::ensure_trusted(&app, &webview)?;
    set_enabled(&app, enabled)
}

#[tauri::command]
pub fn widget_status(app: AppHandle, webview: tauri::Webview) -> Result<WidgetStatus, String> {
    crate::ensure_trusted(&app, &webview)?;
    let open = widget(&app).is_some_and(|w| w.is_visible().unwrap_or(false));
    Ok(WidgetStatus { enabled: load(&app).enabled, open })
}

/// A new alert: in front of every window, kept on top, the keyboard left where it is. No
/// bouncing icon, no sound: the page's alert is the signal.
#[tauri::command]
pub fn widget_attention(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    crate::ensure_trusted(&app, &webview)?;
    let Some(w) = widget(&app) else { return Ok(()) };
    show_quietly(&w)?;
    w.set_always_on_top(true).map_err(fault)
}

#[tauri::command]
pub fn widget_show(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    crate::ensure_trusted(&app, &webview)?;
    match widget(&app) {
        Some(w) => show_quietly(&w),
        None => Ok(()),
    }
}

#[tauri::command]
pub fn widget_hide(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    crate::ensure_trusted(&app, &webview)?;
    match widget(&app) {
        Some(w) => w.hide().map_err(fault),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::{placement, Rect, Settings, DEFAULT_SIZE, MARGIN, MAX_SIZE, MIN_SIZE};

    fn r(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect { x, y, width, height }
    }

    #[test]
    fn settings_read_with_defaults() {
        assert_eq!(Settings::from_value(None), Settings::default());
        assert!(!Settings::default().enabled, "off until the user turns it on");
        let s = Settings::from_value(Some(serde_json::json!({ "enabled": true })));
        assert_eq!(s, Settings { enabled: true, frame: None });
        let s = Settings::from_value(Some(serde_json::json!({
            "enabled": false, "frame": { "x": 10.0, "y": 20.0, "width": 340.0, "height": 440.0 }, "later": 1
        })));
        assert_eq!(s.frame, Some(r(10.0, 20.0, 340.0, 440.0)));
        // Damaged: read as never set, not an error.
        assert_eq!(Settings::from_value(Some(serde_json::json!("on"))), Settings::default());
        assert_eq!(Settings::from_value(Some(serde_json::json!({ "enabled": "yes" }))), Settings::default());
        // Round trip, camelCase.
        let s = Settings { enabled: true, frame: Some(r(1.0, 2.0, 3.0, 4.0)) };
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["enabled"], true);
        assert_eq!(Settings::from_value(Some(v)), s);
    }

    #[test]
    fn first_placement_is_the_primary_screens_top_right() {
        let screens = [r(0.0, 25.0, 1440.0, 875.0), r(1440.0, 0.0, 1920.0, 1080.0)];
        let p = placement(None, &screens).unwrap();
        assert_eq!(p, r(1440.0 - DEFAULT_SIZE.0 - MARGIN, 25.0 + MARGIN, DEFAULT_SIZE.0, DEFAULT_SIZE.1));
        assert_eq!(placement(None, &[]), None, "no screen known: the system places it");
    }

    #[test]
    fn a_remembered_frame_stays_where_it_was() {
        let screens = [r(0.0, 25.0, 1440.0, 875.0), r(1440.0, 0.0, 1920.0, 1080.0)];
        let on_second = r(2000.0, 300.0, 360.0, 500.0);
        assert_eq!(placement(Some(on_second), &screens), Some(on_second));
    }

    #[test]
    fn a_frame_half_off_screen_is_moved_inside() {
        let screen = [r(0.0, 25.0, 1440.0, 875.0)];
        assert_eq!(placement(Some(r(1300.0, 800.0, 340.0, 440.0)), &screen), Some(r(1100.0, 460.0, 340.0, 440.0)));
        assert_eq!(placement(Some(r(-200.0, 0.0, 340.0, 440.0)), &screen), Some(r(0.0, 25.0, 340.0, 440.0)));
        // Across two screens: kept on the one showing most of it.
        let two = [r(0.0, 0.0, 1000.0, 800.0), r(1000.0, 0.0, 1000.0, 800.0)];
        assert_eq!(placement(Some(r(900.0, 100.0, 340.0, 440.0)), &two), Some(r(1000.0, 100.0, 340.0, 440.0)));
    }

    #[test]
    fn a_frame_on_a_screen_now_gone_goes_back_to_the_primary() {
        let laptop = [r(0.0, 25.0, 1440.0, 875.0)];
        let was_on_external = r(2500.0, 200.0, 340.0, 440.0);
        let p = placement(Some(was_on_external), &laptop).unwrap();
        assert_eq!(p, r(1440.0 - 340.0 - MARGIN, 25.0 + MARGIN, 340.0, 440.0));
        // A sliver on screen (under the minimum) counts as gone.
        let sliver = r(1420.0, 100.0, 340.0, 440.0);
        assert_eq!(placement(Some(sliver), &laptop).unwrap().x, 1440.0 - 340.0 - MARGIN);
    }

    #[test]
    fn the_size_stays_within_limits_and_the_screen() {
        let screen = [r(0.0, 0.0, 1440.0, 900.0)];
        let tiny = placement(Some(r(100.0, 100.0, 50.0, 50.0)), &screen).unwrap();
        assert_eq!((tiny.width, tiny.height), MIN_SIZE);
        let huge = placement(Some(r(100.0, 100.0, 5000.0, 5000.0)), &screen).unwrap();
        assert_eq!((huge.width, huge.height), (MAX_SIZE.0, MAX_SIZE.1.min(900.0)));
        assert_eq!(huge.y, 0.0, "moved up to fit");
        let small_screen = [r(0.0, 0.0, 800.0, 200.0)];
        let p = placement(Some(r(10.0, 10.0, 340.0, 440.0)), &small_screen).unwrap();
        assert_eq!((p.width, p.height, p.y), (340.0, 200.0, 0.0));
    }

    #[test]
    fn without_screens_the_frame_is_kept_but_sized_within_limits() {
        assert_eq!(placement(Some(r(5.0, 6.0, 100.0, 2000.0)), &[]), Some(r(5.0, 6.0, MIN_SIZE.0, MAX_SIZE.1)));
    }
}
