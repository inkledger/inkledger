//! The clones the user has at hand of the repositories the server keeps (docs/work/reference-code.md): who has
//! the code here reads it here. Looked for from the folder the agent was started in: the checkouts around it,
//! then two folders down, for two seconds at most. Only the repositories' ids ever go to the server, never a
//! path. git is asked with nothing of a repository's own settings that could run a program (code.rs), and
//! never goes to the network.
use crate::code::git_command;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long the search may take.
const TIME: Duration = Duration::from_secs(2);
/// Folders down from where the agent was started.
const DEPTH: usize = 2;
/// In the home folder these are the user's own, and macOS asks them before a program may look inside.
const PRIVATE_IN_HOME: &[&str] = &["Applications", "Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures", "Public"];

/// A repository of the server, as a clone is recognised by.
#[derive(Debug, Clone, PartialEq)]
pub struct Wanted {
    pub id: u64,
    pub branch: Option<String>,
    /// The last commit the server has ready
    pub commit: Option<String>,
    /// Its address: host and path
    pub remotes: Vec<(String, String)>,
}

/// A clone of one of them on this computer.
#[derive(Debug, Clone, PartialEq)]
pub struct Local {
    pub id: u64,
    pub path: PathBuf,
    /// Certainly that repository; else it has its commit but another address (a fork, a history taken in)
    pub sure: bool,
    pub branch: Option<String>,
    pub commit: Option<String>,
    /// Its files are at the server's version, or after it, on the same branch
    pub current: bool,
    /// The name of its remote there
    pub remote: String,
    /// The branch the server follows
    pub wanted: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Found {
    pub clones: Vec<Local>,
    /// The time ran out: there may be more
    pub cut: bool,
}

impl Local {
    /// What to do with it, for the agent.
    pub fn advice(&self) -> String {
        let path = self.path.display();
        let short = |c: &Option<String>| c.as_deref().unwrap_or("none").chars().take(12).collect::<String>();
        let at = format!("{path} (branch {}, commit {})", self.branch.as_deref().unwrap_or("none: detached"), short(&self.commit));
        if !self.sure {
            return format!(
                "{at} has this commit but another address, a fork perhaps: not taken for this repository. Ask the user if it matters."
            );
        }
        if self.current {
            return format!("use the files in {at}.");
        }
        let branch = self.wanted.as_deref().unwrap_or("<branch>");
        format!("its clone is {at}, not at the server's version: run git fetch there, then read {0}/{branch} (git show {0}/{branch}:<file>, git grep <text> {0}/{branch}), since fetching doesn't change the files.", self.remote)
    }

    pub fn as_json(&self) -> Value {
        json!({ "path": self.path, "sure": self.sure, "branch": self.branch, "commit": self.commit, "use": self.advice() })
    }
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

/// The server's repositories, from its answer to code/sources.
pub fn wanted(sources: &Value) -> Vec<Wanted> {
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let remotes = |r: &Value| {
        let all = r.get("remotes").and_then(Value::as_array).into_iter().flatten();
        all.filter_map(|a| Some((text(a, "host")?.to_lowercase(), same_path(&text(a, "path")?)))).collect()
    };
    let all = sources.get("repositories").and_then(Value::as_array).into_iter().flatten();
    all.filter_map(|r| {
        Some(Wanted { id: r.get("id")?.as_u64()?, branch: text(r, "branch"), commit: text(r, "commit"), remotes: remotes(r) })
    })
    .collect()
}

fn git(dir: &Path, args: &[&str]) -> Option<String> {
    let out = git_command(Some(dir)).args(args).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Which of these commits a clone has, asked all at once.
fn has(dir: &Path, commits: &BTreeSet<&str>) -> BTreeSet<String> {
    let run = || {
        let mut child = git_command(Some(dir))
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

/// Which of the server's repositories a checkout is.
fn matches(dir: &Path, wanted: &[Wanted]) -> Vec<Local> {
    // As written, and as git goes to them (url.*.insteadOf).
    let written = git(dir, &["config", "--get-regexp", r"^remote\..*\.url$"]).unwrap_or_default();
    let written = written.lines().filter_map(|l| {
        let (key, url) = l.split_once(' ')?;
        Some((key.strip_prefix("remote.")?.strip_suffix(".url")?.to_string(), address(url)?))
    });
    let gone_to = git(dir, &["remote", "-v"]).unwrap_or_default();
    let gone_to = gone_to.lines().filter_map(|l| {
        let (name, rest) = l.split_once('\t')?;
        Some((name.to_string(), address(rest.rsplit_once(" (")?.0)?))
    });
    let remotes: Vec<(String, (String, String))> = written.chain(gone_to).collect();
    let hash = |c: &&str| c.len() >= 40 && c.bytes().all(|b| b.is_ascii_hexdigit());
    let commits: BTreeSet<&str> = wanted.iter().filter_map(|w| w.commit.as_deref()).filter(hash).collect();
    let here = if commits.is_empty() { BTreeSet::new() } else { has(dir, &commits) };
    let branch = git(dir, &["symbolic-ref", "--short", "-q", "HEAD"]).filter(|b| !b.is_empty());
    let head = git(dir, &["rev-parse", "-q", "--verify", "HEAD"]).filter(|c| !c.is_empty());
    let local = |w: &Wanted| {
        let commit = w.commit.as_deref().filter(|c| here.contains(*c));
        let same = remotes.iter().find(|(_, at)| w.remotes.contains(at));
        // Another host with the same path and the same commit: the host's name in the user's SSH settings.
        let alias = || remotes.iter().find(|(_, (_, path))| commit.is_some() && w.remotes.iter().any(|(_, p)| p == path));
        let sure = same.or_else(alias);
        if sure.is_none() && commit.is_none() {
            return None;
        }
        let current = commit.is_some_and(|c| branch == w.branch && git(dir, &["merge-base", "--is-ancestor", c, "HEAD"]).is_some());
        Some(Local {
            id: w.id,
            path: dir.to_path_buf(),
            sure: sure.is_some(),
            branch: branch.clone(),
            commit: head.clone(),
            current,
            remote: sure.map_or("origin", |(name, _)| name).to_string(),
            wanted: w.branch.clone(),
        })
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

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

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

    /// A folder of its own, gone at the end.
    pub(crate) struct Temp(pub PathBuf);
    impl Temp {
        pub(crate) fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ikl-clones-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir.canonicalize().unwrap())
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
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
    fn commit(dir: &Path, words: &str) -> String {
        run(dir, &["commit", "-q", "--allow-empty", "-m", words]);
        run(dir, &["rev-parse", "HEAD"])
    }
    fn shop(commit: &str) -> Wanted {
        let remotes = vec![("git.example.com".into(), "team/shop".into())];
        Wanted { id: 7, branch: Some("main".into()), commit: Some(commit.into()), remotes }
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
        assert!(from_inside[0].sure && from_inside[0].current && from_inside[0].path == t.0.join("shop"));
        assert!(from_inside[0].advice().starts_with("use the files in "));
        assert_eq!(one(&t.0).len(), 1, "one folder down");
        std::fs::create_dir_all(t.0.join("a/b/c")).unwrap();
        std::fs::rename(t.0.join("shop"), t.0.join("a/b/shop")).unwrap();
        assert_eq!(one(&t.0.join("a")).len(), 1, "two folders down");
        assert_eq!(one(&t.0).len(), 0, "three are too many");
    }

    #[test]
    fn a_clone_behind_or_on_another_branch_says_how_to_read_the_servers_version() {
        let t = Temp::new("behind");
        let dir = t.0.join("shop");
        let old = repo(&dir, None);
        run(&dir, &["remote", "add", "company", "https://git.example.com/team/shop.git"]);
        let ahead = looked(&dir, &[shop(&"e".repeat(40))]).clones;
        assert!(ahead[0].sure && !ahead[0].current, "the server's commit isn't here yet");
        assert!(ahead[0].advice().contains("git fetch") && ahead[0].advice().contains("company/main"), "{}", ahead[0].advice());
        run(&dir, &["checkout", "-q", "-b", "feature"]);
        commit(&dir, "mine");
        assert!(!looked(&dir, &[shop(&old)]).clones[0].current, "another branch");
        run(&dir, &["checkout", "-q", "main"]);
        commit(&dir, "after it");
        assert!(looked(&dir, &[shop(&old)]).clones[0].current, "the same branch, further on");
    }

    #[test]
    fn a_host_of_the_users_own_settings_counts_and_a_fork_is_only_said() {
        let t = Temp::new("alias");
        let dir = t.0.join("shop");
        let head = repo(&dir, Some("work-git:team/shop.git"));
        assert!(looked(&dir, &[shop(&head)]).clones[0].sure, "same path, and it has the commit");
        assert!(looked(&dir, &[shop(&"e".repeat(40))]).clones.is_empty(), "the path alone says nothing");
        run(&dir, &["config", "url.https://git.example.com/.insteadOf", "work-git:"]);
        assert!(looked(&dir, &[shop(&"e".repeat(40))]).clones[0].sure, "where git really goes");
        run(&dir, &["config", "--unset", "url.https://git.example.com/.insteadOf"]);
        run(&dir, &["remote", "set-url", "origin", "git@git.example.com:someone/shop.git"]);
        let fork = looked(&dir, &[shop(&head)]).clones;
        assert!(!fork[0].sure && fork[0].advice().contains("fork"), "{fork:?}");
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
        let said = json!({ "repositories": [{ "id": 7, "branch": "main", "commit": "abc", "remotes": [{ "host": "Git.example.com", "path": "/team/Shop.git" }] }, { "name": "no id" }] });
        assert_eq!(wanted(&said), [Wanted { commit: Some("abc".into()), ..shop("") }]);
    }
}
