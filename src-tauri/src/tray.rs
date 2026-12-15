//! Menu bar / tray: the running timers at a glance, and their controls. The page
//! pushes the timers (`set_tray_timers`, or the one-timer `set_tray_state` of older
//! pages); this side ticks the clock, so it stays right while the window is hidden.
//! Menu choices go back to the main window only, as `native-command` events, and run
//! the app's own mutations there; "Floating widget" turns the widget on or off (widget.rs).

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::i18n::tr;

/// The one timer older pages push (`set_tray_state`).
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayTimer {
    issue_key: String,
    summary: Option<String>,
    elapsed_seconds: f64,
    running: bool,
}

/// One timer of the list the page pushes (`set_tray_timers`), running or paused.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayLine {
    issue_key: String,
    connection_id: i64,
    /// Who or what: an agent and its project, or the issue's summary.
    label: Option<String>,
    elapsed_seconds: f64,
    running: bool,
}

impl From<TrayTimer> for TrayLine {
    fn from(t: TrayTimer) -> Self {
        TrayLine { issue_key: t.issue_key, connection_id: 0, label: t.summary, elapsed_seconds: t.elapsed_seconds, running: t.running }
    }
}

#[derive(Default)]
struct Inner {
    /// What the page reported last; [0] is the one the title and the toggle/stop act on.
    lines: Vec<TrayLine>,
    /// When it was reported (the clocks tick from there).
    at: Option<Instant>,
    /// The list the CURRENT menu was built from: a click resolves against what the user saw.
    menu: Vec<TrayLine>,
}

#[derive(Default)]
pub struct TrayState(Mutex<Inner>);

/// h:mm of a timer, ticking from when the page reported it.
pub(crate) fn clock(elapsed_seconds: f64, running: bool, since_report: Duration) -> String {
    let s = elapsed_seconds + if running { since_report.as_secs_f64() } else { 0.0 };
    let m = (s / 60.0).floor() as u64;
    format!("{}:{:02}", m / 60, m % 60)
}

/// The first timer's clock, and how many more run besides it.
fn title(lines: &[TrayLine], since_report: Duration) -> Option<String> {
    let first = lines.first()?;
    let c = clock(first.elapsed_seconds, first.running, since_report);
    let mut s = if first.running { c } else { format!("❚❚ {c}") };
    let more = lines.iter().skip(1).filter(|l| l.running).count();
    if more > 0 {
        s.push_str(&format!(" +{more}"));
    }
    Some(s)
}

/// "KEY · label" or "KEY". Both cut: a page's text, shown in a native menu.
fn describe(l: &TrayLine) -> String {
    let key: String = l.issue_key.chars().take(40).collect();
    match &l.label {
        Some(s) => format!("{key} · {}", s.chars().take(40).collect::<String>()),
        None => key,
    }
}

fn menu(app: &AppHandle, lines: &[TrayLine]) -> tauri::Result<Menu<tauri::Wry>> {
    let status = lines.first().map(describe).unwrap_or_else(|| tr("tray.none").into());
    let has = !lines.is_empty();
    let running = lines.first().is_some_and(|l| l.running);
    let menu = Menu::new(app)?;
    menu.append(&MenuItem::with_id(app, "tray-status", status, false, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(
        app,
        "tray-toggle",
        if running { tr("tray.pause") } else { tr("tray.resume") },
        has,
        Some("Alt+Shift+P"),
    )?)?;
    menu.append(&MenuItem::with_id(app, "tray-stop", tr("tray.stop"), has, None::<&str>)?)?;
    if lines.len() >= 2 {
        for (n, l) in lines.iter().enumerate().filter(|(_, l)| l.running) {
            let pause = MenuItem::with_id(app, format!("tray-timer-{n}-pause"), tr("tray.pause"), true, None::<&str>)?;
            let stop = MenuItem::with_id(app, format!("tray-timer-{n}-stop"), tr("tray.stop"), true, None::<&str>)?;
            menu.append(&Submenu::with_id_and_items(app, format!("tray-timer-{n}"), describe(l), true, &[&pause, &stop])?)?;
        }
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "tray-quick-start", tr("tray.quick_start"), true, Some("Alt+Shift+T"))?)?;
    menu.append(&MenuItem::with_id(app, "tray-show", tr("tray.show"), true, Some("Alt+Shift+J"))?)?;
    let widget_on = crate::widget::load(app).enabled;
    menu.append(&CheckMenuItem::with_id(app, "tray-widget", tr("tray.widget"), true, widget_on, None::<&str>)?)?;
    menu.append(&crate::server_submenu(app, "tray-")?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "tray-quit", tr("tray.quit"), true, None::<&str>)?)?;
    Ok(menu)
}

fn refresh(app: &AppHandle, rebuild_menu: bool) {
    let Some(tray) = app.tray_by_id("main") else { return };
    let state = app.state::<TrayState>();
    let (lines, since) = match state.0.lock() {
        Ok(g) => (g.lines.clone(), g.at.map(|a| a.elapsed()).unwrap_or_default()),
        Err(_) => (Vec::new(), Duration::ZERO),
    };
    let _ = tray.set_title(title(&lines, since));
    let _ = tray.set_tooltip(Some(match lines.first() {
        Some(l) => format!("inkledger — {}", l.issue_key.chars().take(40).collect::<String>()),
        None => "inkledger".into(),
    }));
    if rebuild_menu {
        if let Ok(m) = menu(app, &lines) {
            let _ = tray.set_menu(Some(m));
            if let Ok(mut g) = state.0.lock() {
                g.menu = lines;
            }
        }
    }
}

/// Show and focus the main window.
pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// A command for the page (it owns the timers' logic). Main window only: no other
/// window (a future widget) listens to `native-command`. The plain string stays: old pages
/// compare `cmd === "toggle"`.
pub fn command(app: &AppHandle, name: &str) {
    if matches!(name, "stop" | "quick-start") {
        show_main(app);
    }
    let _ = app.emit_to("main", "native-command", name);
}

#[derive(Debug, PartialEq)]
enum TimerAction {
    Pause,
    Stop,
}

impl TimerAction {
    fn name(&self) -> &'static str {
        match self {
            TimerAction::Pause => "pause",
            TimerAction::Stop => "stop",
        }
    }
}

/// `timer-<n>-pause|stop` (after the "tray-" strip): the timer's index in the menu's list.
fn timer_item(id: &str) -> Option<(usize, TimerAction)> {
    let (n, action) = id.strip_prefix("timer-")?.split_once('-')?;
    let action = match action {
        "pause" => TimerAction::Pause,
        "stop" => TimerAction::Stop,
        _ => return None,
    };
    Some((n.parse().ok()?, action))
}

/// What a per-timer item tells the page.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TimerCommand {
    cmd: &'static str,
    issue_key: String,
    connection_id: i64,
}

/// A per-timer item: resolved against the list the menu was built from, not a newer push.
fn timer_command(app: &AppHandle, id: &str) {
    let Some((n, action)) = timer_item(id) else { return };
    let line = app.state::<TrayState>().0.lock().ok().and_then(|g| g.menu.get(n).cloned());
    let Some(line) = line else { return };
    if action == TimerAction::Stop {
        show_main(app);
    }
    let payload = TimerCommand { cmd: action.name(), issue_key: line.issue_key, connection_id: line.connection_id };
    let _ = app.emit_to("main", "native-command", payload);
}

/// A tray menu choice, from its id without the "tray-" prefix.
#[derive(Debug, PartialEq)]
enum Choice<'a> {
    Show,
    Quit,
    /// toggle, stop, quick-start: for the page.
    Command(&'a str),
    /// timer-<n>-pause|stop.
    Timer(&'a str),
    /// The "Floating widget" check item.
    Widget,
    /// Anything else: the "Server" submenu's (or nothing).
    Server(&'a str),
}

fn choice(id: &str) -> Choice<'_> {
    match id {
        "show" => Choice::Show,
        "quit" => Choice::Quit,
        "toggle" | "stop" | "quick-start" => Choice::Command(id),
        "widget" => Choice::Widget,
        id if id.starts_with("timer-") => Choice::Timer(id),
        id => Choice::Server(id),
    }
}

/// Rebuild the menu (profiles changed, the widget turned on or off).
pub fn rebuild(app: &AppHandle) {
    refresh(app, true);
}

/// The menu shows each timer's key, label and whether it runs, in order: only those make it
/// worth rebuilding (the page reports the same list at every refresh; the title ticks by itself).
fn menu_changed(before: &[TrayLine], after: &[TrayLine]) -> bool {
    before.len() != after.len()
        || before
            .iter()
            .zip(after)
            .any(|(a, b)| a.issue_key != b.issue_key || a.connection_id != b.connection_id || a.label != b.label || a.running != b.running)
}

fn store(app: &AppHandle, state: &State<TrayState>, lines: Vec<TrayLine>) {
    let mut changed = true;
    if let Ok(mut g) = state.0.lock() {
        changed = menu_changed(&g.menu, &lines);
        g.lines = lines;
        g.at = Some(Instant::now());
    }
    refresh(app, changed);
}

/// Older pages: one timer. It is a list of one, so the list is cleared of any other.
#[tauri::command]
pub fn set_tray_state(app: AppHandle, state: State<TrayState>, timer: Option<TrayTimer>) {
    store(&app, &state, timer.map(TrayLine::from).into_iter().collect());
}

/// The timers, ordered by the page: [0] is the one the title shows and the toggle/stop act on.
#[tauri::command]
pub fn set_tray_timers(app: AppHandle, state: State<TrayState>, timers: Vec<TrayLine>) {
    store(&app, &state, timers);
}

pub fn create(app: &AppHandle) -> tauri::Result<TrayIcon> {
    let icon = Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    let tray = TrayIconBuilder::with_id("main")
        .icon(icon)
        .icon_as_template(true)
        .tooltip("inkledger")
        .menu(&menu(app, &[])?)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| {
            // Only this menu's items: app-menu events may reach here too.
            let Some(id) = event.id().as_ref().strip_prefix("tray-") else { return };
            match choice(id) {
                Choice::Show => show_main(app),
                Choice::Quit => app.exit(0),
                Choice::Command(c) => command(app, c),
                Choice::Timer(t) => timer_command(app, t),
                Choice::Widget => crate::widget::toggle(app),
                Choice::Server(s) => {
                    crate::on_server_menu(app, s);
                }
            }
        })
        .build(app)?;
    // The clock ticks here, minute precision is enough.
    let handle = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(15));
        refresh(&handle, false);
    });
    Ok(tray)
}

#[cfg(test)]
mod tests {
    use super::{choice, clock, menu_changed, timer_item, title, Choice, TimerAction, TrayLine};
    use std::time::Duration;

    fn line(key: &str, running: bool, elapsed: f64) -> TrayLine {
        TrayLine { issue_key: key.into(), connection_id: 1, label: Some("Fix".into()), elapsed_seconds: elapsed, running }
    }

    #[test]
    fn the_menu_is_rebuilt_only_when_what_it_shows_changes() {
        let one = |k, r, e| vec![line(k, r, e)];
        assert!(!menu_changed(&one("APP-1", true, 10.0), &one("APP-1", true, 70.0)));
        assert!(menu_changed(&one("APP-1", true, 10.0), &one("APP-1", false, 10.0)));
        assert!(menu_changed(&one("APP-1", true, 10.0), &one("APP-2", true, 10.0)));
        assert!(menu_changed(&[], &one("APP-1", true, 0.0)));
        assert!(!menu_changed(&[], &[]));
    }

    #[test]
    fn menu_changed_sees_lists() {
        let a = vec![line("APP-1", true, 10.0), line("APP-2", true, 5.0)];
        assert!(!menu_changed(&a, &[line("APP-1", true, 99.0), line("APP-2", true, 50.0)]));
        assert!(menu_changed(&a, &[line("APP-2", true, 5.0), line("APP-1", true, 10.0)]), "order");
        assert!(menu_changed(&a, &a[..1]), "count");
        assert!(menu_changed(&a, &[line("APP-1", true, 10.0), line("APP-2", false, 5.0)]), "running");
        let mut other = a.clone();
        other[1].label = None;
        assert!(menu_changed(&a, &other), "label");
        other = a.clone();
        other[1].connection_id = 2;
        assert!(menu_changed(&a, &other), "connection");
    }

    #[test]
    fn clock_ticks_only_while_running() {
        assert_eq!(clock(3_725.0, false, Duration::from_secs(600)), "1:02");
        assert_eq!(clock(3_725.0, true, Duration::from_secs(600)), "1:12");
        assert_eq!(clock(59.0, true, Duration::ZERO), "0:00");
    }

    #[test]
    fn title_counts_the_other_running_timers() {
        let z = Duration::ZERO;
        assert_eq!(title(&[], z), None);
        assert_eq!(title(&[line("A", true, 3_725.0)], z).as_deref(), Some("1:02"));
        assert_eq!(title(&[line("A", false, 3_725.0)], z).as_deref(), Some("❚❚ 1:02"));
        let l = [line("A", true, 60.0), line("B", true, 0.0), line("C", false, 0.0), line("D", true, 0.0)];
        assert_eq!(title(&l, z).as_deref(), Some("0:01 +2"));
        let l = [line("A", false, 60.0), line("B", true, 0.0)];
        assert_eq!(title(&l, z).as_deref(), Some("❚❚ 0:01 +1"));
        assert_eq!(title(&[line("A", true, 0.0), line("B", false, 0.0)], z).as_deref(), Some("0:00"));
    }

    #[test]
    fn menu_ids_reach_their_handler() {
        assert_eq!(choice("show"), Choice::Show);
        assert_eq!(choice("quit"), Choice::Quit);
        assert_eq!(choice("toggle"), Choice::Command("toggle"));
        assert_eq!(choice("quick-start"), Choice::Command("quick-start"));
        assert_eq!(choice("widget"), Choice::Widget);
        assert_eq!(choice("timer-2-stop"), Choice::Timer("timer-2-stop"));
        // The Server submenu's items are not taken by any other branch.
        assert_eq!(choice("profile:http://localhost:3000"), Choice::Server("profile:http://localhost:3000"));
        assert_eq!(choice("change-server"), Choice::Server("change-server"));
        assert_eq!(choice("widget-x"), Choice::Server("widget-x"));
    }

    #[test]
    fn timer_items_parse() {
        assert_eq!(timer_item("timer-0-pause"), Some((0, TimerAction::Pause)));
        assert_eq!(timer_item("timer-12-stop"), Some((12, TimerAction::Stop)));
        for bad in ["timer-x-stop", "timer-1-resume", "timer-1", "timer--stop", "timer-1-pause-x", "toggle", "timer-"] {
            assert_eq!(timer_item(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_line_reads_camel_case_json() {
        let l: TrayLine = serde_json::from_str(
            r#"{"issueKey":"APP-1","connectionId":7,"label":"Claude Code · inkledger","elapsedSeconds":12.5,"running":true}"#,
        )
        .unwrap();
        assert_eq!(l.issue_key, "APP-1");
        assert_eq!(l.connection_id, 7);
        assert_eq!(l.label.as_deref(), Some("Claude Code · inkledger"));
        let no_label: TrayLine = serde_json::from_str(r#"{"issueKey":"A","connectionId":1,"elapsedSeconds":0,"running":false}"#).unwrap();
        assert_eq!(no_label.label, None);
    }
}
