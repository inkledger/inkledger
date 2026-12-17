//! `inkledger work …`: issue work from a shell (docs/native.md §2), the same calls as the MCP
//! tools (agent.rs) with the same linked server and stored key (Keychain, Credential Manager), for scripts and hooks.
//!
//! - `work save-plan --key K --file F [--connection N] [--pending] [--source-id S] [--session-id I] [--session-title T] [--project P] [--repo R] [--account A] [--timeout SECS]`
//!   prints one line `outcome<TAB>number<TAB>id` (exit 0), or an error line on stderr (exit 1; 2 for a usage error).
//! - `work import --file F.json [--account A] [--timeout SECS]`: F is a JSON array of
//!   `{issueKey, connectionId?, issue?, items[]}`, each posted to POST work/import; one line per issue,
//!   `issueKey<TAB>created/updated/unchanged/skipped` (counts, e.g. `APP-1<TAB>2/0/5/1`; skipped: items the user
//!   removed from inkledger once, never brought back) or `issueKey<TAB>error<TAB>message`.
//!   Exit 0 when at least one issue was imported, 1 when none was.
//! - `work answers --key K [--connection N] [--since ISO] [--since-my-last-plan] [--account A] [--timeout SECS]`:
//!   the answers given to the questions of the issue's plans (GET work/answers), printed as one JSON line
//!   `{"count":N,"answers":[{planId, planNumber, topic, questionId, question, state, answer, answeredBy, answeredAt, via}]}`
//!   (answered questions only). --since-my-last-plan counts from the user's latest plan on the issue: ask before
//!   saving a new one. Exit 0, or 1 with an error line on stderr.
//!
//! `inkledger timer …` (run_timer), for the inkledger plugin's hooks (docs/work/agent-tracking.md):
//! - `timer status --session ID [--project NAME] [--account A]`: the timers the session tracks and the
//!   agent timers of the project left orphaned, one plain-text line each, nothing when there are none.
//!   Exit 0 also when no server is linked or answers (silent); 2 for a usage error.
//! - `timer activity-dir`: the folder of the sessions' activity files (the hooks touch the same files
//!   the MCP server reads); exit 1 when there is no home folder.

use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::agent::{
    activity_dir, current_project, load_links, pick, send, status_query, this_folder, valid_session, with_folder, without_repo,
    DEFAULT_TIMEOUT,
};

/// How long save-plan waits for the server unless told (it runs in a hook: quick or not at all).
const SAVE_PLAN_TIMEOUT: u64 = 6;

const USAGE: &str = "usage: inkledger work save-plan --key K --file F [--connection N] [--pending] [--source-id S] [--session-id I] [--session-title T] [--project P] [--repo R] [--account A] [--timeout SECS]\n       inkledger work import --file F.json [--account A] [--timeout SECS]\n       inkledger work answers --key K [--connection N] [--since ISO] [--since-my-last-plan] [--account A] [--timeout SECS]";

#[derive(Debug, PartialEq)]
pub struct SavePlan {
    pub key: String,
    pub file: String,
    pub connection: Option<u64>,
    pub pending: bool,
    pub source_id: Option<String>,
    pub session_id: Option<String>,
    pub session_title: Option<String>,
    pub project: Option<String>,
    /// The folder's git remote (who else may see the folder is decided by it; credentials are never kept).
    pub repo: Option<String>,
    pub account: Option<String>,
    pub timeout: Duration,
}

#[derive(Debug, PartialEq)]
pub struct Import {
    pub file: String,
    pub account: Option<String>,
    pub timeout: Duration,
}

#[derive(Debug, PartialEq)]
pub struct Answers {
    pub key: String,
    pub connection: Option<u64>,
    pub since: Option<String>,
    pub since_my_last_plan: bool,
    pub account: Option<String>,
    pub timeout: Duration,
}

#[derive(Debug, PartialEq)]
pub enum Command {
    SavePlan(SavePlan),
    Import(Import),
    Answers(Answers),
}

/// Options that take no value.
const FLAGS: &[&str] = &["pending", "since-my-last-plan"];

/// The command line after `work`, or what is wrong with it.
pub fn parse(args: &[String]) -> Result<Command, String> {
    let (sub, rest) = args.split_first().ok_or_else(|| USAGE.to_string())?;
    let mut opts: Map<String, Value> = Map::new();
    let mut it = rest.iter();
    while let Some(a) = it.next() {
        let name = a.strip_prefix("--").ok_or_else(|| format!("unexpected argument {a}\n{USAGE}"))?;
        if FLAGS.contains(&name) {
            opts.insert(name.into(), Value::Bool(true));
            continue;
        }
        let v = it.next().ok_or_else(|| format!("--{name} needs a value\n{USAGE}"))?;
        opts.insert(name.into(), Value::String(v.clone()));
    }
    let take = |k: &str| opts.get(k).and_then(Value::as_str).map(str::to_string);
    let known: &[&str] = match sub.as_str() {
        "save-plan" => {
            &["key", "file", "connection", "pending", "source-id", "session-id", "session-title", "project", "repo", "account", "timeout"]
        }
        "import" => &["file", "account", "timeout"],
        "answers" => &["key", "connection", "since", "since-my-last-plan", "account", "timeout"],
        other => return Err(format!("unknown command work {other}\n{USAGE}")),
    };
    if let Some(k) = opts.keys().find(|k| !known.contains(&k.as_str())) {
        return Err(format!("unknown option --{k} for work {sub}\n{USAGE}"));
    }
    let need = |k: &str| take(k).filter(|v| !v.trim().is_empty()).ok_or_else(|| format!("--{k} is required\n{USAGE}"));
    let secs = |default: u64| -> Result<Duration, String> {
        match take("timeout") {
            None => Ok(Duration::from_secs(default)),
            Some(v) => v
                .parse::<u64>()
                .ok()
                .filter(|s| (1..=3600).contains(s))
                .map(Duration::from_secs)
                .ok_or_else(|| format!("--timeout must be a number of seconds (1-3600), not {v}")),
        }
    };
    let connection = || -> Result<Option<u64>, String> {
        match take("connection") {
            None => Ok(None),
            Some(v) => {
                Ok(Some(v.parse::<u64>().ok().filter(|n| *n > 0).ok_or_else(|| format!("--connection must be a connection id, not {v}"))?))
            }
        }
    };
    Ok(match sub.as_str() {
        "save-plan" => Command::SavePlan(SavePlan {
            key: need("key")?,
            file: need("file")?,
            connection: connection()?,
            pending: opts.contains_key("pending"),
            source_id: take("source-id"),
            session_id: take("session-id"),
            session_title: take("session-title"),
            project: take("project"),
            repo: take("repo").and_then(|r| crate::agent::remote_without_credentials(&r)),
            account: take("account"),
            timeout: secs(SAVE_PLAN_TIMEOUT)?,
        }),
        "answers" => Command::Answers(Answers {
            key: need("key")?,
            connection: connection()?,
            since: match take("since") {
                None => None,
                Some(v) if iso_time(&v) => Some(v),
                Some(v) => return Err(format!("--since must be an ISO time such as 2026-11-02T09:00:00Z, not {v}")),
            },
            since_my_last_plan: opts.contains_key("since-my-last-plan"),
            account: take("account"),
            timeout: secs(DEFAULT_TIMEOUT.as_secs())?,
        }),
        _ => Command::Import(Import { file: need("file")?, account: take("account"), timeout: secs(DEFAULT_TIMEOUT.as_secs())? }),
    })
}

/// An ISO date and time with its offset, as the server reads `since` (2026-11-02T09:00:00Z, …+01:00).
fn iso_time(s: &str) -> bool {
    let b = s.as_bytes();
    let digits = |r: std::ops::Range<usize>| b.get(r).is_some_and(|d| d.iter().all(u8::is_ascii_digit));
    b.len() >= 20
        && digits(0..4)
        && b[4] == b'-'
        && digits(5..7)
        && b[7] == b'-'
        && digits(8..10)
        && b[10] == b'T'
        && digits(11..13)
        && b[13] == b':'
        && digits(14..16)
        && (s.ends_with('Z') || s[16..].contains('+') || s[16..].contains('-'))
}

/// The query of GET work/answers.
pub fn answers_query(a: &Answers) -> Vec<(&'static str, String)> {
    let mut q = vec![("key", a.key.clone())];
    if let Some(c) = a.connection {
        q.push(("connection", c.to_string()));
    }
    if let Some(s) = &a.since {
        q.push(("since", s.clone()));
    }
    if a.since_my_last_plan {
        q.push(("sinceMyLastPlan", "1".into()));
    }
    q
}

/// answers' line: the answered questions of the server's plans, flat, and how many.
pub fn answers_line(answer: &Value) -> Result<String, String> {
    let plans = answer.get("plans").and_then(Value::as_array).ok_or("the server's answer has no plans: update the inkledger server.")?;
    let mut out = Vec::new();
    for p in plans {
        for q in p.get("questions").and_then(Value::as_array).into_iter().flatten() {
            if q.get("answeredAt").is_none_or(Value::is_null) {
                continue;
            }
            out.push(json!({
                "planId": p.get("id"),
                "planNumber": p.get("number"),
                "topic": p.get("topic"),
                "questionId": q.get("id"),
                "question": q.get("text"),
                "state": q.get("state"),
                "answer": q.get("answer"),
                "answeredBy": q.get("answeredBy"),
                "answeredAt": q.get("answeredAt"),
                "via": q.get("via"),
            }));
        }
    }
    Ok(json!({ "count": out.len(), "answers": out }).to_string())
}

/// The body of POST work/plan for a plan's text.
pub fn plan_body(p: &SavePlan, text: String) -> Value {
    let mut body = json!({ "issueKey": p.key, "text": text });
    let mut session = Map::new();
    for (k, v) in [("id", &p.session_id), ("title", &p.session_title), ("project", &p.project), ("repo", &p.repo)] {
        if let Some(v) = v {
            session.insert(k.into(), Value::String(v.clone()));
        }
    }
    if !session.is_empty() {
        body["session"] = Value::Object(session);
    }
    if let Some(c) = p.connection {
        body["connectionId"] = json!(c);
    }
    if p.pending {
        body["pending"] = json!(true);
    }
    if let Some(s) = &p.source_id {
        body["sourceId"] = json!(s);
    }
    body
}

/// save-plan's line: outcome, number, id.
pub fn plan_line(answer: &Value) -> Result<String, String> {
    let outcome = answer.get("outcome").and_then(Value::as_str);
    let number = answer.pointer("/item/number").and_then(Value::as_u64);
    let id = answer.pointer("/item/id").and_then(Value::as_str);
    match (outcome, number, id) {
        (Some(o), Some(n), Some(i)) => Ok(format!("{o}\t{n}\t{i}")),
        _ => Err("the server's answer has no outcome, number and id: update the inkledger server.".into()),
    }
}

/// import's line for one issue, from the server's answer.
pub fn import_line(key: &str, answer: &Result<Value, String>) -> String {
    match answer {
        Ok(v) => {
            let n = |k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
            format!("{key}\t{}/{}/{}/{}", n("created"), n("updated"), n("unchanged"), n("skipped"))
        }
        Err(e) => format!("{key}\terror\t{}", one_line(e)),
    }
}

/// A message on one line (a tab or newline would break the columns).
fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The issue entries of an import file, or why it can't be read as one.
pub fn import_entries(text: &str) -> Result<Vec<Value>, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("the file is not JSON: {e}"))?;
    match v {
        Value::Array(a) if !a.is_empty() => Ok(a),
        Value::Array(_) => Err("the file holds no issue to import".into()),
        _ => Err("the file must hold a JSON array of {issueKey, connectionId?, issue?, items[]}".into()),
    }
}

fn read(path: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|e| format!("{path} can't be read: {e}"))
}

async fn save_plan(p: SavePlan) -> Result<String, String> {
    let text = read(&p.file)?;
    let links = load_links();
    let link = pick(&links, p.account.as_deref())?;
    // The folder it was written in, where the command line names none (a hook runs in the session's folder).
    let (name, remote) = this_folder();
    let body = with_folder(plan_body(&p, text), name, remote);
    let answer = match send(link, reqwest::Method::POST, "work/plan", &[], Some(&body), p.timeout).await {
        // A server from before plans recorded their repository refuses the field: the same save without it.
        Err(e) if body.pointer("/session/repo").is_some() && e.contains("repo") => {
            send(link, reqwest::Method::POST, "work/plan", &[], Some(&without_repo(body)), p.timeout).await?
        }
        out => out?,
    };
    plan_line(&answer)
}

async fn answers(a: Answers) -> Result<String, String> {
    let links = load_links();
    let link = pick(&links, a.account.as_deref())?;
    let answer = send(link, reqwest::Method::GET, "work/answers", &answers_query(&a), None, a.timeout).await?;
    answers_line(&answer)
}

/// Each issue posted in turn: its line, and whether it went in.
async fn import(i: Import) -> Result<Vec<(String, bool)>, String> {
    let entries = import_entries(&read(&i.file)?)?;
    let links = load_links();
    let link = pick(&links, i.account.as_deref())?;
    let mut lines = Vec::new();
    for e in entries {
        let key = e.get("issueKey").and_then(Value::as_str).map(str::to_string);
        let answer = match &key {
            None => Err("an entry has no issueKey".to_string()),
            Some(_) => send(link, reqwest::Method::POST, "work/import", &[], Some(&e), i.timeout).await,
        };
        lines.push((import_line(key.as_deref().unwrap_or("?"), &answer), answer.is_ok()));
    }
    Ok(lines)
}

/// Runs `inkledger work …` with the arguments after `work`: the process's exit code.
pub fn run(args: Vec<String>) -> i32 {
    let cmd = match parse(&args) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("inkledger work: {e}");
            return 2;
        }
    };
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("inkledger work: {e}");
            return 1;
        }
    };
    match cmd {
        Command::SavePlan(p) => match rt.block_on(save_plan(p)) {
            Ok(line) => {
                println!("{line}");
                0
            }
            Err(e) => {
                eprintln!("inkledger work save-plan: {}", one_line(&e));
                1
            }
        },
        Command::Answers(a) => match rt.block_on(answers(a)) {
            Ok(line) => {
                println!("{line}");
                0
            }
            Err(e) => {
                eprintln!("inkledger work answers: {}", one_line(&e));
                1
            }
        },
        Command::Import(i) => match rt.block_on(import(i)) {
            Ok(lines) => {
                for (line, _) in &lines {
                    println!("{line}");
                }
                if lines.iter().any(|(_, ok)| *ok) {
                    0
                } else {
                    1
                }
            }
            Err(e) => {
                eprintln!("inkledger work import: {}", one_line(&e));
                1
            }
        },
    }
}

// ---------------------------------------------------------------------------
// inkledger timer …: the agent timers for the plugin's hooks (quick, and silent when it can't say)

/// How long timer status waits for the server (a SessionStart hook: quick or not at all).
const TIMER_STATUS_TIMEOUT: Duration = Duration::from_secs(3);

const TIMER_USAGE: &str = "usage: inkledger timer status --session ID [--project NAME] [--account A]\n       inkledger timer activity-dir";

#[derive(Debug, PartialEq)]
pub struct TimerStatus {
    pub session: String,
    pub project: Option<String>,
    pub account: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum TimerCommand {
    Status(TimerStatus),
    ActivityDir,
}

/// The command line after `timer`, or what is wrong with it.
pub fn parse_timer(args: &[String]) -> Result<TimerCommand, String> {
    let (sub, rest) = args.split_first().ok_or_else(|| TIMER_USAGE.to_string())?;
    match sub.as_str() {
        "activity-dir" if rest.is_empty() => Ok(TimerCommand::ActivityDir),
        "activity-dir" => Err(format!("timer activity-dir takes no argument\n{TIMER_USAGE}")),
        "status" => {
            let mut opts: Map<String, Value> = Map::new();
            let mut it = rest.iter();
            while let Some(a) = it.next() {
                let name = a.strip_prefix("--").ok_or_else(|| format!("unexpected argument {a}\n{TIMER_USAGE}"))?;
                if !["session", "project", "account"].contains(&name) {
                    return Err(format!("unknown option --{name} for timer status\n{TIMER_USAGE}"));
                }
                let v = it.next().ok_or_else(|| format!("--{name} needs a value\n{TIMER_USAGE}"))?;
                opts.insert(name.into(), Value::String(v.clone()));
            }
            let take = |k: &str| opts.get(k).and_then(Value::as_str).map(str::to_string);
            let session = take("session").ok_or_else(|| format!("--session is required\n{TIMER_USAGE}"))?;
            if !valid_session(&session) {
                return Err(format!("--session must be a session id (8-64 letters, digits, - or _), not {session}"));
            }
            Ok(TimerCommand::Status(TimerStatus { session, project: take("project"), account: take("account") }))
        }
        other => Err(format!("unknown command timer {other}\n{TIMER_USAGE}")),
    }
}

/// Seconds as hours and minutes ("1h 05m").
fn elapsed(secs: u64) -> String {
    format!("{}h {:02}m", secs / 3600, secs % 3600 / 60)
}

/// timer status' lines: the session's timers, then the project's orphaned ones; none when there are none.
pub fn status_lines(answer: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for (kind, list) in [("tracking", "tracking"), ("orphaned", "orphaned")] {
        for t in answer.get(list).and_then(Value::as_array).into_iter().flatten() {
            let s = |k: &str| t.get(k).and_then(Value::as_str).map(one_line).unwrap_or_default();
            let connection = t.get("connectionId").and_then(Value::as_u64).map(|c| format!(" [connection {c}]")).unwrap_or_default();
            let secs = t.get("elapsedSeconds").and_then(Value::as_u64).unwrap_or(0);
            out.push(format!("{kind} {}{connection}: {}, {}, {}", s("issueKey"), s("state"), elapsed(secs), s("ownerLabel")));
        }
    }
    out
}

async fn timer_status(t: TimerStatus) -> Result<Vec<String>, String> {
    let links = load_links();
    let link = pick(&links, t.account.as_deref())?;
    let project = t.project.unwrap_or_else(current_project);
    let answer = send(link, reqwest::Method::GET, "timers", &status_query(&t.session, &project), None, TIMER_STATUS_TIMEOUT).await?;
    Ok(status_lines(&answer))
}

/// Runs `inkledger timer …` with the arguments after `timer`: the process's exit code.
pub fn run_timer(args: Vec<String>) -> i32 {
    let cmd = match parse_timer(&args) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("inkledger timer: {e}");
            return 2;
        }
    };
    match cmd {
        TimerCommand::ActivityDir => match activity_dir() {
            Some(d) => {
                println!("{}", d.display());
                0
            }
            None => {
                eprintln!("inkledger timer activity-dir: the home folder can't be found");
                1
            }
        },
        // Silent when it can't say: a hook adds nothing rather than an error.
        TimerCommand::Status(t) => {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return 0 };
            if let Ok(lines) = rt.block_on(timer_status(t)) {
                for line in lines {
                    println!("{line}");
                }
            }
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(s: &[&str]) -> Vec<String> {
        s.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn reads_save_plan_with_its_defaults() {
        let Command::SavePlan(p) = parse(&args(&["save-plan", "--key", "APP-1", "--file", "/tmp/p.md"])).unwrap() else {
            panic!("not save-plan")
        };
        assert_eq!(
            (p.key.as_str(), p.file.as_str(), p.pending, p.connection, p.timeout),
            ("APP-1", "/tmp/p.md", false, None, Duration::from_secs(6))
        );
        let Command::SavePlan(p) = parse(&args(&[
            "save-plan",
            "--key",
            "APP-1",
            "--file",
            "f",
            "--connection",
            "3",
            "--pending",
            "--source-id",
            "s",
            "--session-id",
            "i",
            "--session-title",
            "t",
            "--project",
            "app",
            "--repo",
            "https://u:tok@github.com/acme/app.git",
            "--account",
            "Dev",
            "--timeout",
            "20",
        ]))
        .unwrap() else {
            panic!("not save-plan")
        };
        assert_eq!(p.timeout, Duration::from_secs(20));
        assert_eq!(
            plan_body(&p, "Plan".into()),
            json!({ "issueKey": "APP-1", "text": "Plan", "connectionId": 3, "pending": true, "sourceId": "s", "session": { "id": "i", "title": "t", "project": "app", "repo": "https://github.com/acme/app.git" } })
        );
    }

    #[test]
    fn refuses_a_bad_command_line() {
        assert!(parse(&args(&[])).is_err());
        assert!(parse(&args(&["save-plan", "--file", "f"])).unwrap_err().contains("--key is required"));
        assert!(parse(&args(&["save-plan", "--key", "A-1", "--file"])).unwrap_err().contains("needs a value"));
        assert!(parse(&args(&["save-plan", "--key", "A-1", "--file", "f", "--timeout", "0"])).unwrap_err().contains("--timeout"));
        assert!(parse(&args(&["save-plan", "--key", "A-1", "--file", "f", "--connection", "x"])).unwrap_err().contains("--connection"));
        assert!(parse(&args(&["import", "--file", "f", "--key", "A-1"])).unwrap_err().contains("unknown option --key"));
        assert!(parse(&args(&["delete", "--file", "f"])).unwrap_err().contains("unknown command"));
        assert!(parse(&args(&["import", "stray"])).unwrap_err().contains("unexpected argument"));
        assert_eq!(
            parse(&args(&["import", "--file", "v.json"])).unwrap(),
            Command::Import(Import { file: "v.json".into(), account: None, timeout: DEFAULT_TIMEOUT })
        );
    }

    #[test]
    fn prints_one_tab_separated_line() {
        assert_eq!(plan_line(&json!({ "outcome": "created", "item": { "number": 3, "id": "abc" } })).unwrap(), "created\t3\tabc");
        assert!(plan_line(&json!({ "ok": true })).is_err());
        assert_eq!(import_line("APP-1", &Ok(json!({ "created": 2, "updated": 0, "unchanged": 5, "skipped": 1 }))), "APP-1\t2/0/5/1");
        assert_eq!(import_line("APP-3", &Ok(json!({ "created": 0, "updated": 0, "unchanged": 3 }))), "APP-3\t0/0/3/0");
        assert_eq!(import_line("APP-2", &Err("APP-2 isn't in\tyour catalogue\n".into())), "APP-2\terror\tAPP-2 isn't in your catalogue");
    }

    #[test]
    fn reads_answers_and_prints_the_answered_questions_as_json() {
        let Command::Answers(a) = parse(&args(&[
            "answers",
            "--key",
            "APP-1",
            "--connection",
            "2",
            "--since",
            "2026-11-02T09:00:00Z",
            "--since-my-last-plan",
            "--timeout",
            "4",
        ]))
        .unwrap() else {
            panic!("not answers")
        };
        assert_eq!(a.timeout, Duration::from_secs(4));
        assert_eq!(
            answers_query(&a),
            vec![
                ("key", "APP-1".to_string()),
                ("connection", "2".into()),
                ("since", "2026-11-02T09:00:00Z".into()),
                ("sinceMyLastPlan", "1".into())
            ]
        );
        let Command::Answers(a) = parse(&args(&["answers", "--key", "APP-1"])).unwrap() else { panic!("not answers") };
        assert_eq!((a.since_my_last_plan, a.since, a.timeout), (false, None, DEFAULT_TIMEOUT));
        assert!(parse(&args(&["answers", "--since", "2026-11-02T09:00:00Z"])).unwrap_err().contains("--key is required"));
        assert!(parse(&args(&["answers", "--key", "A-1", "--since", "yesterday"])).unwrap_err().contains("--since"));
        assert!(parse(&args(&["answers", "--key", "A-1", "--file", "f"])).unwrap_err().contains("unknown option --file"));

        let server = json!({ "count": 1, "plans": [{ "id": "p1", "number": 2, "topic": "Export", "questions": [
            { "id": "q1", "text": "Which cache?", "state": "answered", "answer": "Redis", "answeredBy": "Bob", "answeredAt": "2026-11-02T10:00:00.000Z", "via": "work" },
            { "id": "q2", "text": "Keep the old one?", "state": "open", "answer": null, "answeredBy": null, "answeredAt": null, "via": null }
        ] }] });
        let line: Value = serde_json::from_str(&answers_line(&server).unwrap()).unwrap();
        assert_eq!(
            line,
            json!({ "count": 1, "answers": [{ "planId": "p1", "planNumber": 2, "topic": "Export", "questionId": "q1", "question": "Which cache?", "state": "answered", "answer": "Redis", "answeredBy": "Bob", "answeredAt": "2026-11-02T10:00:00.000Z", "via": "work" }] })
        );
        assert_eq!(answers_line(&json!({ "plans": [] })).unwrap(), r#"{"answers":[],"count":0}"#);
        assert!(answers_line(&json!({ "error": "x" })).is_err());
    }

    #[test]
    fn an_import_file_is_a_non_empty_array() {
        assert_eq!(import_entries(r#"[{"issueKey":"A-1","items":[]}]"#).unwrap().len(), 1);
        assert!(import_entries("[]").is_err());
        assert!(import_entries(r#"{"issueKey":"A-1"}"#).is_err());
        assert!(import_entries("nope").is_err());
    }

    #[test]
    fn reads_timer_status_and_activity_dir() {
        assert_eq!(
            parse_timer(&args(&["status", "--session", "5d0f9c2e-1b7a", "--project", "jtt", "--account", "Dev"])).unwrap(),
            TimerCommand::Status(TimerStatus { session: "5d0f9c2e-1b7a".into(), project: Some("jtt".into()), account: Some("Dev".into()) })
        );
        assert_eq!(
            parse_timer(&args(&["status", "--session", "abcdefgh"])).unwrap(),
            TimerCommand::Status(TimerStatus { session: "abcdefgh".into(), project: None, account: None })
        );
        assert_eq!(parse_timer(&args(&["activity-dir"])).unwrap(), TimerCommand::ActivityDir);
        assert!(parse_timer(&args(&[])).is_err());
        assert!(parse_timer(&args(&["activity-dir", "x"])).is_err());
        assert!(parse_timer(&args(&["status"])).unwrap_err().contains("--session is required"));
        assert!(parse_timer(&args(&["status", "--session", "../../etc"])).unwrap_err().contains("--session"));
        assert!(parse_timer(&args(&["status", "--session"])).unwrap_err().contains("needs a value"));
        assert!(parse_timer(&args(&["status", "--session", "abcdefgh", "--key", "A-1"])).unwrap_err().contains("unknown option --key"));
        assert!(parse_timer(&args(&["start"])).unwrap_err().contains("unknown command"));
        assert_eq!(run_timer(args(&["status", "--session", "bad"])), 2);
    }

    #[test]
    fn timer_status_prints_one_line_per_timer_and_nothing_when_none() {
        let answer = json!({
            "tracking": [{ "issueKey": "APP-1", "connectionId": 2, "state": "running", "elapsedSeconds": 3900, "owner": "agent", "ownerLabel": "Claude Code · jtt", "live": true }],
            "orphaned": [{ "issueKey": "APP-2", "connectionId": 2, "state": "running", "elapsedSeconds": 59, "owner": "agent", "ownerLabel": "Claude Code\n· jtt", "live": false }]
        });
        assert_eq!(
            status_lines(&answer),
            [
                "tracking APP-1 [connection 2]: running, 1h 05m, Claude Code · jtt",
                "orphaned APP-2 [connection 2]: running, 0h 00m, Claude Code · jtt"
            ]
        );
        assert!(status_lines(&json!({ "tracking": [], "orphaned": [] })).is_empty());
        assert!(status_lines(&json!({ "error": "x" })).is_empty());
    }
}
