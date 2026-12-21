// My work vs. Claude's on an issue tracked from Claude Code (docs/work/agent-activity.md,
// contracts/agentActivity.ts). While a session tracks an issue, the MCP process samples every
// SAMPLE seconds whose turn it is (the inkledger plugin's hooks append events to
// "<session>.ev" in the activity folder), whether the user is at the keyboard (system idle) and
// which app is in front: only its id (bundle id / executable name), never a window title, a URL
// or a key. Each sample lands in a bucket; consecutive samples of a bucket make a segment, sent
// with the heartbeat and kept until the server acks it. Nothing here is written anywhere else.
use std::collections::BTreeMap;
use std::path::Path;

/// How often a session is sampled.
pub const SAMPLE_SECS: u64 = 5;
/// A tick never adds more than this (the computer slept, the thread was held up).
const MAX_TICK_MS: u64 = 10_000;
/// System idle under this: the user is active (contracts/agentActivity.ts ACTIVE_IDLE_SECONDS).
const ACTIVE_IDLE_SECS: u64 = 120;
/// Claude's turn with no event for this long: not known any more (a missed Stop, an old Claude Code).
const CLAUDE_STALE_SECS: u64 = 10 * 60;
/// Segments the server never acked are dropped past this (contracts/agentActivity.ts maxAgeMs).
const KEEP_MS: u64 = 48 * 3_600_000;
/// The events file is emptied once read past this.
const EV_MAX_BYTES: u64 = 64 * 1024;
/// At most this many apps are remembered (and sent).
const APPS_MAX: usize = 30;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Claude,
    You,
    Unknown,
    /// The session ended (SessionEnd): no more samples.
    Ended,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Front {
    /// The session's own app: its terminal or IDE.
    Session,
    Testing,
    Other,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Bucket {
    You,
    Following,
    Testing,
    Waiting,
    Elsewhere,
    Idle,
    Unknown,
}

impl Bucket {
    pub fn as_str(self) -> &'static str {
        match self {
            Bucket::You => "you",
            Bucket::Following => "following",
            Bucket::Testing => "testing",
            Bucket::Waiting => "waiting",
            Bucket::Elsewhere => "elsewhere",
            Bucket::Idle => "idle",
            Bucket::Unknown => "unknown",
        }
    }
}

/// The bucket of a sample (the same rules, in the same order, as contracts/agentActivity.ts
/// classifyAgentSample); none once the session ended.
pub fn classify(phase: Phase, idle_secs: u64, front: Front) -> Option<Bucket> {
    if phase == Phase::Ended {
        return None;
    }
    if idle_secs >= ACTIVE_IDLE_SECS {
        return Some(if phase == Phase::Claude { Bucket::Waiting } else { Bucket::Idle });
    }
    Some(match front {
        Front::Session => match phase {
            Phase::Claude => Bucket::Following,
            Phase::You => Bucket::You,
            _ => Bucket::Unknown,
        },
        Front::Testing => Bucket::Testing,
        Front::Other => Bucket::Elsewhere,
        Front::Unknown => Bucket::Unknown,
    })
}

/// The phase an event starts (the hooks' names, plugin hooks/activity.sh); none for one not known.
fn phase_after(event: &str) -> Option<Phase> {
    match event {
        "prompt" | "pre" | "post" | "fail" | "denied" => Some(Phase::Claude),
        "stop" | "interrupt" | "permission" | "idle" | "elicitation" => Some(Phase::You),
        "end" => Some(Phase::Ended),
        _ => None,
    }
}

/// The events of an events file: "<epoch seconds> <event>" lines, the bad ones left out.
pub fn parse_events(text: &str) -> Vec<(u64, Phase)> {
    text.lines()
        .filter_map(|l| {
            let (at, ev) = l.trim().split_once(' ')?;
            Some((at.parse::<u64>().ok()?, phase_after(ev.trim())?))
        })
        .collect()
}

/// The phase at `now` (epoch seconds) after the last event (by its time, then by file order).
pub fn phase_at(last: Option<(u64, Phase)>, now: u64) -> Phase {
    match last {
        None => Phase::Unknown,
        Some((at, Phase::Claude)) if now.saturating_sub(at) > CLAUDE_STALE_SECS => Phase::Unknown,
        Some((_, p)) => p,
    }
}

/// The latest of two events (a later time wins; at the same second the one read last).
fn latest(a: Option<(u64, Phase)>, b: (u64, Phase)) -> Option<(u64, Phase)> {
    match a {
        Some(x) if x.0 > b.0 => Some(x),
        _ => Some(b),
    }
}

/// A stretch of one bucket (epoch ms).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Segment {
    pub seq: u32,
    pub from: u64,
    pub to: u64,
    pub bucket: Bucket,
    /// Sent once: never grown after (the server keeps a seq once).
    pub sent: bool,
}

/// What is measured of a session.
#[derive(Debug, Default)]
pub struct Session {
    /// How far its events file was read.
    offset: u64,
    last_event: Option<(u64, Phase)>,
    last_tick: Option<u64>,
    next_seq: u32,
    pub segments: Vec<Segment>,
}

impl Session {
    /// New events from the session's file (read from where it stopped; a shorter file starts over).
    pub fn read_events(&mut self, path: &Path) {
        self.read_events_then(path, || {});
    }

    /// read_events, calling `read` once the file is read (tests: a hook writing at that moment).
    fn read_events_then(&mut self, path: &Path, read: impl FnOnce()) {
        use std::io::{Read, Seek, SeekFrom};
        let Ok(mut f) = std::fs::OpenOptions::new().read(true).write(true).open(path) else { return };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        if len < self.offset {
            self.offset = 0;
        }
        if f.seek(SeekFrom::Start(self.offset)).is_err() {
            return;
        }
        let mut text = String::new();
        if f.read_to_string(&mut text).is_err() {
            return;
        }
        read();
        // Only whole lines: a line being written is read next time.
        let whole = text.rfind('\n').map_or(0, |i| i + 1);
        for e in parse_events(&text[..whole]) {
            self.last_event = latest(self.last_event, e);
        }
        self.offset += whole as u64;
        // Emptied only if nothing was written since: the hooks append at any time.
        let all_read = f.metadata().is_ok_and(|m| m.len() == self.offset);
        if self.offset > EV_MAX_BYTES && all_read && f.set_len(0).is_ok() {
            self.offset = 0;
        }
    }

    /// The session's phase at `now_ms`.
    pub fn phase(&self, now_ms: u64) -> Phase {
        phase_at(self.last_event, now_ms / 1000)
    }

    /// Measuring turned off: what was measured and not sent goes, and the next sample counts
    /// nothing before it. The numbering goes on: the server keeps the seqs it took, and a new
    /// stretch under an old seq would be taken as already had.
    pub fn forget(&mut self) {
        self.segments.clear();
        self.last_tick = None;
    }

    /// One sample at `now_ms`: the time since the last one (at most MAX_TICK_MS) goes to `bucket`
    /// (none: the time is not counted, as for the first sample).
    pub fn tick(&mut self, now_ms: u64, bucket: Option<Bucket>) {
        let since = self.last_tick.replace(now_ms);
        let (Some(since), Some(bucket)) = (since, bucket) else { return };
        if now_ms <= since {
            return;
        }
        let from = now_ms - (now_ms - since).min(MAX_TICK_MS);
        match self.segments.last_mut() {
            Some(s) if !s.sent && s.bucket == bucket && s.to == from => s.to = now_ms,
            _ => {
                self.segments.push(Segment { seq: self.next_seq, from, to: now_ms, bucket, sent: false });
                self.next_seq += 1;
            }
        }
    }

    /// The segments to send (marked sent: a new sample starts a new one), the old ones dropped first.
    pub fn take_to_send(&mut self, now_ms: u64) -> Vec<Segment> {
        self.segments.retain(|s| now_ms.saturating_sub(s.to) < KEEP_MS);
        for s in &mut self.segments {
            s.sent = true;
        }
        self.segments.clone()
    }

    /// The server took everything up to `up_to`.
    pub fn acked(&mut self, up_to: i64) {
        self.segments.retain(|s| i64::from(s.seq) > up_to);
    }
}

/// The apps seen in front while active: by id, their name, newest last; at most APPS_MAX.
#[derive(Debug, Default)]
pub struct Apps {
    seen: Vec<(String, String)>,
    pub changed: bool,
}

impl Apps {
    pub fn saw(&mut self, id: &str, name: &str) {
        if self.seen.last().is_some_and(|(i, _)| i == id) {
            return;
        }
        let known = self.seen.iter().position(|(i, _)| i == id);
        if let Some(at) = known {
            let e = self.seen.remove(at);
            self.seen.push(e);
        } else {
            self.seen.push((id.to_string(), name.to_string()));
            if self.seen.len() > APPS_MAX {
                self.seen.remove(0);
            }
            self.changed = true;
        }
    }

    pub fn list(&self) -> Vec<(String, String)> {
        self.seen.clone()
    }
}

/// The app in front: its process id, its id (bundle id, or executable name) and its name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FrontApp {
    pub pid: u32,
    pub id: String,
    pub name: String,
}

/// Terminals and IDEs Claude Code runs in: when the process chain doesn't reach the app it runs
/// in (iTerm2's process server, a terminal multiplexer), one of these in front counts as the session's.
const SESSION_APPS: &[&str] = &[
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "com.microsoft.VSCode",
    "com.microsoft.VSCodeInsiders",
    "com.todesktop.230313mzl4w4u92",
    "dev.zed.Zed",
    "dev.warp.Warp-Stable",
    "com.mitchellh.ghostty",
    "net.kovidgoyal.kitty",
    "org.alacritty",
    "com.github.wez.wezterm",
    "WindowsTerminal.exe",
    "Code.exe",
    "Cursor.exe",
    "wezterm-gui.exe",
    "alacritty.exe",
];

fn is_session_app(id: &str) -> bool {
    SESSION_APPS.contains(&id)
        || id.starts_with("com.jetbrains.")
        || (id.ends_with("64.exe")
            && ["idea", "pycharm", "webstorm", "rider", "goland", "clion", "phpstorm", "rustrover"].iter().any(|p| id.starts_with(p)))
}

/// Which app is in front, as the session sees it. `ancestors`: the processes above this one;
/// `reached_app`: whether one of them is a windowed app (else the chain is broken and the known
/// terminals and IDEs stand in).
pub fn front_of(app: Option<&FrontApp>, ancestors: &[u32], reached_app: bool, testing: &[String]) -> Front {
    let Some(a) = app else { return Front::Unknown };
    if ancestors.contains(&a.pid) || (!reached_app && is_session_app(&a.id)) {
        return Front::Session;
    }
    if testing.iter().any(|t| t == &a.id) {
        return Front::Testing;
    }
    Front::Other
}

/// Seconds since the last keyboard or mouse input (none when the system doesn't say).
pub fn idle_secs() -> Option<u64> {
    user_idle::UserIdle::get_time().ok().map(|i| i.as_seconds())
}

/// This process's ancestors (parent first), as far as they go.
pub fn ancestors() -> Vec<u32> {
    let parents = parent_map();
    let mut out = Vec::new();
    let mut at = std::process::id();
    while let Some(&p) = parents.get(&at) {
        if p == 0 || p == 1 || out.contains(&p) || out.len() > 64 {
            break;
        }
        out.push(p);
        at = p;
    }
    out
}

#[cfg(target_os = "macos")]
fn parent_map() -> BTreeMap<u32, u32> {
    // Once per process: ps is the simplest reader of every process's parent.
    let out = std::process::Command::new("/bin/ps").args(["-A", "-o", "pid=,ppid="]).output();
    let text = out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    text.lines()
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            Some((it.next()?.parse().ok()?, it.next()?.parse().ok()?))
        })
        .collect()
}

/// Whether a process is a windowed app (has a bundle id): the chain reached the app Claude Code runs in.
#[cfg(target_os = "macos")]
pub fn is_app(pid: u32) -> bool {
    app_info(pid).is_some()
}

#[cfg(target_os = "macos")]
fn app_info(pid: u32) -> Option<(String, String)> {
    use objc2_app_kit::NSRunningApplication;
    let pid = i32::try_from(pid).ok()?;
    let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)?;
    let id = app.bundleIdentifier()?.to_string();
    let name = app.localizedName().map(|n| n.to_string()).unwrap_or_default();
    Some((id, name))
}

/// The app in front: the owner of the frontmost normal window (CGWindowList: no permission needed,
/// no run loop, only the owner's process id is read), then its bundle id and name.
#[cfg(target_os = "macos")]
pub fn front_app() -> Option<FrontApp> {
    let pid = mac::front_pid()?;
    let (id, name) = app_info(pid)?;
    Some(FrontApp { pid, id, name })
}

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::c_void;
    type CfRef = *const c_void;
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CfRef;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(a: CfRef) -> isize;
        fn CFArrayGetValueAtIndex(a: CfRef, i: isize) -> CfRef;
        fn CFDictionaryGetValue(d: CfRef, k: CfRef) -> CfRef;
        fn CFNumberGetValue(n: CfRef, kind: isize, out: *mut c_void) -> bool;
        fn CFRelease(x: CfRef);
        fn CFStringCreateWithCString(alloc: CfRef, s: *const std::ffi::c_char, encoding: u32) -> CfRef;
    }
    const ON_SCREEN_ONLY: u32 = 1;
    const EXCLUDE_DESKTOP: u32 = 16;
    const SINT32: isize = 3;
    const UTF8: u32 = 0x0800_0100;

    fn key(s: &std::ffi::CStr) -> CfRef {
        // SAFETY: a NUL-terminated string; the result is released by the caller.
        unsafe { CFStringCreateWithCString(std::ptr::null(), s.as_ptr(), UTF8) }
    }

    fn int(d: CfRef, k: CfRef) -> Option<i32> {
        let mut v: i32 = 0;
        // SAFETY: `d` is a window dictionary of the list; a missing key gives null, checked.
        let n = unsafe { CFDictionaryGetValue(d, k) };
        // SAFETY: `n` is a CFNumber of the dictionary; `v` is an i32 (kCFNumberSInt32Type).
        (!n.is_null() && unsafe { CFNumberGetValue(n, SINT32, (&raw mut v).cast()) }).then_some(v)
    }

    /// The process owning the frontmost window at the normal layer (0): windows come front to back.
    pub fn front_pid() -> Option<u32> {
        // SAFETY: CoreGraphics returns an owned CFArray (or null), released below.
        let list = unsafe { CGWindowListCopyWindowInfo(ON_SCREEN_ONLY | EXCLUDE_DESKTOP, 0) };
        if list.is_null() {
            return None;
        }
        let (layer, owner) = (key(c"kCGWindowLayer"), key(c"kCGWindowOwnerPID"));
        let mut pid = None;
        // SAFETY: indices within the array's count; the dictionaries are owned by the array.
        for i in 0..unsafe { CFArrayGetCount(list) } {
            let d = unsafe { CFArrayGetValueAtIndex(list, i) };
            if int(d, layer) == Some(0) {
                pid = int(d, owner).and_then(|p| u32::try_from(p).ok());
                break;
            }
        }
        // SAFETY: each made or copied above, released once.
        unsafe {
            CFRelease(layer);
            CFRelease(owner);
            CFRelease(list);
        }
        pid
    }
}

#[cfg(windows)]
fn parent_map() -> BTreeMap<u32, u32> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    let mut out = BTreeMap::new();
    // SAFETY: a snapshot handle checked and closed; the entry's size set before use.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = u32::try_from(std::mem::size_of::<PROCESSENTRY32W>()).unwrap_or(0);
        let mut ok = Process32FirstW(snap, &mut e) != 0;
        while ok {
            out.insert(e.th32ProcessID, e.th32ParentProcessID);
            ok = Process32NextW(snap, &mut e) != 0;
        }
        CloseHandle(snap);
    }
    out
}

/// The executable's file name of a process ("Code.exe"), if it can be read.
#[cfg(windows)]
fn exe_name(pid: u32) -> Option<String> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: a process handle checked and closed; the buffer's length passed in and read back.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return None;
        }
        let mut buf = [0u16; 1024];
        let mut len = u32::try_from(buf.len()).unwrap_or(0);
        let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) != 0;
        CloseHandle(h);
        if !ok {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        path.rsplit(['\\', '/']).next().map(str::to_string)
    }
}

#[cfg(windows)]
pub fn is_app(pid: u32) -> bool {
    exe_name(pid).is_some_and(|n| is_session_app(&n))
}

#[cfg(windows)]
pub fn front_app() -> Option<FrontApp> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    let mut pid = 0u32;
    // SAFETY: the foreground window (or null, checked); the pid written into `pid`.
    unsafe {
        let w = GetForegroundWindow();
        if w.is_null() {
            return None;
        }
        GetWindowThreadProcessId(w, &mut pid);
    }
    if pid == 0 {
        return None;
    }
    let id = exe_name(pid)?;
    Some(FrontApp { pid, name: id.trim_end_matches(".exe").to_string(), id })
}

#[cfg(not(any(target_os = "macos", windows)))]
fn parent_map() -> BTreeMap<u32, u32> {
    BTreeMap::new()
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn is_app(_pid: u32) -> bool {
    false
}

/// Not known here (Linux: no portable way): every active sample is "unknown".
#[cfg(not(any(target_os = "macos", windows)))]
pub fn front_app() -> Option<FrontApp> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_as_the_contract_does() {
        // contracts/agentActivity.test.ts, the same rows.
        assert_eq!(classify(Phase::Claude, 300, Front::Session), Some(Bucket::Waiting));
        assert_eq!(classify(Phase::You, 300, Front::Other), Some(Bucket::Idle));
        assert_eq!(classify(Phase::Unknown, 300, Front::Unknown), Some(Bucket::Idle));
        assert_eq!(classify(Phase::Claude, 5, Front::Session), Some(Bucket::Following));
        assert_eq!(classify(Phase::You, 5, Front::Session), Some(Bucket::You));
        assert_eq!(classify(Phase::Unknown, 5, Front::Session), Some(Bucket::Unknown));
        assert_eq!(classify(Phase::Claude, 5, Front::Testing), Some(Bucket::Testing));
        assert_eq!(classify(Phase::You, 5, Front::Other), Some(Bucket::Elsewhere));
        assert_eq!(classify(Phase::You, 5, Front::Unknown), Some(Bucket::Unknown));
        assert_eq!(classify(Phase::You, 119, Front::Session), Some(Bucket::You));
        assert_eq!(classify(Phase::You, 120, Front::Session), Some(Bucket::Idle));
        assert_eq!(classify(Phase::Ended, 5, Front::Session), None);
    }

    #[test]
    fn reads_events_by_their_time_and_goes_stale() {
        let ev = parse_events("100 prompt\nbad line\n120 stop\n110 pre\nnot-a-number stop\n130 who-knows\n");
        assert_eq!(ev, vec![(100, Phase::Claude), (120, Phase::You), (110, Phase::Claude)]);
        let last = ev.into_iter().fold(None, latest);
        assert_eq!(last, Some((120, Phase::You)));
        assert_eq!(phase_at(last, 10_000), Phase::You);
        assert_eq!(phase_at(Some((100, Phase::Claude)), 100 + 600), Phase::Claude);
        assert_eq!(phase_at(Some((100, Phase::Claude)), 100 + 601), Phase::Unknown);
        assert_eq!(phase_at(None, 5), Phase::Unknown);
    }

    #[test]
    fn reads_only_whole_lines_and_empties_a_big_file() {
        let dir = std::env::temp_dir().join(format!("ikl-presence-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.ev");
        std::fs::write(&path, "100 prompt\n110 st").unwrap();
        let mut s = Session::default();
        s.read_events(&path);
        assert_eq!(s.phase(105_000), Phase::Claude);
        std::fs::write(&path, "100 prompt\n110 stop\n").unwrap();
        s.read_events(&path);
        assert_eq!(s.phase(115_000), Phase::You);
        // Past the limit, read whole: emptied, and read from the start again.
        let big: String = (0..8000).map(|i| format!("{} pre\n", 200 + i)).collect();
        std::fs::write(&path, big).unwrap();
        s.offset = 0;
        s.read_events(&path);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        assert_eq!(s.offset, 0);
        assert_eq!(s.phase(8_200_000), Phase::Claude);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_event_written_while_a_big_file_is_read_is_kept() {
        use std::io::Write;
        let path = std::env::temp_dir().join(format!("ikl-presence-late-{}.ev", std::process::id()));
        let big: String = (0..8000).map(|i| format!("{} pre\n", 200 + i)).collect();
        std::fs::write(&path, big).unwrap();
        let mut s = Session::default();
        s.read_events_then(&path, || {
            let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
            f.write_all(b"8300 stop\n").unwrap();
        });
        s.read_events(&path);
        assert_eq!(s.phase(8_301_000), Phase::You);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0, "emptied once all is read");
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn merges_samples_caps_a_long_tick_and_never_grows_a_sent_segment() {
        let mut s = Session::default();
        s.tick(1_000, Some(Bucket::You)); // the first sample counts nothing
        s.tick(6_000, Some(Bucket::You));
        s.tick(11_000, Some(Bucket::You));
        s.tick(16_000, Some(Bucket::Waiting));
        // Slept an hour: only MAX_TICK_MS of it counts.
        s.tick(3_616_000, Some(Bucket::Waiting));
        assert_eq!(
            s.segments.iter().map(|x| (x.seq, x.from, x.to, x.bucket)).collect::<Vec<_>>(),
            vec![(0, 1_000, 11_000, Bucket::You), (1, 11_000, 16_000, Bucket::Waiting), (2, 3_606_000, 3_616_000, Bucket::Waiting)]
        );
        let sent = s.take_to_send(3_616_000);
        assert_eq!(sent.len(), 3);
        s.tick(3_621_000, Some(Bucket::Waiting));
        assert_eq!(s.segments.last().map(|x| (x.seq, x.from)), Some((3, 3_616_000)));
        s.acked(2);
        assert_eq!(s.segments.iter().map(|x| x.seq).collect::<Vec<_>>(), vec![3]);
        // Ended: time stops counting.
        s.tick(3_626_000, None);
        assert_eq!(s.segments.last().map(|x| x.to), Some(3_621_000));
    }

    #[test]
    fn drops_what_the_server_never_took_after_two_days() {
        let mut s = Session::default();
        s.tick(1_000, Some(Bucket::You));
        s.tick(6_000, Some(Bucket::You));
        assert!(s.take_to_send(6_000 + KEEP_MS).is_empty());
    }

    #[test]
    fn tells_the_session_app_from_testing_and_others() {
        let app = |pid, id: &str| FrontApp { pid, id: id.into(), name: String::new() };
        let testing = vec!["com.google.Chrome".to_string()];
        assert_eq!(front_of(Some(&app(42, "com.microsoft.VSCode")), &[7, 42], true, &testing), Front::Session);
        // Another terminal window while the chain reached the session's own app: someone else's.
        assert_eq!(front_of(Some(&app(43, "com.apple.Terminal")), &[7, 42], true, &testing), Front::Other);
        // Chain broken (iTerm2's server, tmux): the known terminals and IDEs stand in.
        assert_eq!(front_of(Some(&app(43, "com.googlecode.iterm2")), &[7], false, &testing), Front::Session);
        assert_eq!(front_of(Some(&app(44, "com.jetbrains.intellij")), &[7], false, &testing), Front::Session);
        assert_eq!(front_of(Some(&app(50, "com.google.Chrome")), &[7], false, &testing), Front::Testing);
        assert_eq!(front_of(Some(&app(51, "com.apple.mail")), &[7], false, &testing), Front::Other);
        assert_eq!(front_of(None, &[7], true, &testing), Front::Unknown);
    }

    #[test]
    fn remembers_apps_once_newest_last_and_at_most_thirty() {
        let mut a = Apps::default();
        a.saw("a", "A");
        a.saw("b", "B");
        assert!(a.changed);
        a.changed = false;
        a.saw("a", "A");
        assert!(!a.changed);
        assert_eq!(a.list().iter().map(|x| x.0.as_str()).collect::<Vec<_>>(), vec!["b", "a"]);
        for i in 0..40 {
            a.saw(&format!("x{i}"), "");
        }
        assert_eq!(a.list().len(), APPS_MAX);
        assert_eq!(a.list().last().map(|x| x.0.as_str()), Some("x39"));
    }
}
