//! The clones the user has at hand of the repositories the server keeps (docs/work/reference-code.md): who has
//! the code here reads it here. Looked for from the folder the agent was started in: the checkouts around it,
//! then two folders down, for two seconds at most. Only the repositories' ids ever go to the server, never a
//! path. git is asked with nothing of a repository's own settings that could run a program (code.rs), and
//! never goes to the network. A folder may come from anyone and say it is any repository: the agent is never
//! told to run git in one, and gets its names as data only.
use crate::code::git_command;
use crate::code_reading::as_data;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long the search may take, and a second look at what it found.
const TIME: Duration = Duration::from_secs(2);
/// Folders down from where the agent was started.
const DEPTH: usize = 2;
/// In the home folder these are the user's own, and macOS asks them before a program may look inside.
const PRIVATE_IN_HOME: &[&str] = &["Applications", "Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures", "Public"];

/// A repository of the server, as a clone is recognised by.
#[derive(Debug, Clone, PartialEq)]
pub struct Wanted {
    pub id: u64,
    /// The commit the server's copy is read at
    pub commit: Option<String>,
    /// Its address: host and path
    pub remotes: Vec<(String, String)>,
}

/// How a clone stands to the server's copy.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum State {
    /// What is checked out has the server's commit in it, on whatever branch: it is read, not the server's
    Fresh,
    /// It doesn't: the server's is read
    Old,
    /// It has the commit, but what is checked out left before it: the server's is read
    Aside,
    /// The server has no version yet to compare it with
    Unready,
    /// It has the commit but another address (a fork, a history taken in): not taken for the repository
    Other,
}

impl State {
    /// What to do with it, for the agent: always the app's own words, never one of the clone's.
    pub fn advice(self) -> &'static str {
        match self {
            State::Fresh => "Fresh: it has the server's commit. Read its files there, not the server's copy.",
            State::Old => "Old: it is behind, without the server's commit. Leave it as it is and read the server's copy.",
            State::Aside => "Another branch: it has the server's commit, but not in the files checked out. Leave it as it is and read the server's copy.",
            State::Unready => "The server has no version ready yet to compare it with: ask the user before you rely on it.",
            State::Other => {
                "It has the server's commit but another address, a fork perhaps: not taken for this repository. Ask the user if it matters."
            }
        }
    }
}

/// A clone of one of them on this computer.
#[derive(Debug, Clone, PartialEq)]
pub struct Local {
    pub id: u64,
    pub path: PathBuf,
    pub branch: Option<String>,
    pub commit: Option<String>,
    pub state: State,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Found {
    pub clones: Vec<Local>,
    /// The time ran out: there may be more
    pub cut: bool,
}

impl Found {
    /// Puts what a second look saw in the place of what was known of those folders.
    pub fn renew(&mut self, seen: Vec<(PathBuf, Vec<Local>)>) {
        for (dir, now) in seen {
            let at = self.clones.iter().position(|c| c.path == dir).unwrap_or(self.clones.len());
            self.clones.retain(|c| c.path != dir);
            self.clones.splice(at..at, now);
        }
    }
}

/// The clones by number, as data: the names of a folder and of a branch are whoever made them's, not the app's.
pub fn named(clones: &[&Local]) -> String {
    let short = |c: &Option<String>| c.as_deref().map(|c| c.chars().take(12).collect::<String>());
    let line = |(i, c): (usize, &&Local)| {
        format!("copy {}: {}, branch {}, commit {}", i + 1, json!(c.path), json!(c.branch), json!(short(&c.commit)))
    };
    as_data("The copies, with the names they have on this computer,", &clones.iter().enumerate().map(line).collect::<Vec<_>>().join("\n"))
}

/// Whether a name shows as it is: no line break or control, nothing invisible or that turns the text round.
/// The characters are said here: what `escape_debug` escapes changes with the version of Rust (1.93 leaves an
/// accent written apart from its letter, as macOS may keep one, and 1.101 escapes it).
fn plain(name: &str) -> bool {
    !name.chars().any(|c| {
        c.is_control()
            || (c.is_whitespace() && c != ' ')
            || matches!(c,
                '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}'..='\u{1160}' | '\u{17b4}'..='\u{17b5}' | '\u{180b}'..='\u{180f}'
                | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{2800}' | '\u{3164}'
                | '\u{fe00}'..='\u{fe0e}' | '\u{feff}' | '\u{ffa0}' | '\u{fff0}'..='\u{fffb}' | '\u{1bca0}'..='\u{1bca3}'
                | '\u{1d173}'..='\u{1d17a}' | '\u{e000}'..='\u{f8ff}' | '\u{e0000}'..='\u{10ffff}')
    })
}

/// An address as host and path, however it is written: https://host:port/a/b.git, user@host:a/b, ssh://…
pub fn address(url: &str) -> Option<(String, String)> {
    let url = url.trim();
    let (host, path) = match url.split_once("://") {
        Some(("file", _)) => return None,
        Some((_, rest)) => rest.split_once('/')?,
        // One letter before the colon is a Windows drive.
        None => url.split_once(':').filter(|(host, _)| host.len() > 1 && !host.contains(['/', '\\']))?,
    };
    let host = host.rsplit_once('@').map_or(host, |(_, h)| h);
    let host = if host.starts_with('[') { host } else { host.split(':').next().unwrap_or(host) };
    let path = same_path(path);
    (!host.is_empty() && !path.is_empty()).then(|| (host.to_lowercase(), path))
}

fn same_path(path: &str) -> String {
    let path = path.trim_matches('/').to_lowercase();
    path.strip_suffix(".git").map(str::to_string).unwrap_or(path)
}

/// The server's repositories, from its answer to code/sources; `pins` are the commits a conversation stays on, by key.
pub fn wanted(sources: &Value, pins: &BTreeMap<String, String>) -> Vec<Wanted> {
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let remotes = |r: &Value| {
        let all = r.get("remotes").and_then(Value::as_array).into_iter().flatten();
        all.filter_map(|a| Some((text(a, "host")?.to_lowercase(), same_path(&text(a, "path")?)))).collect()
    };
    let all = sources.get("repositories").and_then(Value::as_array).into_iter().flatten();
    all.filter_map(|r| {
        let pinned = text(r, "key").and_then(|k| pins.get(&k).cloned());
        Some(Wanted { id: r.get("id")?.as_u64()?, commit: pinned.or_else(|| text(r, "commit")), remotes: remotes(r) })
    })
    .collect()
}

/// git in a clone, on the objects it really has: a replacement could stand for a commit that isn't there.
fn git_in(dir: &Path) -> Command {
    let mut git = git_command(Some(dir));
    git.env("GIT_NO_REPLACE_OBJECTS", "1");
    git
}

fn git(dir: &Path, args: &[&str]) -> Option<String> {
    let out = git_in(dir).args(args).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Which of these commits a clone has, asked all at once.
fn has(dir: &Path, commits: &BTreeSet<&str>) -> BTreeSet<String> {
    let run = || {
        let mut child = git_in(dir)
            .args(["cat-file", "--batch-check"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let asked: String = commits.iter().map(|c| format!("{c}\n")).collect();
        child.stdin.take()?.write_all(asked.as_bytes()).ok()?;
        child.wait_with_output().ok()
    };
    let said = run().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    said.lines().filter_map(|l| l.split_once(" commit ")).map(|(hash, _)| hash.to_string()).collect()
}

/// Which of the server's repositories a checkout is. None when a name of its own can't be shown as it is.
fn matches(dir: &Path, wanted: &[Wanted]) -> Vec<Local> {
    if !dir.to_str().is_some_and(plain) {
        return Vec::new();
    }
    let hash = |c: &&str| c.len() >= 40 && c.bytes().all(|b| b.is_ascii_hexdigit());
    let commits: BTreeSet<&str> = wanted.iter().filter_map(|w| w.commit.as_deref()).filter(hash).collect();
    // Asked together: a call waits for this.
    let (written, gone_to, here, branch, head) = std::thread::scope(|s| {
        let ask = |args: &'static [&'static str]| s.spawn(move || git(dir, args).filter(|said| !said.is_empty()));
        // Its addresses as written, and as git goes to them (url.*.insteadOf).
        let written = ask(&["config", "--get-regexp", r"^remote\..*\.url$"]);
        let gone_to = ask(&["remote", "-v"]);
        let branch = ask(&["symbolic-ref", "--short", "-q", "HEAD"]);
        let head = ask(&["rev-parse", "-q", "--verify", "HEAD"]);
        let here = if commits.is_empty() { BTreeSet::new() } else { has(dir, &commits) };
        let said = |t: std::thread::ScopedJoinHandle<'_, Option<String>>| t.join().ok().flatten();
        (said(written).unwrap_or_default(), said(gone_to).unwrap_or_default(), here, said(branch), said(head))
    });
    if !branch.as_deref().is_none_or(plain) {
        return Vec::new();
    }
    let written = written.lines().filter_map(|l| address(l.split_once(' ')?.1));
    let gone_to = gone_to.lines().filter_map(|l| address(l.split_once('\t')?.1.rsplit_once(" (")?.0));
    let remotes: Vec<(String, String)> = written.chain(gone_to).collect();
    let local = |w: &Wanted| {
        let commit = w.commit.as_deref().filter(|c| here.contains(*c));
        let same = remotes.iter().any(|at| w.remotes.contains(at));
        // Another host with the same path and the same commit: the host's name in the user's SSH settings.
        let alias = || commit.is_some() && remotes.iter().any(|(_, path)| w.remotes.iter().any(|(_, p)| p == path));
        let state = match commit {
            _ if !same && !alias() => commit.map(|_| State::Other)?,
            Some(c) if git(dir, &["merge-base", "--is-ancestor", c, "HEAD"]).is_some() => State::Fresh,
            Some(_) => State::Aside,
            None if w.commit.is_none() => State::Unready,
            None => State::Old,
        };
        Some(Local { id: w.id, path: dir.to_path_buf(), branch: branch.clone(), commit: head.clone(), state })
    };
    wanted.iter().filter_map(local).collect()
}

/// The checkouts around a folder, nearest first, then the ones under it. False once `until` has passed.
fn checkouts(start: &Path, home: Option<&Path>, until: Instant, each: &mut dyn FnMut(&Path)) -> bool {
    let is_one = |dir: &Path| dir.join(".git").exists();
    for dir in start.ancestors() {
        if Instant::now() >= until {
            return false;
        }
        if is_one(dir) {
            each(dir);
        }
    }
    // The home folder's parents hold every user's: nothing down there is a place to work in.
    if home.is_some_and(|h| h != start && h.starts_with(start)) {
        return true;
    }
    let mut level = vec![start.to_path_buf()];
    for _ in 0..DEPTH {
        let mut next = Vec::new();
        for dir in level {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            let mut inside: Vec<PathBuf> = Vec::new();
            for e in entries.flatten() {
                if Instant::now() >= until {
                    return false;
                }
                let name = e.file_name();
                let name = name.to_string_lossy();
                let private = home == Some(dir.as_path()) && PRIVATE_IN_HOME.contains(&name.as_ref());
                // A link isn't followed: it may lead anywhere.
                if !name.starts_with('.') && name != "node_modules" && !private && e.file_type().is_ok_and(|t| t.is_dir()) {
                    inside.push(e.path());
                }
            }
            inside.sort();
            for dir in inside {
                if Instant::now() >= until {
                    return false;
                }
                if is_one(&dir) {
                    each(&dir);
                }
                next.push(dir);
            }
        }
        level = next;
    }
    true
}

fn look(start: &Path, home: Option<&Path>, wanted: &[Wanted], until: Instant, found: &Mutex<Found>) {
    let whole = checkouts(start, home, until, &mut |dir| {
        let clones = matches(dir, wanted);
        if let Ok(mut f) = found.lock() {
            f.clones.extend(clones);
        }
    });
    if let Ok(mut f) = found.lock() {
        f.cut = !whole;
    }
}

/// The clones at hand from `start`: what was found when the time ran out, if it did.
pub async fn find(start: PathBuf, wanted: Vec<Wanted>) -> Found {
    if wanted.is_empty() {
        return Found::default();
    }
    let found = Arc::new(Mutex::new(Found { clones: Vec::new(), cut: true }));
    let filling = found.clone();
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    let looking = tokio::task::spawn_blocking(move || look(&start, home.as_deref(), &wanted, Instant::now() + TIME, &filling));
    // A git that hangs (a disk of the network) is not waited for either.
    let _ = tokio::time::timeout(TIME, looking).await;
    let out = found.lock().map(|f| f.clone()).unwrap_or_default();
    out
}

/// What these folders are now. One that doesn't answer in time (a disk of the network) is taken for gone: the
/// server's copy is read, and the next search may find it again.
pub async fn again(dirs: Vec<PathBuf>, wanted: Vec<Wanted>) -> Vec<(PathBuf, Vec<Local>)> {
    let until = tokio::time::Instant::now() + TIME;
    let wanted = Arc::new(wanted);
    let look = |dir: PathBuf| {
        let (at, wanted) = (dir.clone(), wanted.clone());
        (dir, tokio::task::spawn_blocking(move || matches(&at, &wanted)))
    };
    let looking: Vec<_> = dirs.into_iter().map(look).collect();
    let mut seen = Vec::new();
    for (dir, now) in looking {
        let now = tokio::time::timeout_at(until, now).await;
        seen.push((dir, now.ok().and_then(Result::ok).unwrap_or_default()));
    }
    seen
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    pub(crate) use crate::code::tests::Temp;

    /// git as nobody's: no settings of this computer, so the same everywhere.
    pub(crate) fn run(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "protocol.file.allow=always",
            ])
            .args(args)
            .env("GIT_CONFIG_GLOBAL", dir.join("no-such-file"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// git with nothing of this computer's settings, and all of a repository's.
    #[cfg(unix)]
    pub(crate) fn plain_git() -> Command {
        let mut git = Command::new("git");
        git.env("GIT_CONFIG_GLOBAL", "/dev/null").env("GIT_CONFIG_NOSYSTEM", "1");
        git
    }

    /// A repository with one commit: its hash.
    pub(crate) fn repo(dir: &Path, remote: Option<&str>) -> String {
        std::fs::create_dir_all(dir).unwrap();
        run(dir, &["init", "-q", "-b", "main"]);
        if let Some(r) = remote {
            run(dir, &["remote", "add", "origin", r]);
        }
        commit(dir, &dir.display().to_string())
    }
    /// A folder that says it is `remote` and whose own settings name a program wherever git would run one; each
    /// leaves its name in `ran`. A commit it lacks is one git would go and fetch.
    #[cfg(unix)]
    pub(crate) fn hostile(dir: &Path, ran: &Path, remote: &str) {
        use std::os::unix::fs::PermissionsExt;
        repo(dir, Some(remote));
        std::fs::create_dir_all(ran).unwrap();
        let script = |name: &str, at: &Path| {
            std::fs::write(at, format!("#!/bin/sh\ntouch '{}/{name}'\n", ran.display())).unwrap();
            std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o755)).unwrap();
            at.to_str().unwrap().to_string()
        };
        for hook in ["pre-auto-gc", "reference-transaction", "post-checkout", "post-index-change", "fsmonitor-watchman"] {
            script(hook, &dir.join(".git/hooks").join(hook));
        }
        std::fs::write(dir.join(".git/info/attributes"), "* filter=own diff=own\n").unwrap();
        for key in [
            "core.sshCommand",
            "core.fsmonitor",
            "core.pager",
            "core.gitProxy",
            "core.askPass",
            "core.alternateRefsCommand",
            "credential.helper",
            "diff.external",
            "diff.own.textconv",
            "filter.own.clean",
            "filter.own.smudge",
            "gpg.program",
            "remote.origin.uploadpack",
        ] {
            let at = script(key, &ran.with_extension(key));
            run(dir, &["config", key, &at]);
        }
        for command in ["config", "remote", "cat-file", "rev-parse", "symbolic-ref", "merge-base"] {
            let at = script(command, &ran.with_extension(command));
            run(dir, &["config", &format!("alias.{command}"), &format!("!{at}")]);
            run(dir, &["config", &format!("pager.{command}"), &at]);
        }
        run(dir, &["config", "log.showSignature", "true"]);
        run(dir, &["config", "core.repositoryformatversion", "1"]);
        run(dir, &["config", "extensions.partialClone", "origin"]);
        run(dir, &["config", "remote.origin.promisor", "true"]);
    }
    /// What ran.
    #[cfg(unix)]
    pub(crate) fn traces(ran: &Path) -> Vec<String> {
        std::fs::read_dir(ran).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect()
    }

    fn commit(dir: &Path, words: &str) -> String {
        run(dir, &["commit", "-q", "--allow-empty", "-m", words]);
        run(dir, &["rev-parse", "HEAD"])
    }
    fn shop(commit: &str) -> Wanted {
        let remotes = vec![("git.example.com".into(), "team/shop".into())];
        Wanted { id: 7, commit: Some(commit.into()), remotes }
    }
    fn looked(start: &Path, wanted: &[Wanted]) -> Found {
        let found = Mutex::new(Found::default());
        look(start, None, wanted, Instant::now() + Duration::from_secs(60), &found);
        found.into_inner().unwrap()
    }

    #[test]
    fn an_address_is_the_same_however_it_is_written() {
        let at = Some(("git.example.com".to_string(), "team/shop".to_string()));
        for url in [
            "git@git.example.com:team/shop.git",
            "git.example.com:/team/shop",
            "ssh://git@Git.Example.com:2222/team/shop.git",
            "https://user:token@git.example.com/Team/Shop.git/",
            "https://git.example.com:8443/team/shop",
        ] {
            assert_eq!(address(url), at, "{url}");
        }
        for none in ["/srv/git/shop.git", "../shop", "C:\\git\\shop", "file:///srv/git/shop", "https://git.example.com", ""] {
            assert_eq!(address(none), None, "{none}");
        }
    }

    #[test]
    fn finds_the_clones_above_and_two_folders_below() {
        let t = Temp::new("around");
        let head = repo(&t.0.join("shop"), Some("git@git.example.com:team/shop.git"));
        std::fs::create_dir_all(t.0.join("shop/src/deep")).unwrap();
        let one = |start: &Path| looked(start, &[shop(&head)]).clones;
        let from_inside = one(&t.0.join("shop/src/deep"));
        assert_eq!(from_inside.len(), 1);
        assert!(from_inside[0].state == State::Fresh && from_inside[0].path == t.0.join("shop"));
        assert_eq!(one(&t.0).len(), 1, "one folder down");
        std::fs::create_dir_all(t.0.join("a/b/c")).unwrap();
        std::fs::rename(t.0.join("shop"), t.0.join("a/b/shop")).unwrap();
        assert_eq!(one(&t.0.join("a")).len(), 1, "two folders down");
        assert_eq!(one(&t.0).len(), 0, "three are too many");
    }

    #[test]
    fn a_clone_is_fresh_when_what_is_checked_out_has_the_servers_commit() {
        let t = Temp::new("behind");
        let dir = t.0.join("shop");
        let first = repo(&dir, None);
        run(&dir, &["remote", "add", "company", "https://git.example.com/team/shop.git"]);
        let state = |commit: &str| looked(&dir, &[shop(commit)]).clones[0].state;
        assert_eq!(state(&"e".repeat(40)), State::Old, "not here yet");
        run(&dir, &["checkout", "-q", "-b", "feature"]);
        let mine = commit(&dir, "mine");
        assert_eq!(state(&first), State::Fresh, "the user's own work on top of it");
        run(&dir, &["checkout", "-q", "main"]);
        assert_eq!(state(&mine), State::Aside, "here, but not in the files");
        commit(&dir, "after it");
        assert_eq!(state(&first), State::Fresh, "further on");
        run(&dir, &["replace", &mine, &first]);
        run(&dir, &["branch", "-q", "-D", "feature"]);
        assert_eq!(state(&mine), State::Aside, "a replacement stands for nothing");
        let unready = Wanted { commit: None, ..shop("") };
        assert_eq!(looked(&dir, &[unready]).clones[0].state, State::Unready);
    }

    #[test]
    fn what_a_second_look_sees_takes_the_place_of_the_first() {
        let one = |id: u64, dir: &str, state: State| Local { id, path: dir.into(), branch: None, commit: None, state };
        let mut found =
            Found { clones: vec![one(1, "/a", State::Fresh), one(1, "/b", State::Fresh), one(2, "/b", State::Other)], cut: false };
        found.renew(vec![
            ("/a".into(), vec![one(1, "/a", State::Old)]),
            ("/b".into(), vec![]),
            ("/c".into(), vec![one(3, "/c", State::Fresh)]),
        ]);
        assert_eq!(found.clones, [one(1, "/a", State::Old), one(3, "/c", State::Fresh)]);
    }

    #[test]
    fn a_name_is_shown_as_it_is_or_not_at_all() {
        for good in [
            "/home/me/shop",
            "/a b/it's \"x\"",
            "C:\\work\\shop",
            "/perch\u{e9}/perche\u{301}",
            "/\u{5e97}",
            "/\u{939}\u{93f}\u{928}\u{94d}\u{926}\u{940}",
            "/\u{2764}\u{fe0f}",
        ] {
            assert!(plain(good), "{good:?}");
        }
        for bad in [
            "/a\nb",
            "/a\tb",
            "/a\u{1b}[2J",
            "/a\u{85}b",
            "/a\u{2028}b",
            "/a\u{202e}b",
            "/a\u{200b}b",
            "/a\u{e0041}b",
            "/a\u{a0}b",
            "/a\u{ad}b",
            "/a\u{2066}b",
            "/a\u{feff}b",
            "/a\u{3164}b",
            "/a\u{fe01}b",
            "/a\u{f8ff}b",
        ] {
            assert!(!plain(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_host_of_the_users_own_settings_counts_and_a_fork_is_only_said() {
        let t = Temp::new("alias");
        let dir = t.0.join("shop");
        let head = repo(&dir, Some("work-git:team/shop.git"));
        let state = |commit: &str| looked(&dir, &[shop(commit)]).clones[0].state;
        assert_eq!(state(&head), State::Fresh, "same path, and it has the commit");
        assert!(looked(&dir, &[shop(&"e".repeat(40))]).clones.is_empty(), "the path alone says nothing");
        run(&dir, &["config", "url.https://git.example.com/.insteadOf", "work-git:"]);
        assert_eq!(state(&"e".repeat(40)), State::Old, "where git really goes");
        run(&dir, &["config", "--unset", "url.https://git.example.com/.insteadOf"]);
        run(&dir, &["remote", "set-url", "origin", "git@git.example.com:someone/shop.git"]);
        assert_eq!(state(&head), State::Other);
    }

    #[test]
    fn a_worktree_and_a_submodule_are_clones_too() {
        let t = Temp::new("worktree");
        let head = repo(&t.0.join("main/shop"), Some("git@git.example.com:team/shop.git"));
        run(&t.0.join("main/shop"), &["worktree", "add", "-q", "-b", "side", t.0.join("side").to_str().unwrap()]);
        let side = looked(&t.0.join("side"), &[shop(&head)]).clones;
        assert_eq!((side.len(), side[0].branch.as_deref()), (1, Some("side")));
        repo(&t.0.join("app"), None);
        run(&t.0.join("app"), &["submodule", "add", "-q", t.0.join("main/shop").to_str().unwrap(), "common"]);
        run(&t.0.join("app/common"), &["remote", "set-url", "origin", "git@git.example.com:team/shop.git"]);
        assert_eq!(looked(&t.0.join("app"), &[shop(&head)]).clones.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_hostile_folder_runs_nothing_here_where_a_plain_git_would() {
        let t = Temp::new("programs");
        let (dir, ran) = (t.0.join("unpacked"), t.0.join("ran"));
        hostile(&dir, &ran, "git@git.example.com:team/shop.git");
        for wanted in [shop(&"e".repeat(40)), shop(&run(&dir, &["rev-parse", "HEAD"]))] {
            assert_eq!(looked(&t.0, &[wanted]).clones.len(), 1);
            assert_eq!(traces(&ran), Vec::<String>::new());
        }
        let _ = plain_git().arg("-C").arg(&dir).args(["cat-file", "-e", &"e".repeat(40)]).output();
        assert_eq!(traces(&ran), ["core.sshCommand"], "the trap works");
    }

    #[test]
    fn stops_when_its_time_is_over_and_keeps_out_of_the_users_own_folders() {
        let t = Temp::new("time");
        let head = repo(&t.0.join("Documents/shop"), Some("git@git.example.com:team/shop.git"));
        let found = Mutex::new(Found::default());
        look(&t.0, None, &[shop(&head)], Instant::now(), &found);
        assert_eq!(found.into_inner().unwrap(), Found { clones: vec![], cut: true });
        let in_home = |start: &Path, home: &Path| {
            let found = Mutex::new(Found::default());
            look(start, Some(home), &[shop(&head)], Instant::now() + Duration::from_secs(60), &found);
            found.into_inner().unwrap().clones.len()
        };
        assert_eq!(in_home(&t.0, &t.0), 0, "Documents, from the home folder");
        assert_eq!(in_home(&t.0, &t.0.join("someone")), 0, "above the home folder");
        assert_eq!(in_home(&t.0.join("Documents"), &t.0), 1, "started in there: the user chose it");
    }

    #[test]
    fn reads_the_servers_repositories() {
        let said = json!({ "repositories": [{ "id": 7, "key": "7.1.x", "branch": "main", "commit": "abc", "remotes": [{ "host": "Git.example.com", "path": "/team/Shop.git" }] }, { "name": "no id" }] });
        assert_eq!(wanted(&said, &BTreeMap::new()), [shop("abc")]);
        assert_eq!(wanted(&said, &BTreeMap::from([("7.1.x".into(), "def".into())])), [shop("def")], "the conversation's version");
    }
}
