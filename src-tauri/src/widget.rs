//! Floating widget: a small always-on-top window (label `widget`) showing the server's
//! `/widget` page: every timer, and one alert at a time that comes to the front without
//! taking the keyboard. It lives on the origin of the profile the main window has open and
//! follows a switch; on/off and its frame are kept in the app's settings. The page decides
//! when it shows (`widget_show`, `widget_hide`, `widget_attention`); its commands are in
//! capabilities/widget.json, which gives that window nothing else of the app.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::utils::config::BackgroundThrottlingPolicy;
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
/// The minimised widget, a pill (logical size, fixed: neither resizable nor clamped like the full frame).
const PILL_SIZE: (f64, f64) = (196.0, 52.0);
/// Distance from the screen's edges of the first placement (top right).
const MARGIN: f64 = 16.0;
/// How much of a remembered frame must fall on a screen for it to be kept there.
const MIN_VISIBLE: f64 = 48.0;
/// The widget's page keeps running while its window is hidden: it is the page that hears of a new
/// alert (live events) and brings the window forward. WebKit's default (macOS 14+) suspends the
/// page of a hidden window, which then never learns of a request and never shows. Ignored where
/// the platform has no such policy (Windows, Linux).
const THROTTLING: BackgroundThrottlingPolicy = BackgroundThrottlingPolicy::Disabled;

/// A rectangle in desktop coordinates (a window frame or a screen's work area): pixels on
/// Windows, where screens of different scale sit side by side in pixels, logical points
/// elsewhere (macOS: every screen shares one space of points). Dividing each screen's pixels by its own
/// scale, as tao's "logical" does, overlaps or gaps screens of mixed scale on Windows.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn scaled(&self, k: f64) -> Rect {
        Rect { x: self.x * k, y: self.y * k, width: self.width * k, height: self.height * k }
    }

    fn overlap(&self, other: &Rect) -> (f64, f64) {
        let w = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
        let h = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
        (w.max(0.0), h.max(0.0))
    }
}

/// A screen's work area in desktop coordinates, and how many desktop units one logical pixel
/// is on it: its scale on Windows, where the desktop is in pixels, 1 elsewhere.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub rect: Rect,
    pub unit: f64,
}

/// Desktop units per logical pixel on a screen of this scale.
fn unit(scale: f64) -> f64 {
    if cfg!(windows) {
        scale
    } else {
        1.0
    }
}

/// What the store keeps under "widget". Every field has a default: an older or damaged entry
/// reads as "off, never placed".
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub enabled: bool,
    /// The older format of the frame: each screen's pixels divided by its own scale. Read (see
    /// `saved_frame`), no longer written.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame: Option<Rect>,
    /// Where the user left it (desktop coordinates), if they ever moved or resized it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Rect>,
    /// Minimised to a pill by the user (until they, or a new alert, restore it).
    pub minimized: bool,
    /// Where the user dragged the pill, as the offset of its top right corner from the full frame's
    /// (desktop coordinates): the pill follows the widget when the widget moves. None: on that corner.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pill: Option<(f64, f64)>,
}

impl Settings {
    fn from_value(v: Option<serde_json::Value>) -> Settings {
        v.and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
    }
}

/// The area that shows most of `r` (at least `min` logical pixels each way), the earlier one
/// (the primary screen first) on a tie.
fn most_of<'a>(r: &Rect, areas: &'a [Area], to: impl Fn(&Area) -> Rect, min: f64) -> Option<&'a Area> {
    areas
        .iter()
        .map(|a| (a, r.overlap(&to(a)), min * a.unit))
        .filter(|(_, (w, h), m)| *w >= *m && *h >= *m)
        .fold(None, |best: Option<(&Area, f64)>, (a, (w, h), _)| match best {
            Some((_, b)) if b >= w * h => best,
            _ => Some((a, w * h)),
        })
        .map(|(a, _)| a)
}

/// The remembered frame in desktop coordinates. One in the older format is taken to the screen
/// whose old space shows most of it (on Windows those spaces overlap with mixed scales: the
/// primary screen wins a tie) and scaled by that screen's unit; with no such screen it is kept
/// as it is (macOS: the old format already was points) and placed as one whose screen is gone.
pub fn saved_frame(settings: &Settings, areas: &[Area]) -> Option<Rect> {
    settings.bounds.or_else(|| {
        let old = settings.frame?;
        let area = most_of(&old, areas, |a| a.rect.scaled(1.0 / a.unit), f64::MIN_POSITIVE);
        Some(area.map_or(old, |a| old.scaled(a.unit)))
    })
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

/// Where the widget opens (desktop coordinates): the remembered frame on the screen that shows
/// most of it, sized within the limits (in that screen's logical pixels) and moved fully inside
/// its work area; otherwise (never placed, or its screen is gone) the top right of the first area
/// (the primary screen). No area known: the remembered frame as it is, or None (the system
/// places it).
pub fn placement(saved: Option<Rect>, areas: &[Area]) -> Option<Rect> {
    let size = |u: f64| {
        let (w, h) = saved.map(|r| (r.width, r.height)).unwrap_or((DEFAULT_SIZE.0 * u, DEFAULT_SIZE.1 * u));
        (clamp(w, MIN_SIZE.0 * u, MAX_SIZE.0 * u), clamp(h, MIN_SIZE.1 * u, MAX_SIZE.1 * u))
    };
    let on_screen = saved.and_then(|s| most_of(&s, areas, |a| a.rect, MIN_VISIBLE).map(|a| (*a, s)));
    let (area, x, y, (w, h)) = match (on_screen, areas.first()) {
        (Some((a, s)), _) => (a.rect, s.x, s.y, size(a.unit)),
        (None, Some(a)) => {
            let (w, h) = size(a.unit);
            (a.rect, a.rect.x + a.rect.width - w - MARGIN * a.unit, a.rect.y + MARGIN * a.unit, (w, h))
        }
        (None, None) => {
            let (w, h) = size(1.0);
            return saved.map(|s| Rect { x: s.x, y: s.y, width: w, height: h });
        }
    };
    let (w, h) = (w.min(area.width), h.min(area.height));
    Some(Rect { x: clamp(x, area.x, area.x + area.width - w), y: clamp(y, area.y, area.y + area.height - h), width: w, height: h })
}

/// Where the pill sits (desktop coordinates): its top right corner on the full frame's (`full`, as
/// `placement` gives it), moved by the offset the user dragged it to, sized in the logical pixels of
/// the screen it lands on and kept fully inside that screen's work area (the full frame's screen when
/// the offset would take it off every screen). No area known: unclamped, sized in logical pixels.
pub fn pill_placement(full: Rect, offset: Option<(f64, f64)>, areas: &[Area]) -> Rect {
    let home = most_of(&full, areas, |a| a.rect, MIN_VISIBLE).or(areas.first());
    let (dx, dy) = offset.unwrap_or((0.0, 0.0));
    let at =
        |u: f64| Rect { x: full.x + full.width + dx - PILL_SIZE.0 * u, y: full.y + dy, width: PILL_SIZE.0 * u, height: PILL_SIZE.1 * u };
    let Some(home) = home else { return at(1.0) };
    let guess = at(home.unit);
    let area = most_of(&guess, areas, |a| a.rect, MIN_VISIBLE.min(PILL_SIZE.1 / 2.0)).unwrap_or(home);
    let r = at(area.unit);
    let a = area.rect;
    let (w, h) = (r.width.min(a.width), r.height.min(a.height));
    Rect { x: clamp(r.x, a.x, a.x + a.width - w), y: clamp(r.y, a.y, a.y + a.height - h), width: w, height: h }
}

/// A frame (desktop coordinates, `unit` of its screen) is the pill's: under the full widget's
/// minimum height. Read from the frame itself, not from the setting: the system reports a resize
/// of ours after the setting changed (a restore moves the pill before it grows).
pub fn is_pill(frame: &Rect, unit: f64) -> bool {
    frame.height / unit < MIN_SIZE.1 - 1.0
}

/// The pill's offset from the full frame (see `Settings::pill`); None when it sits on the corner.
pub fn pill_offset(pill: &Rect, full: &Rect) -> Option<(f64, f64)> {
    let (dx, dy) = (pill.x + pill.width - (full.x + full.width), pill.y - full.y);
    (dx.abs() >= 1.0 || dy.abs() >= 1.0).then_some((dx, dy))
}

/// Pixels as tao reports them to desktop coordinates: on Windows they already are the
/// desktop's; elsewhere (macOS, Linux) tao's pixels are logical points times the scale (of the
/// screen, or of the window).
fn desktop(v: f64, scale: f64) -> f64 {
    if cfg!(windows) {
        v
    } else {
        v / scale
    }
}

/// The screens' work areas, the primary one first.
fn work_areas(app: &AppHandle) -> Vec<Area> {
    let area = |m: &tauri::Monitor| {
        let a = m.work_area();
        let s = m.scale_factor();
        Area {
            rect: Rect {
                x: desktop(f64::from(a.position.x), s),
                y: desktop(f64::from(a.position.y), s),
                width: desktop(f64::from(a.size.width), s),
                height: desktop(f64::from(a.size.height), s),
            },
            unit: unit(s),
        }
    };
    let primary = app.primary_monitor().ok().flatten().map(|m| area(&m));
    let others = app.available_monitors().unwrap_or_default().iter().map(area).filter(|a| Some(*a) != primary).collect::<Vec<_>>();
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

fn create(app: &AppHandle, origin: &Url, settings: &Settings) -> tauri::Result<WebviewWindow> {
    let url = origin.join("widget").map_err(tauri::Error::InvalidUrl)?;
    let areas = work_areas(app);
    let place = placement(saved_frame(settings, &areas), &areas);
    // macOS/Linux: desktop coordinates are logical, the builder takes them as they are. Windows:
    // pixels, the window is placed once built (still hidden), see below.
    let mac = !cfg!(windows);
    let (w, h) = place.filter(|_| mac).map(|r| (r.width, r.height)).unwrap_or(DEFAULT_SIZE);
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
        // A click on it while another app is in front acts at once (answer an alert). macOS
        // only, like visible_on_all_workspaces: on Windows any click on it acts at once anyway.
        .accept_first_mouse(true)
        .background_throttling(THROTTLING)
        .disable_drag_drop_handler();
    // Windows: no maximize (double click on the drag region, snap): a maximize would go through
    // tao's window flags, which take the natively shown widget for hidden (see `native`).
    #[cfg(windows)]
    let builder = builder.maximizable(false);
    let builder = match place {
        Some(r) if mac => builder.position(r.x, r.y),
        _ => builder,
    };
    let window = builder.build()?;
    if let (Some(r), false) = (place, mac) {
        put(&window, r);
    }
    #[cfg(windows)]
    {
        // ⌘W/Alt+F4 only hides it (lib.rs prevents the close; its window.hide() is tao's and a
        // no-op on the natively shown widget).
        let app = app.clone();
        window.on_window_event(move |e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close();
                if let Some(w) = widget(&app) {
                    let _ = hide_quietly(&w);
                }
            }
        });
    }
    Ok(window)
}

/// Moves and sizes the window to a frame in desktop coordinates. macOS/Linux: logical points as
/// they are. Windows: pixels, position first: a move onto a screen of another scale resizes the
/// window (DPI change), the size after it is then exact; the position again in case that resize
/// moved it. Outer position and inner size, as `remember_frame` reads them: with the undecorated
/// shadow on Windows tao counts its hidden borders both ways, so the frame doesn't drift. Neither
/// call activates the window there (SetWindowPos with SWP_NOACTIVATE, and no window flag changes:
/// tao only clears MAXIMIZED, never set on the widget, which is not maximizable).
fn put(w: &WebviewWindow, r: Rect) {
    if cfg!(windows) {
        let at = tauri::PhysicalPosition::new(r.x.round() as i32, r.y.round() as i32);
        let _ = w.set_position(at);
        let _ = w.set_size(tauri::PhysicalSize::new(r.width.round() as u32, r.height.round() as u32));
        let _ = w.set_position(at);
    } else {
        // Size first: the position set last is the one kept, whichever corner a resize holds.
        let _ = w.set_size(tauri::LogicalSize::new(r.width, r.height));
        let _ = w.set_position(tauri::LogicalPosition::new(r.x, r.y));
    }
}

/// The window as the full widget (the frame the user left it at, within the limits) or as the pill
/// (`pill_placement`, a fixed size: its minimum and maximum both the pill's). The limits change
/// first, in the order that lets the size through (down to the pill: the minimum first; back up: the
/// maximum first). Windows: tao's size limits are kept by the app (WM_GETMINMAXINFO) and changing
/// them resizes with SWP_NOACTIVATE, no window flag touched; resizable stays as it is there (a flag
/// change on the natively shown widget would make tao hide it, see `native`), the limits alone
/// keep the pill's size.
fn fit(app: &AppHandle, w: &WebviewWindow, minimized: bool) {
    let settings = load(app);
    let areas = work_areas(app);
    let full = placement(saved_frame(&settings, &areas), &areas);
    let limit = |(width, height): (f64, f64)| Some(tauri::Size::Logical(tauri::LogicalSize::new(width, height)));
    if minimized {
        let _ = w.set_min_size(limit(PILL_SIZE));
        let _ = w.set_max_size(limit(PILL_SIZE));
    } else {
        let _ = w.set_max_size(limit(MAX_SIZE));
        let _ = w.set_min_size(limit(MIN_SIZE));
    }
    #[cfg(not(windows))]
    let _ = w.set_resizable(!minimized);
    let frame = if minimized { full.map(|f| pill_placement(f, settings.pill, &areas)) } else { full };
    match frame {
        Some(r) => put(w, r),
        None if minimized => {
            let _ = w.set_size(tauri::LogicalSize::new(PILL_SIZE.0, PILL_SIZE.1));
        }
        None => {}
    }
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
                // Another profile: the same window on the new server, hidden until its page decides,
                // and full size: a page of an older server has no way out of the pill (the new one
                // minimises it again, the setting is kept).
                Some(w) => {
                    let _ = hide_quietly(&w);
                    fit(app, &w, false);
                    match origin.join("widget") {
                        Ok(url) if w.navigate(url.clone()).is_ok() => set_origin(Some(key)),
                        _ => set_origin(None),
                    }
                }
                None => match create(app, &origin, &settings) {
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

/// Moved or resized by the user: remembered in desktop coordinates for the next start (outer
/// position, inner size): the full frame, or the pill's offset from it while minimised (a frame of
/// the pill's size, `is_pill`; one while not minimised is a resize of ours on the way, ignored). `is_visible` is the system's (IsWindowVisible on Windows), right for
/// the natively shown widget too.
pub fn remember_frame(window: &tauri::Window) {
    let (Ok(pos), Ok(size), Ok(scale)) = (window.outer_position(), window.inner_size(), window.scale_factor()) else { return };
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let frame = Rect {
        x: desktop(f64::from(pos.x), scale),
        y: desktop(f64::from(pos.y), scale),
        width: desktop(f64::from(size.width), scale),
        height: desktop(f64::from(size.height), scale),
    };
    let app = window.app_handle();
    let settings = load(app);
    let next = if is_pill(&frame, unit(scale)) {
        let areas = work_areas(app);
        match placement(saved_frame(&settings, &areas), &areas) {
            Some(full) if settings.minimized => Settings { pill: pill_offset(&frame, &full), ..settings.clone() },
            _ => return,
        }
    } else {
        Settings { bounds: Some(frame), frame: None, ..settings.clone() }
    };
    if next != settings {
        let _ = save(app, &next);
    }
}

/// The window went away (destroyed by a reconcile, or by the system).
pub fn forget_window() {
    set_origin(None);
}

/// Shows the widget in front of every window, other apps' too (it floats), without taking the
/// keyboard: made unable to become the key window just for the show (macOS orders it front
/// without making it key), then able again, so a click on it focuses it as usual. Windows: see
/// `native`.
#[cfg(not(windows))]
fn show_quietly(w: &WebviewWindow) -> Result<(), String> {
    if w.is_focused().unwrap_or(false) {
        return w.show().map_err(fault);
    }
    let _ = w.set_focusable(false);
    let shown = w.show().map_err(fault);
    let _ = w.set_focusable(true);
    shown
}

#[cfg(not(windows))]
fn hide_quietly(w: &WebviewWindow) -> Result<(), String> {
    w.hide().map_err(fault)
}

#[cfg(windows)]
use native::{hide_quietly, show_quietly};

/// Windows: shown and hidden by the system's calls, never by tao's. tao's show is ShowWindow
/// (SW_SHOW), which activates the window (only the window's creation shows it without, and that
/// marker is cleared once built), and every later change of its flags on a visible window shows
/// it again the same way: so a focusable toggle around the show would take the keyboard. tao
/// keeps believing the widget hidden: nothing may change its flags afterwards (no
/// set_focusable, set_always_on_top, maximize), or tao hides it (SW_HIDE). Async variants: the
/// reconcile runs off the window's thread.
#[cfg(windows)]
mod native {
    use super::{fault, WebviewWindow};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindowAsync, HWND_TOPMOST, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_HIDE,
    };

    /// On top of the topmost band, shown, not activated (a click on it activates it as usual).
    pub fn show_quietly(w: &WebviewWindow) -> Result<(), String> {
        let hwnd = w.hwnd().map_err(fault)?.0;
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS;
        // SAFETY: a live window handle of this process; the call only reads its arguments.
        if unsafe { SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags) } == 0 {
            return Err(fault(std::io::Error::last_os_error()));
        }
        Ok(())
    }

    pub fn hide_quietly(w: &WebviewWindow) -> Result<(), String> {
        let hwnd = w.hwnd().map_err(fault)?.0;
        // SAFETY: as above. The result is the previous visibility, not an error.
        unsafe { ShowWindowAsync(hwnd, SW_HIDE) };
        Ok(())
    }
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
    /// Minimised to a pill (the page draws the pill and sends `widget_minimize` again at start).
    minimized: bool,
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
    let settings = load(&app);
    Ok(WidgetStatus { enabled: settings.enabled, open, minimized: settings.minimized })
}

/// Minimised to a pill (always on top, the same window, at the full frame's top right or where the
/// user dragged it) or back to the full widget where the user left it. Kept across restarts, written
/// at once (the user's choice, as `set_enabled`); the window is shaped after the setting is written,
/// so `remember_frame` reads the frames that follow as the pill's. Never activates the window.
#[tauri::command]
pub fn widget_minimize(app: AppHandle, webview: tauri::Webview, minimized: bool) -> Result<(), String> {
    crate::ensure_trusted(&app, &webview)?;
    let settings = load(&app);
    if settings.minimized != minimized {
        save(&app, &Settings { minimized, ..settings })?;
        app.store(STORE).map_err(fault)?.save().map_err(fault)?;
    }
    if let Some(w) = widget(&app) {
        fit(&app, &w, minimized);
    }
    Ok(())
}

/// A new alert: in front of every window, kept on top, the keyboard left where it is. No
/// bouncing icon, no sound: the page's alert is the signal.
#[tauri::command]
pub fn widget_attention(app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    crate::ensure_trusted(&app, &webview)?;
    let Some(w) = widget(&app) else { return Ok(()) };
    show_quietly(&w)?;
    // Windows: show_quietly already put it on top; tao's call must not touch its flags.
    #[cfg(not(windows))]
    w.set_always_on_top(true).map_err(fault)?;
    Ok(())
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
        Some(w) => hide_quietly(&w),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        is_pill, pill_offset, pill_placement, placement, saved_frame, Area, BackgroundThrottlingPolicy, Rect, Settings, DEFAULT_SIZE,
        MARGIN, MAX_SIZE, MIN_SIZE, PILL_SIZE, THROTTLING,
    };

    fn r(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect { x, y, width, height }
    }

    /// Screens of scale 1 (or macOS, where the desktop is in points).
    fn one(rects: &[Rect]) -> Vec<Area> {
        rects.iter().map(|&rect| Area { rect, unit: 1.0 }).collect()
    }

    /// Hidden, the page must still hear of a new alert: suspended (WebKit's default for a hidden
    /// window), it never called widget_attention and the widget never came forward.
    #[test]
    fn the_hidden_widget_s_page_is_never_suspended() {
        assert_eq!(THROTTLING, BackgroundThrottlingPolicy::Disabled);
    }

    #[test]
    fn settings_read_with_defaults() {
        assert_eq!(Settings::from_value(None), Settings::default());
        assert!(!Settings::default().enabled, "off until the user turns it on");
        let s = Settings::from_value(Some(serde_json::json!({ "enabled": true })));
        assert_eq!(s, Settings { enabled: true, ..Settings::default() });
        let s = Settings::from_value(Some(serde_json::json!({
            "enabled": false, "frame": { "x": 10.0, "y": 20.0, "width": 340.0, "height": 440.0 }, "later": 1
        })));
        assert_eq!(s.frame, Some(r(10.0, 20.0, 340.0, 440.0)));
        // Damaged: read as never set, not an error.
        assert_eq!(Settings::from_value(Some(serde_json::json!("on"))), Settings::default());
        assert_eq!(Settings::from_value(Some(serde_json::json!({ "enabled": "yes" }))), Settings::default());
        // Round trip, camelCase; the older frame is not written again.
        let s = Settings { enabled: true, frame: None, bounds: Some(r(1.0, 2.0, 3.0, 4.0)), minimized: true, pill: Some((-20.0, 300.0)) };
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["enabled"], true);
        assert_eq!(v["minimized"], true);
        assert!(v.get("frame").is_none());
        assert_eq!(Settings::from_value(Some(v)), s);
        // Before the pill: not minimised, the pill on the widget's corner.
        let s = Settings::from_value(Some(
            serde_json::json!({ "enabled": true, "bounds": { "x": 1.0, "y": 2.0, "width": 340.0, "height": 440.0 } }),
        ));
        assert!(!s.minimized);
        assert_eq!(s.pill, None);
        assert!(serde_json::to_value(&s).unwrap().get("pill").is_none());
    }

    #[test]
    fn the_pill_sits_at_the_widget_s_top_right() {
        let screen = one(&[r(0.0, 25.0, 1440.0, 875.0)]);
        let full = r(800.0, 100.0, 340.0, 440.0);
        assert_eq!(pill_placement(full, None, &screen), r(1140.0 - PILL_SIZE.0, 100.0, PILL_SIZE.0, PILL_SIZE.1));
        // Dragged elsewhere: the same offset from the widget's corner, wherever the widget is.
        let dragged = r(300.0, 700.0, PILL_SIZE.0, PILL_SIZE.1);
        let offset = pill_offset(&dragged, &full);
        assert_eq!(offset, Some((300.0 + PILL_SIZE.0 - 1140.0, 600.0)));
        assert_eq!(pill_placement(full, offset, &screen), dragged);
        let moved = r(700.0, 50.0, 340.0, 440.0);
        assert_eq!(pill_placement(moved, offset, &screen), r(200.0, 650.0, PILL_SIZE.0, PILL_SIZE.1));
        // On the corner again: no offset kept (under a unit counts as on it).
        let back = pill_placement(full, None, &screen);
        assert_eq!(pill_offset(&back, &full), None);
        assert_eq!(pill_offset(&r(back.x + 0.5, back.y, back.width, back.height), &full), None);
        // No screen known: where the corner says, in logical pixels.
        assert_eq!(pill_placement(full, None, &[]), r(1140.0 - PILL_SIZE.0, 100.0, PILL_SIZE.0, PILL_SIZE.1));
    }

    #[test]
    fn the_pill_stays_on_screen() {
        let screen = one(&[r(0.0, 25.0, 1440.0, 875.0)]);
        let full = r(800.0, 100.0, 340.0, 440.0);
        // An offset that now leads off every screen (the widget moved, or a screen went away):
        // kept inside the widget's screen.
        let off = pill_placement(full, Some((2000.0, 2000.0)), &screen);
        assert_eq!(off, r(1440.0 - PILL_SIZE.0, 900.0 - PILL_SIZE.1, PILL_SIZE.0, PILL_SIZE.1));
        let above = pill_placement(full, Some((-100.0, -500.0)), &screen);
        assert_eq!((above.x, above.y), (1040.0 - PILL_SIZE.0, 25.0));
        // Across two screens: inside the one showing most of it.
        let two = one(&[r(0.0, 0.0, 1000.0, 800.0), r(1000.0, 0.0, 1000.0, 800.0)]);
        let p = pill_placement(r(600.0, 100.0, 340.0, 440.0), Some((200.0, 0.0)), &two);
        assert_eq!(p, r(1000.0, 100.0, PILL_SIZE.0, PILL_SIZE.1));
    }

    #[test]
    fn a_dragged_pill_opens_where_it_was_left() {
        // The widget on the first screen, its pill dragged onto the second: what remember_frame keeps.
        let screens = one(&[r(0.0, 25.0, 1440.0, 875.0), r(1440.0, 0.0, 1920.0, 1080.0)]);
        let full = r(800.0, 100.0, 340.0, 440.0);
        let dragged = r(2500.0, 600.0, PILL_SIZE.0, PILL_SIZE.1);
        let kept = Settings { enabled: true, frame: None, bounds: Some(full), minimized: true, pill: pill_offset(&dragged, &full) };
        // The next start reads the store back and places the pill where the user put it.
        let read = Settings::from_value(Some(serde_json::to_value(&kept).unwrap()));
        assert_eq!(read, kept);
        let at = |areas: &[Area]| pill_placement(placement(saved_frame(&read, areas), areas).unwrap(), read.pill, areas);
        assert_eq!(at(&screens), dragged);
        // That screen gone: on the widget's screen, as near as it fits.
        assert_eq!(at(&screens[..1]), r(1440.0 - PILL_SIZE.0, 600.0, PILL_SIZE.0, PILL_SIZE.1));
    }

    #[test]
    fn mixed_scales_size_the_pill_in_its_screen_s_pixels() {
        let areas = mixed();
        // The widget on the 2x screen: the pill is twice as many pixels, at its corner.
        let full = r(4000.0, 600.0, 680.0, 880.0);
        assert_eq!(pill_placement(full, None, &areas), r(4680.0 - PILL_SIZE.0 * 2.0, 600.0, PILL_SIZE.0 * 2.0, PILL_SIZE.1 * 2.0));
        // Dragged onto the 1x primary: its own size there, its top right corner where it was left.
        let dragged = r(1000.0, 500.0, PILL_SIZE.0, PILL_SIZE.1);
        let offset = pill_offset(&dragged, &full);
        assert_eq!(pill_placement(full, offset, &areas), dragged);
    }

    #[test]
    fn a_frame_is_the_pill_s_by_its_size() {
        assert!(is_pill(&r(0.0, 0.0, PILL_SIZE.0, PILL_SIZE.1), 1.0));
        assert!(is_pill(&r(0.0, 0.0, PILL_SIZE.0 * 2.0, PILL_SIZE.1 * 2.0), 2.0));
        assert!(!is_pill(&r(0.0, 0.0, 340.0, 440.0), 1.0));
        assert!(!is_pill(&r(0.0, 0.0, MIN_SIZE.0, MIN_SIZE.1), 1.0), "the full widget at its smallest");
        assert!(!is_pill(&r(0.0, 0.0, MIN_SIZE.0 * 2.0, MIN_SIZE.1 * 2.0), 2.0));
        // In pixels on a 2x screen, the full widget's minimum height is not a pill.
        assert!(!is_pill(&r(0.0, 0.0, 600.0, 440.0), 2.0));
        assert!(is_pill(&r(0.0, 0.0, 600.0, 400.0), 2.0));
    }

    #[test]
    fn first_placement_is_the_primary_screens_top_right() {
        let screens = [r(0.0, 25.0, 1440.0, 875.0), r(1440.0, 0.0, 1920.0, 1080.0)];
        let p = placement(None, &one(&screens)).unwrap();
        assert_eq!(p, r(1440.0 - DEFAULT_SIZE.0 - MARGIN, 25.0 + MARGIN, DEFAULT_SIZE.0, DEFAULT_SIZE.1));
        assert_eq!(placement(None, &[]), None, "no screen known: the system places it");
    }

    #[test]
    fn a_remembered_frame_stays_where_it_was() {
        let screens = [r(0.0, 25.0, 1440.0, 875.0), r(1440.0, 0.0, 1920.0, 1080.0)];
        let on_second = r(2000.0, 300.0, 360.0, 500.0);
        assert_eq!(placement(Some(on_second), &one(&screens)), Some(on_second));
    }

    #[test]
    fn a_frame_half_off_screen_is_moved_inside() {
        let screen = [r(0.0, 25.0, 1440.0, 875.0)];
        assert_eq!(placement(Some(r(1300.0, 800.0, 340.0, 440.0)), &one(&screen)), Some(r(1100.0, 460.0, 340.0, 440.0)));
        assert_eq!(placement(Some(r(-200.0, 0.0, 340.0, 440.0)), &one(&screen)), Some(r(0.0, 25.0, 340.0, 440.0)));
        // Across two screens: kept on the one showing most of it.
        let two = [r(0.0, 0.0, 1000.0, 800.0), r(1000.0, 0.0, 1000.0, 800.0)];
        assert_eq!(placement(Some(r(900.0, 100.0, 340.0, 440.0)), &one(&two)), Some(r(1000.0, 100.0, 340.0, 440.0)));
    }

    #[test]
    fn a_frame_on_a_screen_now_gone_goes_back_to_the_primary() {
        let laptop = [r(0.0, 25.0, 1440.0, 875.0)];
        let was_on_external = r(2500.0, 200.0, 340.0, 440.0);
        let p = placement(Some(was_on_external), &one(&laptop)).unwrap();
        assert_eq!(p, r(1440.0 - 340.0 - MARGIN, 25.0 + MARGIN, 340.0, 440.0));
        // A sliver on screen (under the minimum) counts as gone.
        let sliver = r(1420.0, 100.0, 340.0, 440.0);
        assert_eq!(placement(Some(sliver), &one(&laptop)).unwrap().x, 1440.0 - 340.0 - MARGIN);
    }

    #[test]
    fn the_size_stays_within_limits_and_the_screen() {
        let screen = [r(0.0, 0.0, 1440.0, 900.0)];
        let tiny = placement(Some(r(100.0, 100.0, 50.0, 50.0)), &one(&screen)).unwrap();
        assert_eq!((tiny.width, tiny.height), MIN_SIZE);
        let huge = placement(Some(r(100.0, 100.0, 5000.0, 5000.0)), &one(&screen)).unwrap();
        assert_eq!((huge.width, huge.height), (MAX_SIZE.0, MAX_SIZE.1.min(900.0)));
        assert_eq!(huge.y, 0.0, "moved up to fit");
        let small_screen = [r(0.0, 0.0, 800.0, 200.0)];
        let p = placement(Some(r(10.0, 10.0, 340.0, 440.0)), &one(&small_screen)).unwrap();
        assert_eq!((p.width, p.height, p.y), (340.0, 200.0, 0.0));
    }

    #[test]
    fn without_screens_the_frame_is_kept_but_sized_within_limits() {
        assert_eq!(placement(Some(r(5.0, 6.0, 100.0, 2000.0)), &[]), Some(r(5.0, 6.0, MIN_SIZE.0, MAX_SIZE.1)));
    }
    /// Windows, mixed scales: the 1x primary (1920×1040 work area) and a 2x screen on its right
    /// (3840×2080 pixels), side by side in pixels.
    fn mixed() -> Vec<Area> {
        vec![Area { rect: r(0.0, 0.0, 1920.0, 1040.0), unit: 1.0 }, Area { rect: r(1920.0, 0.0, 3840.0, 2080.0), unit: 2.0 }]
    }

    #[test]
    fn mixed_scales_keep_and_clamp_the_frame_in_pixels() {
        let areas = mixed();
        // Left on the 2x screen: reopens there, as it was.
        let on_second = r(4000.0, 600.0, 680.0, 880.0);
        assert_eq!(placement(Some(on_second), &areas), Some(on_second));
        // Limits in that screen's logical pixels: 300×220 is 600×440 there.
        let small = placement(Some(r(4000.0, 600.0, 400.0, 300.0)), &areas).unwrap();
        assert_eq!((small.width, small.height), (MIN_SIZE.0 * 2.0, MIN_SIZE.1 * 2.0));
        // Across the edge, mostly on the 2x screen: moved fully onto it, in pixels.
        assert_eq!(placement(Some(r(1800.0, 100.0, 680.0, 880.0)), &areas), Some(r(1920.0, 100.0, 680.0, 880.0)));
        // Mostly on the 1x primary: moved inside it, the size kept within its limits.
        assert_eq!(placement(Some(r(1700.0, 100.0, 340.0, 440.0)), &areas), Some(r(1580.0, 100.0, 340.0, 440.0)));
        // Off the right edge of the 2x screen: moved back inside it, not onto the primary.
        assert_eq!(placement(Some(r(5500.0, 1900.0, 680.0, 880.0)), &areas), Some(r(5080.0, 1200.0, 680.0, 880.0)));
        // The minimum visible part counts in the screen's logical pixels: 60 px is 30 there, a
        // sliver: back to the primary's top right, sized within its limits.
        let sliver = r(5700.0, 100.0, 680.0, 880.0);
        assert_eq!(placement(Some(sliver), &areas), Some(r(1920.0 - MAX_SIZE.0 - MARGIN, MARGIN, MAX_SIZE.0, 880.0)));
    }

    #[test]
    fn first_placement_on_a_scaled_primary_is_in_its_pixels() {
        let areas = [Area { rect: r(0.0, 0.0, 3840.0, 2080.0), unit: 2.0 }];
        let p = placement(None, &areas).unwrap();
        assert_eq!(p, r(3840.0 - DEFAULT_SIZE.0 * 2.0 - MARGIN * 2.0, MARGIN * 2.0, DEFAULT_SIZE.0 * 2.0, DEFAULT_SIZE.1 * 2.0));
    }

    #[test]
    fn an_older_frame_is_read_into_desktop_coordinates() {
        let areas = mixed();
        // The 2x screen's old space was (960, 0, 1920, 1040): a frame left on its right half
        // (only there) is that screen's pixels times 2.
        let old = Settings { enabled: true, frame: Some(r(2400.0, 300.0, 340.0, 440.0)), ..Settings::default() };
        assert_eq!(saved_frame(&old, &areas), Some(r(4800.0, 600.0, 680.0, 880.0)));
        // Where the old spaces overlap the primary wins (unit 1: unchanged).
        let both = Settings { frame: Some(r(1000.0, 100.0, 340.0, 440.0)), ..old.clone() };
        assert_eq!(saved_frame(&both, &areas), Some(r(1000.0, 100.0, 340.0, 440.0)));
        // On no screen: kept, placement then treats its screen as gone.
        let gone = Settings { frame: Some(r(9000.0, 0.0, 340.0, 440.0)), ..old.clone() };
        assert_eq!(saved_frame(&gone, &areas), Some(r(9000.0, 0.0, 340.0, 440.0)));
        // The new format wins over the old one; none at all reads as never placed.
        let new = Settings { bounds: Some(r(1.0, 2.0, 600.0, 500.0)), ..old.clone() };
        assert_eq!(saved_frame(&new, &areas), Some(r(1.0, 2.0, 600.0, 500.0)));
        assert_eq!(saved_frame(&Settings::default(), &areas), None);
        // macOS-like (every unit 1): the old frame already was desktop coordinates.
        let mac = one(&[r(0.0, 25.0, 1440.0, 875.0)]);
        let f = Settings { frame: Some(r(100.0, 100.0, 340.0, 440.0)), ..old };
        assert_eq!(saved_frame(&f, &mac), Some(r(100.0, 100.0, 340.0, 440.0)));
    }
}
