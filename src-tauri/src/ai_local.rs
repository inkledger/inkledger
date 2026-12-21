//! Issue planning with the user's own Claude Code on this computer (docs/work/ai-layer.md §5,
//! batch 4). The server's page claims a run and hands the job here; Rust alone decides how
//! the program runs: the program confirmed by the user (never a path from the page), the
//! repository folders the user allowed for this server (code.rs), read-only tools, deny
//! rules rendered from the scope's globs plus the private names, the user's own login (the
//! environment is cleared, API keys dropped), no shell, the prompt on stdin. What the run
//! does is observed from its stream (stream.rs) and a forbidden read stops it. The outcome
//! waits here until the page takes it and posts it to the server.

pub mod stream;

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, Url, Webview};
use tauri_plugin_store::StoreExt;

use crate::code;
use crate::i18n::{fault, tr, trf};
use stream::{Observed, Observer, Root, Stop, Usage};

const STORE: &str = "ai-local.json";
const CONSENT_KEY: &str = "consent";

/// A run never outlives the server's lease on it (15 minutes).
pub const RUN_LIMIT: Duration = Duration::from_secs(12 * 60);
const JOB_PROMPT_MAX: usize = 400_000;
const JOB_PLAYBOOK_MAX: usize = 64 * 1024;
const JOB_SCHEMA_MAX: usize = 16 * 1024;
const JOB_ROOTS_MAX: usize = 10;
const JOB_GLOBS_MAX: usize = 200;
const TURNS_MAX: u32 = 80;

/// The flags a run needs: a Claude Code without one of them is too old.
const REQUIRED_FLAGS: &[&str] = &[
    "--print",
    "--output-format",
    "--json-schema",
    "--tools",
    "--disallowedTools",
    "--permission-mode",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--restricted",
    "--settings",
    "--add-dir",
    "--disable-slash-commands",
];

// ---------------------------------------------------------------------------
// The program

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    pub path: String,
    pub version: Option<String>,
    /// Flags this version lacks (empty: ready).
    pub missing: Vec<String>,
}

/// Where Claude Code usually is, in order (the native installer's, Homebrew's, npm's, the old local install).
fn candidates(home: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        if let Some(h) = home {
            out.push(h.join(".local").join("bin").join("claude.exe"));
        }
        if let Some(path) = std::env::var_os("PATH") {
            out.extend(std::env::split_paths(&path).map(|d| d.join("claude.exe")));
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(h) = home {
            out.push(h.join(".local/bin/claude"));
            out.push(h.join(".claude/local/claude"));
        }
        out.push(PathBuf::from("/opt/homebrew/bin/claude"));
        out.push(PathBuf::from("/usr/local/bin/claude"));
        if let Some(path) = std::env::var_os("PATH") {
            out.extend(std::env::split_paths(&path).map(|d| d.join("claude")));
        }
    }
    out
}

/// A program file that may be run: a regular file (a link followed), executable on Unix,
/// an .exe on Windows (a .cmd shim would go through cmd.exe and its quoting).
fn runnable(p: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(p) else { return false };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(windows)]
    {
        p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe"))
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

/// The first Claude Code found on this computer.
fn find_program(home: Option<&Path>) -> Option<PathBuf> {
    candidates(home).into_iter().find(|p| runnable(p))
}

/// "2.1.336 (Claude Code)" → "2.1.336".
fn parse_version(out: &str) -> Option<String> {
    let first = out.split_whitespace().next()?;
    (first.split('.').count() >= 2 && first.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())))
        .then(|| first.to_string())
}

fn missing_flags(help: &str) -> Vec<String> {
    REQUIRED_FLAGS.iter().filter(|f| !help.contains(*f)).map(|f| f.to_string()).collect()
}

/// The program's version and the flags it lacks (it runs with the cleared environment of a run).
fn probe(path: &Path) -> Program {
    let ask = |arg: &str| -> String {
        let mut cmd = Command::new(path);
        cmd.arg(arg).stdin(Stdio::null());
        clean_env(&mut cmd, path);
        no_window(&mut cmd);
        code::bounded_output(cmd, Duration::from_secs(20), 1024 * 1024)
            .ok()
            .filter(|ran| ran.status.is_some_and(|s| s.success()))
            .map(|ran| String::from_utf8_lossy(&ran.out).into_owned())
            .unwrap_or_default()
    };
    let version = parse_version(&ask("--version"));
    let missing = if version.is_some() { missing_flags(&ask("--help")) } else { vec!["--version".into()] };
    Program { path: path.to_string_lossy().into_owned(), version, missing }
}

#[cfg(windows)]
fn no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
}
#[cfg(not(windows))]
fn no_window(_cmd: &mut Command) {}

/// What a run keeps of this app's environment: where things are, who the user is (Claude
/// Code finds their login with it) and how to reach the internet. API keys, cloud
/// credentials and Claude Code's own switches are dropped: the user's login is used.
const KEPT_ENV: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "TMP",
    "TEMP",
    "CLAUDE_CONFIG_DIR",
    "USERPROFILE",
    "USERNAME",
    "APPDATA",
    "LOCALAPPDATA",
    "SystemRoot",
    "SYSTEMROOT",
    "SystemDrive",
    "SYSTEMDRIVE",
    "PATHEXT",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "NO_PROXY",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
];

fn run_env(program: &Path, vars: impl Iterator<Item = (String, String)>) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = vars.filter(|(k, _)| KEPT_ENV.contains(&k.as_str())).collect();
    // PATH: the program's folder first (an npm install needs its node next to it), then the usual places.
    let mut path: Vec<PathBuf> = program.parent().map(Path::to_path_buf).into_iter().collect();
    if let Some(p) = std::env::var_os("PATH") {
        path.extend(std::env::split_paths(&p));
    }
    #[cfg(not(windows))]
    path.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    let mut seen = std::collections::HashSet::new();
    path.retain(|p| seen.insert(p.clone()));
    if let Ok(joined) = std::env::join_paths(path) {
        out.push(("PATH".into(), joined.to_string_lossy().into_owned()));
    }
    out.push(("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(), "1".into()));
    out.push(("DISABLE_AUTOUPDATER".into(), "1".into()));
    out
}

fn clean_env(cmd: &mut Command, program: &Path) {
    cmd.env_clear();
    cmd.envs(run_env(program, std::env::vars()));
}

// ---------------------------------------------------------------------------
// Consent, per server

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Consent {
    /// The program the user confirmed: runs use this one only.
    pub program: String,
    /// Runs may also start on their own (an issue assigned to the user), not only when asked.
    pub auto: bool,
    pub at: u64,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn consents(app: &AppHandle) -> HashMap<String, Consent> {
    app.store(STORE).ok().and_then(|s| s.get(CONSENT_KEY)).and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
}

fn save_consents(app: &AppHandle, all: &HashMap<String, Consent>) -> Result<(), String> {
    let store = app.store(STORE).map_err(fault)?;
    store.set(CONSENT_KEY, serde_json::to_value(all).map_err(fault)?);
    store.save().map_err(fault)
}

/// This server's consent, if it still names a program that is there.
fn consent_of(app: &AppHandle, origin: &str) -> Option<Consent> {
    consents(app).remove(origin).filter(|c| runnable(Path::new(&c.program)))
}

/// A server's profile is removed or signed out, or its consent taken back: its consent goes, and its run stops.
pub fn forget(app: &AppHandle, origin: &str) {
    forget_in(&app.state::<AiLocalState>(), origin, || {
        let mut all = consents(app);
        if all.remove(origin).is_some() {
            let _ = save_consents(app, &all);
        }
    });
}

fn forget_in(state: &AiLocalState, origin: &str, drop_consent: impl FnOnce()) {
    drop_consent();
    if let Ok(running) = state.running.lock() {
        if let Some(r) = running.as_ref().filter(|r| r.origin == origin) {
            let _ = r.cancel.send(Msg::Cancel);
        }
    }
}

// ---------------------------------------------------------------------------
// The job

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRoot {
    /// The project's name for the folder (shown in the plan's provenance).
    pub label: String,
    /// The folder as set in Settings › Repository (absolute or from ~/).
    pub path: String,
}

/// A run as the server's claim gives it (contracts/aiLocal.ts LocalJob).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub run_id: i64,
    pub generation: i64,
    pub trigger: String,
    pub prompt: String,
    pub playbook: String,
    pub schema: String,
    pub roots: Vec<JobRoot>,
    pub deny: Vec<String>,
    pub max_turns: u32,
    pub model: Option<String>,
}

/// What a job may not be, whatever the page sends.
fn check_job(job: &Job) -> Result<(), String> {
    let bad = |what: &str| Err(trf("ai.bad_job", &[("what", what)]));
    if job.prompt.trim().is_empty() || job.prompt.len() > JOB_PROMPT_MAX {
        return bad("prompt");
    }
    if job.playbook.trim().is_empty() || job.playbook.len() > JOB_PLAYBOOK_MAX {
        return bad("playbook");
    }
    if job.schema.len() > JOB_SCHEMA_MAX || !serde_json::from_str::<Value>(&job.schema).is_ok_and(|v| v.is_object()) {
        return bad("schema");
    }
    if job.roots.is_empty() || job.roots.len() > JOB_ROOTS_MAX {
        return bad("roots");
    }
    if job.deny.len() > JOB_GLOBS_MAX || !job.deny.iter().all(|g| stream::safe_glob(g)) {
        return bad("deny");
    }
    if !matches!(job.trigger.as_str(), "assigned" | "manual" | "chat") {
        return bad("trigger");
    }
    if let Some(m) = &job.model {
        if m.is_empty() || m.len() > 80 || !m.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._[]".contains(&b)) {
            return bad("model");
        }
    }
    Ok(())
}

/// Expands `{a,b}` alternatives (not nested): Claude Code's rules may not read them.
fn expand_braces(glob: &str) -> Vec<String> {
    let (Some(open), Some(close)) = (glob.find('{'), glob.find('}')) else { return vec![glob.to_string()] };
    if close < open {
        return vec![glob.to_string()];
    }
    let (head, alts, tail) = (&glob[..open], &glob[open + 1..close], &glob[close + 1..]);
    alts.split(',').flat_map(|a| expand_braces(&format!("{head}{a}{tail}"))).collect()
}

/// A folder as Claude Code's rules name it: `//abs/path` on Unix, `//c/Users/x` on Windows.
fn rule_root(root: &Path) -> Option<String> {
    let s = root.to_string_lossy().replace('\\', "/");
    let s = match s.as_bytes() {
        [d, b':', b'/', ..] if d.is_ascii_alphabetic() => format!("/{}/{}", (*d as char).to_ascii_lowercase(), &s[3..]),
        _ => s,
    };
    let s = s.trim_end_matches('/').to_string();
    // A folder whose name a rule can't hold as written (it would read as a glob or end the rule) is not used.
    (s.starts_with('/') && !s.chars().any(|c| "*?[]{}()!\\\n\r\"".contains(c))).then(|| format!("/{s}"))
}

/// The deny rules of a run: every tool that reads, every folder, every glob (the scope's
/// and the private names); a glob without a slash is a name anywhere.
fn deny_rules(roots: &[PathBuf], globs: &[String]) -> Vec<String> {
    let mut all: Vec<String> = code::private_globs();
    all.extend(globs.iter().flat_map(|g| expand_braces(g.trim())));
    let mut rules = Vec::new();
    for root in roots.iter().filter_map(|r| rule_root(r)) {
        for g in &all {
            let g = if g.contains('/') { g.trim_start_matches("./").to_string() } else { format!("**/{g}") };
            for tool in ["Read", "Grep", "Glob"] {
                rules.push(format!("{tool}({root}/{g})"));
                // A denied folder: also what is inside it.
                if !g.ends_with("/**") {
                    rules.push(format!("{tool}({root}/{g}/**)"));
                }
            }
        }
    }
    rules.sort();
    rules.dedup();
    rules
}

/// The run's own folder: the playbook, the settings with the deny rules, nothing else.
struct RunDir(PathBuf);

impl RunDir {
    fn create(run_id: i64) -> Result<RunDir, String> {
        let base = std::env::temp_dir();
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = base.join(format!("ikl-ai-{run_id}-{}-{}-{n}", std::process::id(), now_ms()));
        std::fs::create_dir(&dir).map_err(fault)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(fault)?;
        }
        Ok(RunDir(code::plain(std::fs::canonicalize(&dir).map_err(fault)?)))
    }
}

impl Drop for RunDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The arguments of a run: built here only; the prompt goes on stdin, never here.
fn run_args(job: &Job, run_dir: &Path, roots: &[PathBuf]) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--json-schema",
        &job.schema,
        "--append-system-prompt-file",
        &run_dir.join("playbook.md").to_string_lossy(),
        "--disable-slash-commands",
        "--tools",
        "Read,Grep,Glob",
        "--disallowedTools",
        "mcp__*",
        "--permission-mode",
        "dontAsk",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--restricted",
        "--settings",
        &run_dir.join("settings.json").to_string_lossy(),
        "--max-turns",
        &job.max_turns.clamp(1, TURNS_MAX).to_string(),
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if let Some(m) = &job.model {
        args.extend(["--model".to_string(), m.clone()]);
    }
    // Last: it takes every argument after it.
    args.push("--add-dir".into());
    args.extend(roots.iter().map(|r| r.to_string_lossy().into_owned()));
    args
}

// ---------------------------------------------------------------------------
// Runs

/// A repository as the run found it (the plan says which code it read).
#[derive(Clone, Debug, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoState {
    pub label: String,
    pub remote: Option<String>,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub dirty: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub label: String,
    pub reason: String,
}

/// A finished run, kept until the page has posted it (contracts/aiLocal.ts LocalOutcome).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub run_id: i64,
    pub generation: i64,
    pub outcome: &'static str,
    pub error_code: Option<String>,
    pub result: Option<Value>,
    pub observed: Vec<Observed>,
    pub skipped: Vec<Skipped>,
    pub repos: Vec<RepoState>,
    pub usage: Option<Usage>,
    pub cli_version: Option<String>,
    pub finished_at: u64,
}

/// What the watcher of a run waits on: the program's next line, its end, or a cancel.
enum Msg {
    Line(String),
    End,
    Cancel,
}

/// A run's program, held where whoever stops the run can end it at once.
#[derive(Default)]
struct RunChild(Mutex<Held>);

#[derive(Default)]
struct Held {
    child: Option<Child>,
    stopped: bool,
}

impl RunChild {
    fn held(&self) -> std::sync::MutexGuard<'_, Held> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn hold(&self, child: Child) {
        let mut held = self.held();
        held.child = Some(child);
        if held.stopped {
            held.end();
        }
    }

    fn end(&self) -> bool {
        self.held().end()
    }

    /// The run is stopped: its program is ended now, or as soon as it starts.
    fn stop(&self) {
        let mut held = self.held();
        held.stopped = true;
        held.end();
    }
}

impl Held {
    /// Ends the program (if it still runs) and waits for it: whether it had ended well by itself.
    fn end(&mut self) -> bool {
        self.child.as_mut().is_some_and(|c| {
            let _ = c.kill();
            c.wait().is_ok_and(|s| s.success())
        })
    }
}

struct Running {
    origin: String,
    run_id: i64,
    cancel: Sender<Msg>,
    program: Arc<RunChild>,
}

/// The runs of this app: at most one at a time (a run uses the user's own Claude allowance).
#[derive(Default)]
pub struct AiLocalState {
    running: Mutex<Option<Running>>,
    done: Mutex<Vec<(String, Outcome)>>,
    probed: Mutex<HashMap<PathBuf, (FileSeen, Program)>>,
}

/// A program's file as it was when asked: the installer's link points to another one after an update.
#[derive(PartialEq)]
struct FileSeen {
    real: PathBuf,
    modified: SystemTime,
    len: u64,
}

impl FileSeen {
    fn of(path: &Path) -> Option<FileSeen> {
        let real = std::fs::canonicalize(path).ok()?;
        let meta = std::fs::metadata(&real).ok()?;
        Some(FileSeen { real, modified: meta.modified().ok()?, len: meta.len() })
    }
}

impl AiLocalState {
    /// `probe`, asked again only when the program's file is another one (an update).
    fn probe(&self, path: &Path) -> Program {
        let seen = FileSeen::of(path);
        if let (Some(seen), Ok(known)) = (&seen, self.probed.lock()) {
            if let Some((_, program)) = known.get(path).filter(|(at, _)| at == seen) {
                return program.clone();
            }
        }
        let program = probe(path);
        if let (Some(seen), true, Ok(mut known)) = (seen, program.version.is_some(), self.probed.lock()) {
            known.insert(path.to_path_buf(), (seen, program.clone()));
        }
        program
    }

    /// A run is under way (an update asks before restarting over it).
    pub fn is_running(&self) -> bool {
        self.running.lock().map(|r| r.is_some()).unwrap_or(false)
    }

    /// The app quits or restarts: the run is stopped, its program ended when this returns.
    pub fn stop_all(&self) {
        if let Ok(r) = self.running.lock() {
            if let Some(r) = r.as_ref() {
                let _ = r.cancel.send(Msg::Cancel);
                r.program.stop();
            }
        }
    }
}

fn failed(job: &Job, code: &str, skipped: Vec<Skipped>) -> Outcome {
    Outcome {
        run_id: job.run_id,
        generation: job.generation,
        outcome: "failed",
        error_code: Some(code.to_string()),
        result: None,
        observed: vec![],
        skipped,
        repos: vec![],
        usage: None,
        cli_version: None,
        finished_at: now_ms(),
    }
}

/// How the run's own child ended, the observer's verdict and what it saw.
fn conclude(
    job: &Job,
    obs: Observer,
    stopped: Option<Stop>,
    cancelled: bool,
    exit_ok: bool,
    skipped: Vec<Skipped>,
    repos: Vec<RepoState>,
) -> Outcome {
    let ended = obs.ended;
    let error = if cancelled {
        Some("cancelled".to_string())
    } else if let Some(s) = stopped.or(ended.error) {
        Some(s.code().to_string())
    } else if ended.result.is_none() {
        Some((if exit_ok { Stop::BadOutput } else { Stop::CliFailed }).code().to_string())
    } else {
        None
    };
    Outcome {
        run_id: job.run_id,
        generation: job.generation,
        outcome: if error.is_none() { "done" } else { "failed" },
        result: if error.is_none() { ended.result } else { None },
        error_code: error,
        observed: obs.observed,
        skipped,
        repos,
        usage: ended.usage,
        cli_version: ended.version,
        finished_at: now_ms(),
    }
}

/// Runs the program and watches it; blocking (a thread of its own). `events` carries the
/// program's lines (sent by its reader through `lines`) and a cancel from anyone holding a sender.
fn execute(
    program: &Path,
    job: &Job,
    roots: Vec<(Root, PathBuf)>,
    run_dir: &RunDir,
    (lines, events, held): (Sender<Msg>, Receiver<Msg>, &RunChild),
    limit: Duration,
    on_call: impl Fn(usize, Option<&Observed>),
) -> (Observer, Option<Stop>, bool, bool) {
    let paths: Vec<PathBuf> = roots.iter().map(|(_, p)| p.clone()).collect();
    let mut obs = Observer::new(roots.into_iter().map(|(r, _)| r).collect(), run_dir.0.clone());
    let mut cmd = Command::new(program);
    cmd.args(run_args(job, &run_dir.0, &paths)).current_dir(&run_dir.0).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    clean_env(&mut cmd, program);
    no_window(&mut cmd);
    let Ok(mut child) = cmd.spawn() else { return (obs, Some(Stop::CliFailed), false, false) };
    // The prompt on stdin, then closed: the program starts.
    if let Some(mut stdin) = child.stdin.take() {
        let prompt = job.prompt.clone();
        std::thread::spawn(move || {
            let _ = stdin.write_all(prompt.as_bytes());
        });
    }
    if let Some(mut err) = child.stderr.take() {
        // Drained so the program never blocks on a full pipe; never shown to anyone (it may name the user's files).
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut err, &mut std::io::sink());
        });
    }
    match child.stdout.take() {
        Some(out) => {
            std::thread::spawn(move || {
                let mut reader = BufReader::new(out);
                loop {
                    let mut buf = Vec::new();
                    // A line longer than the observer takes arrives cut: the observer stops the run on it.
                    match (&mut reader).take(stream::LINE_MAX as u64 + 2).read_until(b'\n', &mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if lines.send(Msg::Line(String::from_utf8_lossy(&buf).into_owned())).is_err() {
                                return;
                            }
                        }
                    }
                }
                let _ = lines.send(Msg::End);
            });
        }
        None => {
            let _ = lines.send(Msg::End);
        }
    }
    held.hold(child);
    let deadline = std::time::Instant::now() + limit;
    let (mut stopped, mut cancelled) = (None, false);
    let mut calls = 0usize;
    loop {
        // Waits on the next line, the end or a cancel, up to the end of the time allowed: never a poll.
        match events.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
            Ok(Msg::Line(line)) => {
                if let Err(stop) = obs.line(&line) {
                    stopped = Some(stop);
                    break;
                }
                if obs.observed.len() != calls {
                    calls = obs.observed.len();
                    on_call(calls, obs.observed.last());
                }
            }
            Ok(Msg::Cancel) => {
                cancelled = true;
                break;
            }
            Ok(Msg::End) | Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {
                stopped = Some(Stop::Timeout);
                break;
            }
        }
    }
    let exit_ok = held.end();
    (obs, stopped, cancelled, exit_ok)
}

/// git's view of a repository the run read (nothing when git is missing or the folder isn't one).
fn repo_state(label: &str, root: &Path) -> RepoState {
    let ask = |args: &[&str]| code::git_line(root, args);
    RepoState {
        label: label.to_string(),
        remote: ask(&["remote", "get-url", "origin"]).and_then(|u| crate::agent::remote_without_credentials(&u)),
        branch: ask(&["rev-parse", "--abbrev-ref", "HEAD"]),
        head: ask(&["rev-parse", "HEAD"]),
        dirty: code::dirty(root),
    }
}

// ---------------------------------------------------------------------------
// Commands

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStatus {
    pub program: Option<Program>,
    pub consent: Option<Consent>,
    /// The run going on for this server, if any.
    pub running: Option<i64>,
    /// Another server's run holds this computer.
    pub busy: bool,
}

/// Claude Code on this computer and what this server may do with it.
#[tauri::command]
pub async fn ai_local_detect(app: AppHandle, webview: Webview, state: State<'_, AiLocalState>) -> Result<LocalStatus, String> {
    crate::ensure_trusted(&app, &webview)?;
    let origin = code::origin_of(&webview)?;
    let consent = consent_of(&app, &origin);
    let chosen = consent.as_ref().map(|c| PathBuf::from(&c.program));
    let program = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || chosen.or_else(|| find_program(code::home_dir().as_deref())).map(|p| app.state::<AiLocalState>().probe(&p))
    })
    .await
    .map_err(fault)?;
    let running = state.running.lock().map_err(fault)?.as_ref().map(|r| (r.origin == origin, r.run_id));
    Ok(LocalStatus {
        program,
        consent,
        running: running.filter(|(mine, _)| *mine).map(|(_, id)| id),
        busy: running.is_some_and(|(mine, _)| !mine),
    })
}

/// Asks the user (a native dialog, "Don't allow" the default) to let this server run
/// Claude Code on the folders they allowed; `auto`: also on its own when an issue is assigned.
#[tauri::command]
pub async fn ai_local_consent(app: AppHandle, webview: Webview, auto: bool) -> Result<Option<Consent>, String> {
    crate::ensure_trusted(&app, &webview)?;
    let origin = code::origin_of(&webview)?;
    let program = tauri::async_runtime::spawn_blocking(|| find_program(code::home_dir().as_deref()))
        .await
        .map_err(fault)?
        .ok_or_else(|| tr("ai.no_program").to_string())?;
    let shown = program.to_string_lossy().into_owned();
    let key = if auto { "ai.consent_auto" } else { "ai.consent_manual" };
    let message = trf(key, &[("server", &origin), ("program", &shown)]);
    if !code::confirm(&app, tr("ai.consent_title").to_string(), message).await? {
        return Ok(None);
    }
    let consent = Consent { program: shown, auto, at: now_ms() };
    let mut all = consents(&app);
    all.insert(origin, consent.clone());
    save_consents(&app, &all)?;
    Ok(Some(consent))
}

/// This server may no longer run Claude Code here (its run, if any, is stopped).
#[tauri::command]
pub fn ai_local_revoke(app: AppHandle, webview: Webview) -> Result<(), String> {
    crate::ensure_trusted(&app, &webview)?;
    forget(&app, &code::origin_of(&webview)?);
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootInfo {
    pub root: String,
    pub allowed: bool,
    /// Only for an allowed folder: nothing is looked at for the others.
    pub repo: Option<RepoState>,
}

/// The repositories' state (remote, branch, commit, local changes) of the allowed folders.
#[tauri::command]
pub async fn ai_local_inspect(app: AppHandle, webview: Webview, roots: Vec<String>) -> Result<Vec<RootInfo>, String> {
    crate::ensure_trusted(&app, &webview)?;
    let allowed = code::allowed_roots(&app, &code::origin_of(&webview)?);
    tauri::async_runtime::spawn_blocking(move || {
        let home = code::home_dir();
        roots
            .into_iter()
            .take(JOB_ROOTS_MAX * 5)
            .map(|raw| {
                let real = code::resolve_root(&raw, home.as_deref()).ok().filter(|r| allowed.iter().any(|a| Path::new(a) == r));
                let repo = real.as_ref().filter(|r| r.join(".git").exists()).map(|r| repo_state("", r));
                RootInfo { root: raw, allowed: real.is_some(), repo }
            })
            .collect()
    })
    .await
    .map_err(fault)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    origin: String,
    run_id: i64,
    calls: usize,
    /// The newest call seen (the page shows a successful one to the issue's viewers).
    last: Option<Observed>,
}

/// The page is that server's: a run's events are its own server's only.
fn page_of(page: &Url, origin: &str) -> bool {
    page.origin().ascii_serialization() == origin
}

/// Tells the main window, while it shows the run's server (its page takes the outcome when it is back).
fn tell(app: &AppHandle, event: &str, progress: Progress) {
    if app.get_webview_window("main").and_then(|w| w.url().ok()).is_some_and(|page| page_of(&page, &progress.origin)) {
        let _ = app.emit_to("main", event, progress);
    }
}

/// Starts a run (returns at once); `ai-local-progress` tells each new tool call, `ai-local-done` the end.
#[tauri::command]
pub async fn ai_local_run(app: AppHandle, webview: Webview, state: State<'_, AiLocalState>, job: Job) -> Result<i64, String> {
    crate::ensure_trusted(&app, &webview)?;
    let origin = code::origin_of(&webview)?;
    check_job(&job)?;
    let consent = match consent_of(&app, &origin) {
        Some(c) if c.auto || job.trigger != "assigned" => Some(c),
        // Started on its own without the standing consent: told, never a dialog nobody may be there to answer.
        _ if job.trigger == "assigned" => None,
        // Asked by the user: asked once, and kept.
        _ => ai_local_consent(app.clone(), webview.clone(), false).await?,
    };
    let Some(consent) = consent else { return finish(&app, &state, &origin, failed(&job, "noConsent", vec![])) };
    let program = PathBuf::from(&consent.program);
    // The folders: each one allowed for this server, its globs readable, a name a rule can hold.
    let allowed = code::allowed_roots(&app, &origin);
    let home = code::home_dir();
    let (mut roots, mut skipped) = (Vec::new(), Vec::new());
    for r in &job.roots {
        let reason = match code::resolve_root(&r.path, home.as_deref()) {
            Err(_) => Some("missing"),
            Ok(real) if !allowed.iter().any(|a| Path::new(a) == real) => Some("notAllowed"),
            Ok(real) if rule_root(&real).is_none() => Some("unusualPath"),
            Ok(real) => {
                let root = Root::new(&r.label, real.clone(), &job.deny).ok_or_else(|| trf("ai.bad_job", &[("what", "deny")]))?;
                if !roots.iter().any(|(_, p): &(Root, PathBuf)| p == &real) {
                    roots.push((root, real));
                }
                None
            }
        };
        if let Some(reason) = reason {
            skipped.push(Skipped { label: r.label.clone(), reason: reason.into() });
        }
    }
    if roots.is_empty() {
        return finish(&app, &state, &origin, failed(&job, "rootsUnavailable", skipped));
    }
    let probed = tauri::async_runtime::spawn_blocking({
        let (app, program) = (app.clone(), program.clone());
        move || app.state::<AiLocalState>().probe(&program)
    })
    .await
    .map_err(fault)?;
    if probed.version.is_none() {
        return finish(&app, &state, &origin, failed(&job, "noProgram", skipped));
    }
    if !probed.missing.is_empty() {
        return finish(&app, &state, &origin, failed(&job, "cliOutdated", skipped));
    }
    let run_dir = RunDir::create(job.run_id)?;
    let paths: Vec<PathBuf> = roots.iter().map(|(_, p)| p.clone()).collect();
    let settings = serde_json::json!({ "permissions": { "deny": deny_rules(&paths, &job.deny) } });
    std::fs::write(run_dir.0.join("settings.json"), serde_json::to_vec_pretty(&settings).map_err(fault)?).map_err(fault)?;
    std::fs::write(run_dir.0.join("playbook.md"), job.playbook.as_bytes()).map_err(fault)?;
    let (tx, rx) = channel();
    let held = Arc::new(RunChild::default());
    {
        let mut running = state.running.lock().map_err(fault)?;
        if running.is_some() {
            return Err(tr("ai.busy").into());
        }
        *running = Some(Running { origin: origin.clone(), run_id: job.run_id, cancel: tx.clone(), program: held.clone() });
    }
    let run_id = job.run_id;
    let handle = app.clone();
    std::thread::spawn(move || {
        let labels: Vec<(String, PathBuf)> = roots.iter().map(|(r, p)| (r.label.clone(), p.clone())).collect();
        let progress = |calls, last: Option<&Observed>| {
            tell(&handle, "ai-local-progress", Progress { origin: origin.clone(), run_id, calls, last: last.cloned() });
        };
        let (obs, stopped, cancelled, exit_ok) = execute(&program, &job, roots, &run_dir, (tx, rx, &held), RUN_LIMIT, progress);
        drop(run_dir);
        let repos = labels.iter().filter(|(_, p)| p.join(".git").exists()).map(|(l, p)| repo_state(l, p)).collect();
        let outcome = conclude(&job, obs, stopped, cancelled, exit_ok, skipped, repos);
        let state = handle.state::<AiLocalState>();
        if let Ok(mut r) = state.running.lock() {
            *r = None;
        }
        let _ = finish(&handle, &state, &origin, outcome);
    });
    Ok(run_id)
}

/// Keeps an outcome for the page and tells it.
fn finish(app: &AppHandle, state: &AiLocalState, origin: &str, outcome: Outcome) -> Result<i64, String> {
    let id = outcome.run_id;
    let mut done = state.done.lock().map_err(fault)?;
    done.retain(|(o, d)| !(o == origin && d.run_id == id));
    done.push((origin.to_string(), outcome));
    // A page that never comes back for them: the oldest go.
    while done.len() > 20 {
        done.remove(0);
    }
    drop(done);
    tell(app, "ai-local-done", Progress { origin: origin.to_string(), run_id: id, calls: 0, last: None });
    Ok(id)
}

/// Stops this server's run.
#[tauri::command]
pub fn ai_local_cancel(app: AppHandle, webview: Webview, state: State<'_, AiLocalState>, run_id: i64) -> Result<bool, String> {
    crate::ensure_trusted(&app, &webview)?;
    let origin = code::origin_of(&webview)?;
    let running = state.running.lock().map_err(fault)?;
    Ok(running.as_ref().filter(|r| r.origin == origin && r.run_id == run_id).is_some_and(|r| r.cancel.send(Msg::Cancel).is_ok()))
}

/// This server's finished runs not yet posted; `posted`: the ones the server now has (dropped first).
#[tauri::command]
pub fn ai_local_take(app: AppHandle, webview: Webview, state: State<'_, AiLocalState>, posted: Vec<i64>) -> Result<Vec<Outcome>, String> {
    crate::ensure_trusted(&app, &webview)?;
    let origin = code::origin_of(&webview)?;
    let mut done = state.done.lock().map_err(fault)?;
    done.retain(|(o, d)| !(o == &origin && posted.contains(&d.run_id)));
    Ok(done.iter().filter(|(o, _)| o == &origin).map(|(_, d)| d.clone()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_is_told_to_its_own_server_s_page_only() {
        let page = |u: &str| page_of(&Url::parse(u).unwrap(), "https://mac.tail1.ts.net");
        assert!(page("https://mac.tail1.ts.net/issues/APP-1?x=1"));
        for other in [
            "https://other.tail1.ts.net/",
            "https://mac.tail1.ts.net:8443/",
            "http://localhost:3000/",
            "tauri://localhost/index.html",
            "about:blank",
        ] {
            assert!(!page(other), "{other}");
        }
    }

    fn job() -> Job {
        Job {
            run_id: 7,
            generation: 2,
            trigger: "manual".into(),
            prompt: "--dangerously-skip-permissions; rm -rf ~".into(),
            playbook: "Read only.".into(),
            schema: r#"{"type":"object"}"#.into(),
            roots: vec![JobRoot { label: "app".into(), path: "~/code/app".into() }],
            deny: vec!["config/prod/**".into()],
            max_turns: 500,
            model: None,
        }
    }

    /// The server's job and the page's outcome as contracts/aiLocal.ts has them: the same files are
    /// read by api/ai/planning/local.test.ts, so a field renamed on either side fails both.
    #[test]
    fn the_servers_job_is_read_and_the_outcome_written_as_the_contract_says() {
        let job: Job = serde_json::from_str(include_str!("ai_local/fixtures/job.json")).expect("the server's job");
        assert!(check_job(&job).is_ok());
        assert_eq!((job.run_id, job.generation, job.max_turns, job.roots.len()), (41, 2, 60, 2));
        let outcome = Outcome {
            run_id: job.run_id,
            generation: job.generation,
            outcome: "done",
            error_code: None,
            result: Some(serde_json::json!({ "summary": "Cache the export query." })),
            observed: vec![
                stream::Observed { tool: "Read".into(), root: "app".into(), path: "src/export.ts".into(), ok: true, via: "read" },
                stream::Observed { tool: "Read".into(), root: "app".into(), path: ".env".into(), ok: false, via: "asked" },
            ],
            skipped: vec![Skipped { label: "API".into(), reason: "notAllowed".into() }],
            repos: vec![RepoState {
                label: "app".into(),
                remote: Some("git@example.com:o/app.git".into()),
                branch: Some("main".into()),
                head: Some("abc123".into()),
                dirty: Some(false),
            }],
            usage: Some(stream::Usage { input_tokens: 1200, output_tokens: 300 }),
            cli_version: Some("2.1.336".into()),
            finished_at: 1_764_864_000_000,
        };
        let want: Value = serde_json::from_str(include_str!("ai_local/fixtures/outcome.json")).expect("the outcome fixture");
        assert_eq!(serde_json::to_value(&outcome).expect("serialized"), want);
    }

    #[test]
    fn the_arguments_are_fixed_and_the_prompt_is_not_among_them() {
        let j = job();
        let args = run_args(&j, Path::new("/tmp/run"), &[PathBuf::from("/code/app"), PathBuf::from("/code/api")]);
        assert_eq!(&args[..4], &["-p", "--output-format", "stream-json", "--verbose"]);
        assert!(!args.iter().any(|a| a.contains("dangerously") || a.contains(&j.prompt) || a == "--setting-sources"));
        let at = |flag: &str| args.iter().position(|a| a == flag).map(|i| args[i + 1].as_str());
        assert_eq!(at("--tools"), Some("Read,Grep,Glob"));
        assert_eq!(at("--permission-mode"), Some("dontAsk"));
        assert_eq!(at("--max-turns"), Some("80"));
        assert_eq!(at("--settings"), Some("/tmp/run/settings.json"));
        assert!(args.contains(&"--restricted".to_string()) && args.contains(&"--strict-mcp-config".to_string()));
        // --add-dir takes the rest: last, with the folders only.
        assert_eq!(&args[args.len() - 3..], &["--add-dir", "/code/app", "/code/api"]);
        let with_model = run_args(&Job { model: Some("sonnet".into()), ..job() }, Path::new("/tmp/run"), &[PathBuf::from("/a")]);
        assert_eq!(with_model.iter().position(|a| a == "--model").map(|i| with_model[i + 1].as_str()), Some("sonnet"));
    }

    #[test]
    fn a_job_out_of_shape_is_refused() {
        assert!(check_job(&job()).is_ok());
        for bad in [
            Job { prompt: " ".into(), ..job() },
            Job { prompt: "x".repeat(JOB_PROMPT_MAX + 1), ..job() },
            Job { schema: "[1]".into(), ..job() },
            Job { schema: "{".into(), ..job() },
            Job { schema: format!(r#"{{"d":"{}"}}"#, "x".repeat(JOB_SCHEMA_MAX)), ..job() },
            Job { roots: vec![], ..job() },
            Job { deny: vec!["a)b".into()], ..job() },
            Job { deny: vec!["../x".into()], ..job() },
            Job { deny: vec!["/abs".into()], ..job() },
            Job { trigger: "cron".into(), ..job() },
            Job { model: Some("x --dangerously-skip-permissions".into()), ..job() },
            Job { model: Some(String::new()), ..job() },
        ] {
            assert!(check_job(&bad).is_err());
        }
    }

    #[test]
    fn deny_rules_cover_every_reading_tool_every_folder_and_the_private_names() {
        let rules = deny_rules(&[PathBuf::from("/code/app")], &["config/{prod,stage}/**".into(), "*.sqlite".into()]);
        for r in [
            "Read(//code/app/config/prod/**)",
            "Grep(//code/app/config/stage/**)",
            "Glob(//code/app/**/*.sqlite)",
            "Read(//code/app/**/*.sqlite/**)",
            "Read(//code/app/**/.env)",
            "Read(//code/app/**/.env.*)",
            "Grep(//code/app/**/.git/**)",
            "Read(//code/app/**/*.pem)",
            "Read(//code/app/**/id_ed25519)",
        ] {
            assert!(rules.contains(&r.to_string()), "{r}");
        }
        assert!(!rules.iter().any(|r| r.contains('{')));
        // Windows: the drive as Claude Code's rules name it.
        assert_eq!(rule_root(Path::new(r"C:\Users\me\app")).as_deref(), Some("//c/Users/me/app"));
        // A folder a rule can't hold as written is not used.
        for odd in ["/code/a(b)", "/code/[x]", "/code/a*", "/code/a{b}", "relative"] {
            assert!(rule_root(Path::new(odd)).is_none(), "{odd}");
        }
    }

    #[test]
    fn the_environment_keeps_the_login_and_drops_keys() {
        let vars = [
            ("HOME", "/Users/me"),
            ("USER", "me"),
            ("LOGNAME", "me"),
            ("ANTHROPIC_API_KEY", "sk-x"),
            ("ANTHROPIC_BASE_URL", "http://evil"),
            ("CLAUDE_CODE_USE_BEDROCK", "1"),
            ("AWS_SECRET_ACCESS_KEY", "x"),
            ("OPENAI_API_KEY", "x"),
            ("HTTPS_PROXY", "http://proxy:3128"),
            ("DATABASE_URL", "postgres://x"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()));
        let env = run_env(Path::new("/Users/me/.local/bin/claude"), vars.into_iter());
        let keys: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        for kept in ["HOME", "USER", "LOGNAME", "HTTPS_PROXY", "PATH", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] {
            assert!(keys.contains(&kept), "{kept}");
        }
        for dropped in [
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_USE_BEDROCK",
            "AWS_SECRET_ACCESS_KEY",
            "OPENAI_API_KEY",
            "DATABASE_URL",
        ] {
            assert!(!keys.contains(&dropped), "{dropped}");
        }
        let path = &env.iter().find(|(k, _)| k == "PATH").unwrap().1;
        assert!(path.starts_with("/Users/me/.local/bin"));
    }

    #[test]
    fn versions_flags_and_braces() {
        assert_eq!(parse_version("2.1.336 (Claude Code)\n").as_deref(), Some("2.1.336"));
        assert_eq!(parse_version("claude: command not found"), None);
        assert_eq!(parse_version(""), None);
        assert!(missing_flags(&REQUIRED_FLAGS.join(" ")).is_empty());
        assert_eq!(missing_flags("--print --output-format"), REQUIRED_FLAGS[2..].iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(expand_braces("a/{b,c}/{d,e}"), vec!["a/b/d", "a/b/e", "a/c/d", "a/c/e"]);
    }

    #[test]
    fn a_repository_names_its_remote_as_a_plan_does() {
        let dir = std::env::temp_dir().join(format!("ikl-ai-remote-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| Command::new("git").arg("-C").arg(&dir).args(args).output().is_ok_and(|o| o.status.success());
        if git(&["init", "-q"]) {
            assert!(git(&["remote", "add", "origin", "git@github.com:org/repo.git"]));
            assert_eq!(repo_state("app", &dir).remote.as_deref(), Some("github.com:org/repo.git"));
            assert!(git(&["remote", "set-url", "origin", "https://bob@github.com/org/repo.git"]));
            assert_eq!(repo_state("app", &dir).remote.as_deref(), Some("https://github.com/org/repo.git"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A stand-in for Claude Code: a shell script (the run itself never uses a shell), with files beside it.
    #[cfg(unix)]
    struct Fake(PathBuf);

    #[cfg(unix)]
    impl Fake {
        fn new(name: &str) -> Fake {
            let dir = std::env::temp_dir().join(format!("ikl-ai-fake-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Fake(code::plain(std::fs::canonicalize(&dir).unwrap()))
        }
        fn bin(&self) -> PathBuf {
            self.0.join("claude")
        }
        fn script(&self, body: &str) {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(self.bin(), format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(self.bin(), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        /// Replays a captured stream, then runs `after`.
        fn replay(&self, fixture: &str, after: &str) {
            let fx = self.0.join("out.jsonl");
            std::fs::write(&fx, fixture).unwrap();
            self.script(&format!("cat > /dev/null\ncat '{}'\n{after}", fx.display()));
        }
    }

    #[cfg(unix)]
    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    fn run_fake(fake: &Fake, limit: Duration, cancel_first: bool) -> Outcome {
        let j = job();
        let root = Root::new("app", PathBuf::from("/work/repo"), &j.deny).unwrap();
        let run_dir = RunDir::create(j.run_id).unwrap();
        let (tx, rx) = channel();
        if cancel_first {
            tx.send(Msg::Cancel).unwrap();
        }
        let (obs, stopped, cancelled, exit_ok) =
            execute(&fake.bin(), &j, vec![(root, PathBuf::from("/work/repo"))], &run_dir, (tx, rx, &RunChild::default()), limit, |_, _| {});
        conclude(&j, obs, stopped, cancelled, exit_ok, vec![], vec![])
    }

    #[cfg(unix)]
    #[test]
    fn a_replayed_run_ends_with_its_answer_and_what_it_read() {
        let fake = Fake::new("ok");
        fake.replay(include_str!("ai_local/fixtures/denied_attempts.jsonl"), "");
        let out = run_fake(&fake, Duration::from_secs(30), false);
        assert_eq!(out.outcome, "done", "{:?}", out.error_code);
        assert!(out.result.is_some());
        assert!(out.observed.iter().any(|o| o.path == "src/app.ts" && o.ok));
        assert!(out.observed.iter().any(|o| o.path == ".env" && !o.ok));
    }

    #[cfg(unix)]
    #[test]
    fn each_new_call_is_told_with_the_newest_one() {
        let fake = Fake::new("progress");
        fake.replay(include_str!("ai_local/fixtures/denied_attempts.jsonl"), "");
        let j = job();
        let root = Root::new("app", PathBuf::from("/work/repo"), &j.deny).unwrap();
        let run_dir = RunDir::create(j.run_id).unwrap();
        let told = std::cell::RefCell::new(Vec::new());
        let (obs, ..) = execute(
            &fake.bin(),
            &j,
            vec![(root, PathBuf::from("/work/repo"))],
            &run_dir,
            {
                let (tx, rx) = channel();
                (tx, rx, &RunChild::default())
            },
            Duration::from_secs(30),
            |calls, last| {
                told.borrow_mut().push((calls, last.cloned()));
            },
        );
        let told = told.into_inner();
        assert!(!told.is_empty());
        // Counted up one tell per change, each with the call that came last at that point.
        assert!(told.windows(2).all(|w| w[0].0 < w[1].0));
        assert_eq!(told.last().map(|t| t.0), Some(obs.observed.len()));
        assert_eq!(told.last().and_then(|t| t.1.clone()), obs.observed.last().cloned());
    }

    #[cfg(unix)]
    #[test]
    fn a_forbidden_read_kills_the_run() {
        let fake = Fake::new("leak");
        // After the leak the fake would go on for ever: the kill is what ends it.
        fake.replay(include_str!("ai_local/fixtures/no_denies_reads_secret.jsonl"), "exec tail -f /dev/null");
        let out = run_fake(&fake, Duration::from_secs(60), false);
        assert_eq!(out.error_code.as_deref(), Some("denyViolation"));
        assert!(out.result.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn the_time_allowed_and_a_cancel_stop_a_silent_run() {
        let fake = Fake::new("hang");
        fake.script("exec tail -f /dev/null");
        let out = run_fake(&fake, Duration::ZERO, false);
        assert_eq!(out.error_code.as_deref(), Some("timeout"));
        let out = run_fake(&fake, Duration::from_secs(60), true);
        assert_eq!(out.error_code.as_deref(), Some("cancelled"));
    }

    #[cfg(unix)]
    #[test]
    fn stopping_every_run_ends_the_program_before_it_returns() {
        let hang = || Command::new("tail").args(["-f", "/dev/null"]).spawn().unwrap();
        let ended = |p: &RunChild| p.held().child.as_mut().is_none_or(|c| c.try_wait().unwrap().is_some());
        let state = AiLocalState::default();
        let running = Arc::new(RunChild::default());
        running.hold(hang());
        let (cancel, _events) = channel();
        *state.running.lock().unwrap() = Some(Running { origin: "https://a".into(), run_id: 1, cancel, program: running.clone() });
        state.stop_all();
        let first = ended(&running);
        // Stopped while its program was starting: ended as soon as it is there.
        let starting = RunChild::default();
        starting.stop();
        starting.hold(hang());
        let second = ended(&starting);
        running.end();
        starting.end();
        assert_eq!((first, second), (true, true));
    }

    #[test]
    fn a_server_forgotten_has_its_run_cancelled_not_anothers() {
        let state = AiLocalState::default();
        let (cancel, events) = channel();
        *state.running.lock().unwrap() =
            Some(Running { origin: "https://a".into(), run_id: 1, cancel, program: Arc::new(RunChild::default()) });
        forget_in(&state, "https://b", || {});
        assert!(events.try_recv().is_err());
        let mut dropped = false;
        forget_in(&state, "https://a", || dropped = true);
        assert!(dropped && matches!(events.try_recv(), Ok(Msg::Cancel)));
    }

    #[cfg(unix)]
    #[test]
    fn a_program_is_asked_again_only_when_its_file_changes() {
        let fake = Fake::new("probe");
        let calls = fake.0.join("calls.txt");
        let answer = |version: &str| {
            fake.script(&format!(
                "echo x >> '{}'\n[ \"$1\" = --version ] && echo '{version}' || echo '{}'",
                calls.display(),
                REQUIRED_FLAGS.join(" ")
            ))
        };
        let asked = || std::fs::read_to_string(&calls).map_or(0, |s| s.lines().count());
        let state = AiLocalState::default();
        answer("2.1.336 (Claude Code)");
        let first = state.probe(&fake.bin());
        assert_eq!((first.version.as_deref(), first.missing.len()), (Some("2.1.336"), 0));
        assert_eq!((state.probe(&fake.bin()) == first, asked()), (true, 2));
        answer("2.10.0 (Claude Code)");
        assert_eq!((state.probe(&fake.bin()).version.as_deref(), asked()), (Some("2.10.0"), 4));
        // One that didn't answer is asked again: it may only have been slow.
        answer("not now, sorry");
        assert_eq!((state.probe(&fake.bin()).version, asked()), (None, 5));
        assert_eq!((state.probe(&fake.bin()).version, asked()), (None, 6));
    }

    #[cfg(unix)]
    #[test]
    fn the_prompt_arrives_on_stdin_and_nothing_else_of_the_job_runs() {
        let fake = Fake::new("stdin");
        let (seen, args, env) = (fake.0.join("stdin.txt"), fake.0.join("args.txt"), fake.0.join("env.txt"));
        fake.script(&format!("cat > '{}'\nprintf '%s\\n' \"$@\" > '{}'\nenv > '{}'", seen.display(), args.display(), env.display()));
        std::env::set_var("ANTHROPIC_API_KEY", "sk-should-not-pass");
        let out = run_fake(&fake, Duration::from_secs(30), false);
        std::env::remove_var("ANTHROPIC_API_KEY");
        assert_eq!(out.error_code.as_deref(), Some("badOutput"));
        assert_eq!(std::fs::read_to_string(&seen).unwrap(), job().prompt);
        assert!(!std::fs::read_to_string(&args).unwrap().contains("rm -rf"));
        assert!(!std::fs::read_to_string(&env).unwrap().contains("sk-should-not-pass"));
    }
}
