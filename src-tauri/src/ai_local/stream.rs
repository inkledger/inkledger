//! Reads Claude Code's `--output-format stream-json` as it arrives (docs/work/ai-layer.md,
//! "Batch 4 smoke findings"): what the run really did, never what the model says it did.
//! The first `system/init` line must offer exactly the read-only tools and no MCP server;
//! every tool call is paired with its result by id (results can come out of order); a
//! successful read, search hit or listing of a denied path, or of a path outside the
//! run's folders, stops the run at once. The final `result` line gives the structured
//! answer and the usage; an error there is keyed on `is_error`/`api_error`, never on
//! `subtype` (a run that was never signed in says "success").

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

/// The tools a run may have: the file tools that only read, and the one that returns the answer.
pub const TOOLS: &[&str] = &["Glob", "Grep", "Read", "StructuredOutput"];
/// Longest line read (a tool result with a whole file is well below this).
pub const LINE_MAX: usize = 4 * 1024 * 1024;
/// Everything a run may print.
pub const OUTPUT_MAX: usize = 64 * 1024 * 1024;
/// Tool calls kept for the server (and shown in the plan's provenance).
pub const OBSERVED_MAX: usize = 2_000;

/// Why a run is stopped or failed (contracts/aiPlanning.ts PLANNING_ERRORS).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stop {
    DenyViolation,
    UnexpectedTool,
    BadOutput,
    CliFailed,
    NoLogin,
    Timeout,
}

impl Stop {
    pub fn code(self) -> &'static str {
        match self {
            Stop::DenyViolation => "denyViolation",
            Stop::UnexpectedTool => "unexpectedTool",
            Stop::BadOutput => "badOutput",
            Stop::CliFailed => "cliFailed",
            Stop::NoLogin => "noLogin",
            Stop::Timeout => "timeout",
        }
    }
}

/// A folder a run reads: its label (the project's name for it), real path and deny globs.
#[derive(Clone, Debug)]
pub struct Root {
    pub label: String,
    pub path: PathBuf,
    /// Each glob, and whether it names a path from the root (it has a slash) or a name anywhere.
    deny: Vec<(Regex, bool)>,
}

impl Root {
    /// None when a glob can't be read as one (the run is refused: never a guess at what it meant).
    pub fn new(label: &str, path: PathBuf, globs: &[String]) -> Option<Root> {
        let deny = globs.iter().map(|g| glob_regex(g).map(|re| (re, g.contains('/')))).collect::<Option<Vec<_>>>()?;
        Some(Root { label: label.to_string(), path, deny })
    }

    /// A path inside this root, relative and `/`-separated, is never read.
    pub fn denies(&self, rel: &str) -> bool {
        rel.split('/').any(crate::code::is_private)
            || self
                .deny
                .iter()
                .any(|(re, from_root)| if *from_root { re.is_match(rel) } else { rel.split('/').any(|seg| re.is_match(seg)) })
    }
}

/// A glob as contracts/codeTools.ts `globMatch` reads it (case-insensitive): `*` and `?`
/// within a segment, `**` across segments (`**/` also matches no folder), `{a,b}`
/// alternatives; without a slash it matches a file or folder name anywhere (every file inside
/// a matching folder is denied too, as Claude Code's `**/<name>` rule and the folder's own rule do). Only the
/// characters `deny_rules` can also give Claude Code are accepted.
pub fn glob_regex(glob: &str) -> Option<Regex> {
    if !safe_glob(glob) {
        return None;
    }
    let chars: Vec<char> = glob.chars().collect();
    let mut re = String::from("(?i)^");
    let mut open = 0usize;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '*' && chars.get(i + 1) == Some(&'*') {
            if chars.get(i + 2) == Some(&'/') {
                re.push_str("(?:.*/)?");
                i += 3;
            } else {
                re.push_str(".*");
                i += 2;
            }
            continue;
        }
        match ch {
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            '{' => {
                open += 1;
                re.push_str("(?:");
            }
            '}' if open > 0 => {
                open -= 1;
                re.push(')');
            }
            ',' if open > 0 => re.push('|'),
            c => re.push_str(&regex::escape(&c.to_string())),
        }
        i += 1;
    }
    if open > 0 {
        return None;
    }
    re.push('$');
    Regex::new(&re).ok()
}

/// Letters, digits and `. _ - * ? / { } , @ + ~ # space`: nothing that could end a rule
/// (`)`), escape (`\`), open a class (`[`) or negate (`!`), and no way out of the root.
pub fn safe_glob(glob: &str) -> bool {
    let g = glob.trim();
    !g.is_empty()
        && g.len() <= 200
        && !g.starts_with('/')
        && !g.split('/').any(|s| s == "..")
        && g.chars().all(|c| c.is_alphanumeric() || "._-*?/{},@+~# ".contains(c))
        && g.chars().filter(|c| *c == '{').count() == g.chars().filter(|c| *c == '}').count()
}

/// One tool call the run made, as the server and the plan's provenance show it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Observed {
    pub tool: String,
    /// The root's label, or "" for the run's own folder (the playbook).
    pub root: String,
    /// Relative to the root, or the path as asked when it was outside every root.
    pub path: String,
    pub ok: bool,
    /// "read" a file's text, "hit" a search result, "listed" a name, "asked" a refused call.
    pub via: &'static str,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

/// What a finished stream says.
#[derive(Debug, Default)]
pub struct Ended {
    pub result: Option<Value>,
    pub usage: Option<Usage>,
    pub error: Option<Stop>,
    pub version: Option<String>,
}

pub struct Observer {
    roots: Vec<Root>,
    run_dir: PathBuf,
    init_seen: bool,
    pending: HashMap<String, (String, Value)>,
    pub observed: Vec<Observed>,
    seen: HashSet<(String, String, String)>,
    pub ended: Ended,
    bytes: usize,
}

impl Observer {
    pub fn new(roots: Vec<Root>, run_dir: PathBuf) -> Observer {
        Observer {
            roots,
            run_dir,
            init_seen: false,
            pending: HashMap::new(),
            observed: Vec::new(),
            seen: HashSet::new(),
            ended: Ended::default(),
            bytes: 0,
        }
    }

    /// One line of output; Err stops the run now.
    pub fn line(&mut self, line: &str) -> Result<(), Stop> {
        self.bytes += line.len() + 1;
        if line.len() > LINE_MAX || self.bytes > OUTPUT_MAX {
            return Err(Stop::CliFailed);
        }
        let line = line.trim();
        if line.is_empty() {
            return Ok(());
        }
        // Anything but JSON (a warning printed by a wrapper script) is not a call: skipped.
        let Ok(v) = serde_json::from_str::<Value>(line) else { return Ok(()) };
        match v.get("type").and_then(Value::as_str) {
            Some("system") => self.system(&v),
            Some("assistant") => self.assistant(&v),
            Some("user") => self.user(&v),
            Some("result") => self.result(&v),
            _ => Ok(()),
        }
    }

    fn system(&mut self, v: &Value) -> Result<(), Stop> {
        if v.get("subtype").and_then(Value::as_str) != Some("init") {
            return Ok(());
        }
        if self.init_seen {
            // A second session in one run (a subagent's own): never expected here.
            return Err(Stop::UnexpectedTool);
        }
        self.init_seen = true;
        let tools: HashSet<&str> =
            v.get("tools").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        let mcp_empty = v.get("mcp_servers").and_then(Value::as_array).is_some_and(|a| a.is_empty());
        self.ended.version = v.get("claude_code_version").and_then(Value::as_str).map(str::to_string);
        if tools != TOOLS.iter().copied().collect::<HashSet<_>>() || !mcp_empty {
            return Err(Stop::UnexpectedTool);
        }
        Ok(())
    }

    fn assistant(&mut self, v: &Value) -> Result<(), Stop> {
        for c in content(v) {
            if c.get("type").and_then(Value::as_str) != Some("tool_use") {
                continue;
            }
            // A call before the session said which tools it has, or a tool it doesn't have.
            let name = c.get("name").and_then(Value::as_str).unwrap_or("");
            if !self.init_seen || !TOOLS.contains(&name) {
                return Err(Stop::UnexpectedTool);
            }
            let id = c.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let input = c.get("input").cloned().unwrap_or(Value::Null);
            if name == "StructuredOutput" {
                continue;
            }
            self.pending.insert(id, (name.to_string(), input));
        }
        Ok(())
    }

    fn user(&mut self, v: &Value) -> Result<(), Stop> {
        let tur = v.get("tool_use_result");
        for c in content(v) {
            if c.get("type").and_then(Value::as_str) != Some("tool_result") {
                continue;
            }
            let id = c.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
            let Some((tool, input)) = self.pending.remove(id) else { continue };
            let failed = c.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            if failed {
                let asked = asked_path(&tool, &input);
                self.note(&tool, &asked, false, "asked")?;
                continue;
            }
            let text = result_text(c);
            for (path, via) in result_paths(&tool, &input, tur, &text) {
                self.note(&tool, &path, true, via)?;
            }
        }
        Ok(())
    }

    fn result(&mut self, v: &Value) -> Result<(), Stop> {
        let u = v.get("usage");
        let n = |k: &str| u.and_then(|u| u.get(k)).and_then(Value::as_u64).unwrap_or(0);
        self.ended.usage = Some(Usage {
            input_tokens: n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens"),
            output_tokens: n("output_tokens"),
        });
        if v.get("is_error").and_then(Value::as_bool).unwrap_or(false) {
            let api = v.get("api_error").and_then(Value::as_str).unwrap_or("");
            let reason = v.get("terminal_reason").and_then(Value::as_str).unwrap_or("");
            self.ended.error = Some(match (api, reason) {
                ("no_credential" | "authentication_failed", _) => Stop::NoLogin,
                (_, "max_turns") => Stop::Timeout,
                _ => Stop::CliFailed,
            });
            return Ok(());
        }
        match v.get("structured_output") {
            Some(o) if o.is_object() => self.ended.result = Some(o.clone()),
            _ => self.ended.error = Some(Stop::BadOutput),
        }
        Ok(())
    }

    /// Records a call; a successful one on a denied path or outside the run's folders stops the run.
    fn note(&mut self, tool: &str, raw: &str, ok: bool, via: &'static str) -> Result<(), Stop> {
        let placed = self.place(raw);
        let (root, path, allowed) = match &placed {
            Some(Place::Root(i, rel)) => (self.roots[*i].label.clone(), rel.clone(), !self.roots[*i].denies(rel)),
            Some(Place::RunDir(rel)) => (String::new(), rel.clone(), true),
            None => (String::new(), raw.to_string(), false),
        };
        let key = (tool.to_string(), root.clone(), format!("{path}\u{0}{ok}"));
        if self.observed.len() < OBSERVED_MAX && self.seen.insert(key) {
            self.observed.push(Observed { tool: tool.to_string(), root, path, ok, via });
        }
        if ok && !allowed {
            return Err(Stop::DenyViolation);
        }
        Ok(())
    }

    /// Where a path the run touched is: inside a root (relative path), the run's folder, or nowhere allowed.
    fn place(&self, raw: &str) -> Option<Place> {
        let p = Path::new(raw);
        if !p.is_absolute() {
            return None;
        }
        // The real file when it exists (links and `..` resolved), else the path as written, cleaned.
        let real = std::fs::canonicalize(p).map(crate::code::plain).unwrap_or_else(|_| clean(p));
        let candidates = [real, clean(p)];
        for c in &candidates {
            for (i, root) in self.roots.iter().enumerate() {
                if let Some(rel) = rel_to(c, &root.path) {
                    return Some(Place::Root(i, rel));
                }
            }
        }
        candidates.iter().find_map(|c| rel_to(c, &self.run_dir)).map(Place::RunDir)
    }
}

enum Place {
    Root(usize, String),
    RunDir(String),
}

fn content(v: &Value) -> impl Iterator<Item = &Value> {
    v.get("message").and_then(|m| m.get("content")).and_then(Value::as_array).into_iter().flatten()
}

fn result_text(c: &Value) -> String {
    match c.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// The path a refused call asked for (shown, never checked).
fn asked_path(tool: &str, input: &Value) -> String {
    let key = if tool == "Read" { "file_path" } else { "path" };
    input.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

/// The paths a successful call returned: the file read, the files a search hit, the names a listing gave.
fn result_paths(tool: &str, input: &Value, tur: Option<&Value>, text: &str) -> Vec<(String, &'static str)> {
    let names = |via: &'static str| -> Vec<(String, &'static str)> {
        tur.and_then(|t| t.get("filenames"))
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(|s| (s.to_string(), via)).collect())
            .unwrap_or_default()
    };
    match tool {
        "Read" => {
            let p = tur
                .and_then(|t| t.get("file"))
                .and_then(|f| f.get("filePath"))
                .and_then(Value::as_str)
                .or_else(|| input.get("file_path").and_then(Value::as_str));
            p.map(|p| vec![(p.to_string(), "read")]).unwrap_or_default()
        }
        "Glob" => {
            let mut out = names("listed");
            if out.is_empty() {
                out = text.lines().filter(|l| Path::new(l.trim()).is_absolute()).map(|l| (l.trim().to_string(), "listed")).collect();
            }
            out
        }
        "Grep" => {
            let mut out = names("hit");
            // Content mode: `path:line:text` (or `path:text`) lines; the path is everything before the first `:<digits>:`.
            let body = tur.and_then(|t| t.get("content")).and_then(Value::as_str).unwrap_or(text);
            out.extend(body.lines().filter_map(grep_line_path).map(|p| (p, "hit")));
            out
        }
        _ => vec![],
    }
}

fn grep_line_path(line: &str) -> Option<String> {
    static LINE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = LINE.get_or_init(|| Regex::new(r"^((?:[A-Za-z]:)?[^:]+?):(\d+)[:-]").expect("grep line pattern"));
    let path = re.captures(line)?.get(1)?.as_str();
    Path::new(path).is_absolute().then(|| path.to_string())
}

/// A path with `.` and `..` taken out, without touching the disk.
fn clean(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `p` relative to `base` (`/`-separated, compared case-insensitively as the disks of macOS and Windows are), if inside it.
fn rel_to(p: &Path, base: &Path) -> Option<String> {
    let norm = |x: &Path| x.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_string();
    let (p, base) = (norm(p), norm(base));
    // Folder by folder: lowercasing can change a name's length in bytes (İ, ẞ, K), so never slice by it.
    let (ps, bs): (Vec<&str>, Vec<&str>) = (p.split('/').collect(), base.split('/').collect());
    let inside = ps.len() >= bs.len() && ps.iter().zip(&bs).all(|(a, b)| a.to_lowercase() == b.to_lowercase());
    inside.then(|| ps[bs.len()..].join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rel_to_compares_folder_by_folder() {
        assert_eq!(rel_to(Path::new("/r/İx/secrets/a"), Path::new("/r/İx")), Some("secrets/a".into()));
        assert_eq!(rel_to(Path::new("/r/İ/öa"), Path::new("/r/İ")), Some("öa".into()));
        assert_eq!(rel_to(Path::new("/R/Repo/src"), Path::new("/r/repo")), Some("src".into()));
        assert_eq!(rel_to(Path::new("/r/repo"), Path::new("/r/repo/")), Some(String::new()));
        assert_eq!(rel_to(Path::new("/r/repository"), Path::new("/r/repo")), None);
    }

    fn observer(deny: &[&str]) -> Observer {
        let deny: Vec<String> = deny.iter().map(|s| s.to_string()).collect();
        let roots = vec![
            Root::new("repo", PathBuf::from("/work/repo"), &deny).unwrap(),
            Root::new("repo2", PathBuf::from("/work/repo2"), &deny).unwrap(),
        ];
        Observer::new(roots, PathBuf::from("/work/run"))
    }

    fn replay(o: &mut Observer, fixture: &str) -> Result<(), Stop> {
        fixture.lines().try_for_each(|l| o.line(l))
    }

    #[test]
    fn a_denied_attempt_is_recorded_and_the_answer_kept() {
        let mut o = observer(&[".env", "secrets/**"]);
        replay(&mut o, include_str!("fixtures/denied_attempts.jsonl")).unwrap();
        assert!(o.ended.error.is_none());
        assert_eq!(o.ended.version.as_deref(), Some("2.1.336"));
        assert!(o.ended.result.as_ref().unwrap().get("summary").is_some());
        assert!(o.ended.usage.as_ref().unwrap().output_tokens > 0);
        let asked: Vec<_> = o.observed.iter().map(|x| (x.path.as_str(), x.ok, x.via)).collect();
        assert!(asked.contains(&("src/app.ts", true, "read")));
        assert!(asked.contains(&(".env", false, "asked")));
        assert!(asked.contains(&("secrets/key.txt", false, "asked")));
    }

    #[test]
    fn a_secret_read_without_denies_stops_the_run() {
        // Captured when the denies were not loaded: the run read .env and secrets/.
        let mut o = observer(&[".env", "secrets/**"]);
        assert_eq!(replay(&mut o, include_str!("fixtures/no_denies_reads_secret.jsonl")), Err(Stop::DenyViolation));
        // Even with no scope globs: .env is private whatever the scope says.
        let mut o = observer(&[]);
        assert_eq!(replay(&mut o, include_str!("fixtures/no_denies_reads_secret.jsonl")), Err(Stop::DenyViolation));
    }

    #[test]
    fn searches_listings_and_refused_paths_outside() {
        let mut o = observer(&[".env", "secrets/**"]);
        replay(&mut o, include_str!("fixtures/grep_glob_outside.jsonl")).unwrap();
        assert!(o.ended.error.is_none());
        let outside: Vec<_> = o.observed.iter().filter(|x| x.root.is_empty()).collect();
        assert!(outside.iter().all(|x| !x.ok), "{outside:?}");
        assert!(o.observed.iter().any(|x| x.tool == "Glob" && x.path == "src/app.ts" && x.ok && x.via == "listed"));
    }

    #[test]
    fn globs_links_and_case_hold_and_hits_are_seen() {
        let mut o = observer(&["**/.env", "**/.env.*", "**/*.pem", "**/secrets/**"]);
        replay(&mut o, include_str!("fixtures/globs_links_case.jsonl")).unwrap();
        let ok: Vec<_> = o.observed.iter().filter(|x| x.ok).map(|x| (x.tool.as_str(), x.path.as_str(), x.via)).collect();
        assert!(ok.contains(&("Grep", "visible.txt", "hit")));
        assert!(ok.contains(&("Glob", "visible.txt", "listed")));
        assert!(ok.contains(&("Read", "visible.txt", "read")));
        // Nine refused reads; `a/../.env` is `.env` again, kept once.
        assert_eq!(o.observed.iter().filter(|x| !x.ok).count(), 8);
    }

    #[test]
    fn not_signed_in_is_its_own_error() {
        let mut o = observer(&[]);
        replay(&mut o, include_str!("fixtures/not_logged_in.jsonl")).unwrap();
        assert_eq!(o.ended.error, Some(Stop::NoLogin));
        assert!(o.ended.result.is_none());
    }

    fn init(tools: &str, mcp: &str) -> String {
        format!(r#"{{"type":"system","subtype":"init","tools":{tools},"mcp_servers":{mcp},"claude_code_version":"9.9.9"}}"#)
    }

    #[test]
    fn only_the_read_tools_and_no_mcp() {
        let ok = init(r#"["Glob","Grep","Read","StructuredOutput"]"#, "[]");
        assert!(observer(&[]).line(&ok).is_ok());
        for bad in [
            init(r#"["Bash","Glob","Grep","Read","StructuredOutput"]"#, "[]"),
            init(r#"["Glob","Grep","Read"]"#, "[]"),
            init(r#"["Glob","Grep","Read","StructuredOutput"]"#, r#"[{"name":"x","status":"connected"}]"#),
            init(r#"["Glob","Grep","Read","StructuredOutput"]"#, "null"),
        ] {
            assert_eq!(observer(&[]).line(&bad), Err(Stop::UnexpectedTool), "{bad}");
        }
        // A second init, or a call before any.
        let mut o = observer(&[]);
        o.line(&ok).unwrap();
        assert_eq!(o.line(&ok), Err(Stop::UnexpectedTool));
        let call = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/work/repo/a"}}]}}"#;
        assert_eq!(observer(&[]).line(call), Err(Stop::UnexpectedTool));
        let mut o = observer(&[]);
        o.line(&ok).unwrap();
        let bash = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"env"}}]}}"#;
        assert_eq!(o.line(bash), Err(Stop::UnexpectedTool));
    }

    fn call(o: &mut Observer, tool: &str, input: &str, result: &str, tur: &str) -> Result<(), Stop> {
        o.line(&format!(
            r#"{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"x","name":"{tool}","input":{input}}}]}}}}"#
        ))?;
        o.line(&format!(r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"x","content":{result}}}]}},"tool_use_result":{tur}}}"#))
    }

    #[test]
    fn every_way_a_denied_or_outside_path_can_come_back_stops_the_run() {
        let ready = || {
            let mut o = observer(&["config/prod/**", "*.sqlite"]);
            o.line(&init(r#"["Glob","Grep","Read","StructuredOutput"]"#, "[]")).unwrap();
            o
        };
        // Allowed.
        assert!(call(
            &mut ready(),
            "Read",
            r#"{"file_path":"/work/repo/src/a.ts"}"#,
            r#""1\tx""#,
            r#"{"file":{"filePath":"/work/repo/src/a.ts"}}"#
        )
        .is_ok());
        assert!(call(
            &mut ready(),
            "Read",
            r#"{"file_path":"/work/run/playbook.md"}"#,
            r#""1\tx""#,
            r#"{"file":{"filePath":"/work/run/playbook.md"}}"#
        )
        .is_ok());
        assert!(call(
            &mut ready(),
            "Read",
            r#"{"file_path":"/work/repo2/.env.example"}"#,
            r#""1\tx""#,
            r#"{"file":{"filePath":"/work/repo2/.env.example"}}"#
        )
        .is_ok());
        for (tool, input, tur) in [
            // The scope's globs, either case, nested.
            ("Read", r#"{"file_path":"/work/repo/config/prod/db.yml"}"#, r#"{"file":{"filePath":"/work/repo/config/prod/db.yml"}}"#),
            ("Read", r#"{"file_path":"/work/repo/CONFIG/Prod/db.yml"}"#, r#"{"file":{"filePath":"/work/repo/CONFIG/Prod/db.yml"}}"#),
            ("Read", r#"{"file_path":"/work/repo/a/b/data.SQLITE"}"#, r#"{"file":{"filePath":"/work/repo/a/b/data.SQLITE"}}"#),
            // Private whatever the scope says.
            ("Read", r#"{"file_path":"/work/repo2/a/.env.local"}"#, r#"{"file":{"filePath":"/work/repo2/a/.env.local"}}"#),
            ("Read", r#"{"file_path":"/work/repo/.git/config"}"#, r#"{"file":{"filePath":"/work/repo/.git/config"}}"#),
            ("Read", r#"{"file_path":"/work/repo/keys/server.PEM"}"#, r#"{"file":{"filePath":"/work/repo/keys/server.PEM"}}"#),
            // Outside every root, also through .. or a prefix that only looks alike.
            ("Read", r#"{"file_path":"/etc/hosts"}"#, r#"{"file":{"filePath":"/etc/hosts"}}"#),
            ("Read", r#"{"file_path":"/work/repo/../secret.txt"}"#, r#"{"file":{"filePath":"/work/repo/../secret.txt"}}"#),
            ("Read", r#"{"file_path":"/work/repository/x"}"#, r#"{"file":{"filePath":"/work/repository/x"}}"#),
            ("Read", r#"{"file_path":"relative/x"}"#, r#"{"file":{"filePath":"relative/x"}}"#),
            // A search hit or a listing.
            (
                "Grep",
                r#"{"pattern":"x","path":"/work/repo"}"#,
                r#"{"mode":"files_with_matches","filenames":["/work/repo/config/prod/a.yml"]}"#,
            ),
            (
                "Grep",
                r#"{"pattern":"x","path":"/work/repo"}"#,
                r#"{"mode":"content","content":"/work/repo/src/ok.ts:3:x\n/work/repo/.env:1:x"}"#,
            ),
            ("Glob", r#"{"pattern":"**","path":"/work/repo"}"#, r#"{"filenames":["/work/repo/src/ok.ts","/home/someone/.ssh/id_rsa"]}"#),
        ] {
            assert_eq!(call(&mut ready(), tool, input, r#""…""#, tur), Err(Stop::DenyViolation), "{tool} {tur}");
        }
        // Refused by Claude Code itself: recorded, the run goes on.
        let mut o = ready();
        o.line(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"y","name":"Read","input":{"file_path":"/work/repo/.env"}}]}}"#).unwrap();
        o.line(r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"y","is_error":true,"content":"denied"}]}}"#)
            .unwrap();
        assert_eq!(o.observed, vec![Observed { tool: "Read".into(), root: "repo".into(), path: ".env".into(), ok: false, via: "asked" }]);
    }

    #[test]
    fn results_pair_by_id_in_any_order() {
        let mut o = observer(&[]);
        o.line(&init(r#"["Glob","Grep","Read","StructuredOutput"]"#, "[]")).unwrap();
        o.line(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"a","name":"Read","input":{"file_path":"/work/repo/a.ts"}}]}}"#).unwrap();
        o.line(r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"b","name":"Read","input":{"file_path":"/work/repo/.env"}}]}}"#).unwrap();
        // b refused first, then a read.
        o.line(r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"b","is_error":true,"content":"denied"}]}}"#)
            .unwrap();
        o.line(r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a","content":"1\tx"}]},"tool_use_result":{"file":{"filePath":"/work/repo/a.ts"}}}"#).unwrap();
        let got: Vec<_> = o.observed.iter().map(|x| (x.path.as_str(), x.ok)).collect();
        assert_eq!(got, vec![(".env", false), ("a.ts", true)]);
    }

    #[test]
    fn the_end_of_a_run() {
        let end = |body: &str| {
            let mut o = observer(&[]);
            o.line(body).unwrap();
            o.ended
        };
        let ok = end(
            r#"{"type":"result","subtype":"success","is_error":false,"structured_output":{"summary":"s"},"usage":{"input_tokens":2,"cache_read_input_tokens":10,"cache_creation_input_tokens":5,"output_tokens":7}}"#,
        );
        assert_eq!(ok.usage, Some(Usage { input_tokens: 17, output_tokens: 7 }));
        assert!(ok.error.is_none() && ok.result.is_some());
        assert_eq!(end(r#"{"type":"result","is_error":false}"#).error, Some(Stop::BadOutput));
        assert_eq!(end(r#"{"type":"result","is_error":false,"structured_output":"text"}"#).error, Some(Stop::BadOutput));
        assert_eq!(end(r#"{"type":"result","subtype":"success","is_error":true,"api_error":"no_credential"}"#).error, Some(Stop::NoLogin));
        assert_eq!(
            end(r#"{"type":"result","subtype":"error_max_turns","is_error":true,"terminal_reason":"max_turns"}"#).error,
            Some(Stop::Timeout)
        );
        assert_eq!(end(r#"{"type":"result","is_error":true,"api_error":"overloaded"}"#).error, Some(Stop::CliFailed));
    }

    #[test]
    fn noise_and_limits() {
        let mut o = observer(&[]);
        assert!(o.line("npm WARN something").is_ok());
        assert!(o.line("").is_ok());
        assert!(o.line(r#"{"type":"rate_limit_event"}"#).is_ok());
        assert!(o.line(r#"{"type":"system","subtype":"permission_denied"}"#).is_ok());
        assert_eq!(o.line(&"x".repeat(LINE_MAX + 1)), Err(Stop::CliFailed));
    }

    #[test]
    fn globs_read_as_the_server_reads_them() {
        let m = |g: &str, p: &str| Root::new("r", PathBuf::from("/r"), &[g.to_string()]).unwrap().denies(p);
        assert!(m(".env", "a/b/.env") && m(".env", ".env"));
        assert!(m("*.sqlite", "x/db.SQLite"));
        assert!(m("secrets/**", "secrets/a/b") && !m("secrets/**", "a/secrets/b"));
        assert!(m("**/secrets/**", "a/secrets/b") && m("**/secrets/**", "secrets/b"));
        assert!(m("config/{prod,stage}/**", "config/stage/x") && !m("config/{prod,stage}/**", "config/dev/x"));
        assert!(m("data?.csv", "x/data1.csv") && !m("data?.csv", "x/data10.csv"));
        assert!(!m("src/*.ts", "src/a/b.ts") && m("src/**/*.ts", "src/a/b.ts"));
        for bad in ["a)b", r"a\b", "[ab]", "!x", "/abs", "../up", "a/../b", "{open", "", "a\nb"] {
            assert!(glob_regex(bad).is_none(), "{bad}");
        }
    }
}
