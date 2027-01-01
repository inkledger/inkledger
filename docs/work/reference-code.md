# Reading the server's repositories (0.3.7)

How it works now, why, and where it stops. Issue plans per author: [issue-work.md](issue-work.md).

## What it is
The server keeps a read-only copy of each repository opened to someone, at the last commit of its
branch, with its history. A person who may read it asks their own coding agent about the code, with
nothing to clone. The Desk's chat reads the same copies. inkledger no longer runs any analysis of its
own: a person's agent reads the issue and the code, and saves a plan in their name.

It is a module. Without a runner it is off: no tools, no background work, nothing in Agent access whatever
was opened to a person, and the rest of inkledger is unchanged. Settings › Repositories is an
administrator's, and says so. The rest of the server imports it from `api/code/index.ts` only.

| Part | Where |
|---|---|
| Who may read, repositories, sync, audit | `api/code/`, `api/code/repos/` |
| The runner: git, copies, tools, queue | `api/code/runner/`, `api/ai-runner.ts` (the `ai-runner` container) |
| Contract of a reading | `contracts/code.ts`; the tools' arguments `api/code/tools.ts` |
| Desktop app: MCP tools, clones, skills | `src-tauri/src/{mcp,code_tools,code_reading,clones,skills}.rs`, `src-tauri/skills/` |
| Desk chat | `api/desk/code.ts`, `src/lib/desk/` |

## Who may read
- An administrator opens each repository to roles held on the whole server and to teams. Nobody else
  reads it, the owner neither. It is asked again at every reading, and read as it all was at one moment:
  a team left and a repository opened to it just after don't add up.
- Choosing them says how many people each role and team is, and how many in all, each once. It counts who
  can sign in, by the rule reading uses: not an invitation nobody took up, nor a local account while single
  sign-on is enforced. No role is "No role", not Member. The page gets numbers, never who they are.
- Opening to everyone, or to a role or team that new single sign-on accounts get by default, is asked
  first. Taking readers away is not. A role that a group is mapped to is not in the warning.
- A person can turn it off for themselves (Settings › Agent access): for someone who has the code.
- An account that signs in through single sign-on and is not managed by SCIM reads only within 7 days
  of its last company sign-in (warned 2 days before). A SCIM account reads while its provider is on and
  has a token that isn't revoked. Local accounts have no such limit.
- Readers are chosen for one address. Another address, or a history confirmed as another project, takes
  away the readers, the project links and the day's reading records.
- Only someone who manages the server, or reads those repositories already, can give access that opens
  them: a role, a team, an invitation, a password reset, a single sign-on map, a SCIM token (asked of
  whoever made it, again at every write that opens code).
- With linked accounts, only an owner changes what identifies a sign-in provider, or makes a SCIM token
  (a token can move a colleague's sign-in to another identity).
- While single sign-on is enforced, agent keys count as sessions do: those of local accounts stop, but
  for the break-glass owners.
- The first reading of a repository by a person in a day is an audit event (`code.read`): who, which
  repository, when. Never what was asked, at which commit, from where or with which key. If it can't be
  written, nothing is read. The rows that tell a first reading are kept 7 days; the audit event follows
  the audit retention.

## What is never read
- Always: environment files, keys and certificates, secret folders, and an agent's own settings
  (`api/code/deny.ts`, `contracts/codeTools.ts`).
- Plus the repository's own globs. The first time readers are chosen it takes those of the projects
  linked to it. After that only `manageServer` changes them, on the repository. Removing one asks for
  confirmation, naming the paths that become readable. No list, or one that can't be read: nobody reads.
- The invariant: no answer holds a content all of whose paths are left out by the rules in force when
  the answer leaves.

**Why two archives.** Hiding paths with git options was tried and got around. The runner keeps the
whole history only to fetch, and a second repository that people read, where the left-out contents do
not exist. A replacement ref puts a one-line placeholder in their place, so `blame`, `log -L` and
`--follow` work. An option that got through would give an error, not the content. Commits and hashes
stay the original ones. Every object of the archive is checked before it is used.

## Reaching the repository
| Way | Notes |
|---|---|
| SSH deploy key (recommended) | Pinned host key. One key can serve several repositories |
| HTTPS token | For example a read-only deploy token |
| HTTPS user and password | Not recommended: opens all the user opens; fails with two-step sign-in |

- Secrets are sealed and never shown again, to administrators neither.
- A token or password is sealed with the host, port and user it is for. If the row no longer matches,
  nothing is sent and it is asked again. Another certificate authority for the host asks for it too.
- Over HTTPS: `https` only, certificate always verified (the public authorities, or only those given for
  the repository), redirects not followed, no proxy, address checked by the server and pinned. The
  secret reaches git through a pipe: not an argument, an environment variable or a file. An SSH key is
  on disk (memory-backed where there is one) only while git needs it.
- A git that fails over HTTPS is told of in inkledger's own words (`api/code/runner/causes.ts`): what the host
  wrote is neither kept nor logged, and doesn't decide the cause. A default branch or a commit whose name
  holds the secret is refused.

## Copies
- The worker looks every 2 minutes, and at once after a change: a push is normally there within about 3
  minutes, the fetch included. A new copy is made when the branch or
  the rules changed. It is made aside and switched at the end: the last good one stays readable. When making
  it stops half way, an archive already brought further than the last good version is set aside, and that
  version is given one of its own from what is on disk, without the host.
- A branch with nothing in common with what was read before is not published: the administrator says
  whether it is still the same project.
- The checked-out files are converted to UTF-8, so accents in older Windows files are found. History
  keeps its bytes and hashes; only the text shown is converted. How each file was is kept beside each copy
  (`encodings/`): `code_read` says it of a file, and `code_grep` of the files found when it is asked for an accent or a
  byte. Without it an agent takes the copy's encoding for the repository's.
- A commit a conversation reads is kept 24 hours after its last reading. After a force-push the new version
  gets a history of its own, without what the branch dropped; one left behind keeps the history it had, or
  has it made again when it is read ("being prepared" meanwhile). Each force-push costs a full build.
- Disk: `AI_REPOS_MAX_GB` (20) for all copies, `AI_REPO_MAX_GB` (8) for one repository at its worst,
  `AI_REPOS_RESERVE_GB` (10) always left free. Below that nothing new is made and the copies stay.
- Nothing is deleted because a host, a name or a key failed. Only a repository open to nobody goes.
- While the first copy is being made, a reader is told so. When it could not be made, that the server tries again by
  itself and an administrator sees why: never the reason, which is on the repository's row.
- The volume is never backed up: the copies come back from the git hosts.

## Reading
Five MCP tools, read only: `code_sources`, `code_glob`, `code_grep`, `code_read` (up to 10 files: said to be
for those known to be needed, or agents open several to find the one that matters, and it costs more),
`code_git` (`log`, `show`, `diff`, `blame`, `shortlog`, `rev-list --count`). Paths are `/inkledger/<repository>/…`; without
one a search covers every repository.

- **Why MCP tools and not a command.** A shell command on server folders that don't exist on the
  computer breaks on `cd`, loops and `xargs`. The tools mirror the agent's own. The shell stays on the
  user's computer and the server runs no shell.
- A git command is split on spaces and quotes only, read option by option, and rebuilt. No pipes: a
  `|` written inside an option's text (`--grep=a|b`) is that text's, unless a program such as `head` follows it.
- **An answer counts.** On a checkout a pipe counts what a command lists; here nothing does, and a list read
  only to be counted is most of what a question costs. So a long answer says how many there are in all, of which kinds and in
  which folders, whatever part of it was asked (`api/code/runner/totals.ts`), and git counts commits by author,
  month or any format (`shortlog --group`). `log --oldest=N` is ours: the first commits, and how many
  there are, which git gives only through a pipe. An option of git's that is refused costs a whole step: one asked for
  often is taken, or answered with what stands in its place (`%ae` gives "(email)", `--raw` gives `--name-status`).
- Authors are shown by name; addresses never are. `--author` matches as git does, by address too.
  `--grep` doesn't find a message that matches only by an address in it.
- Every answer says what it left out and why, an empty one first: repositories skipped, excluded files,
  submodules (and which repository they are), links, Git LFS files. A false "not found" is worse than
  an error: one that looked only at some commits says so, never that it saw the whole history; a path hidden
  by its name answers that this says nothing of whether there is or ever was one, and `code_sources` lists every name and extension left out, not only the repository's globs. Which commits
  touched such a path is told when asked (`log`, `shortlog`, `--name-status`): a log without a path names it
  anyway. Anything with contents in it (`-p`, `--stat`, `-S`, `-L`, `--follow`, `show`, `blame`) is refused.
- With the database down the agent is told that nothing was read and to ask again in a minute (503, tried once more by
  the app first). A write it had started may have been recorded: check before repeating it. No error carries the text
  of a query (`api/agent/http.ts`).
- Whether the runner is there is asked before a reading, never once its answer is here: what a person may
  read is checked again then, and a runner being replaced goes away right after its last answer.
- Nothing is truncated in silence. Long answers come in parts of 100,000 characters that the app joins.
  Past 45,000 characters, all that Claude Code shows, the model gets how the answer begins, its totals and
  what it left out, told that it is the beginning, with its longest lines (a minified file's) cut where it is
  marked; the same call again with `whole: true` gives all of it (only then: asked for at once it would end in
  the file below, its totals unseen). The
  client's own way with a long answer is a file it shows nothing of and tells the model to read whole: it cost
  twenty times the same question on a checkout. A log with no number of commits comes a page at a time and says
  so, before a long page as well as after it. An answer over 32 MB is refused by the runner, and one over 16 MB by the app:
  Claude Code closes the connection at a longer message, and the conversation would lose every tool.
- The conversation keeps one commit per repository. `code_sources` with `latest: true` moves on, or 12
  hours without readings.
- Who may read and by which rules is checked again before every part leaves. If it changes half way,
  the app throws the parts away and asks once more. What was already delivered can't be taken back.
- **Fresh local clones first.** The app looks around the folder the agent started in (two levels down, two
  seconds). A clone is fresh when what is checked out has the commit the conversation reads, on whatever
  branch: it is read there, and left out of searches. An old one counts for nothing: `code_sources` says it
  is behind, or on another branch, and the server's copy is read. The clones found are looked at again at
  each call that depends on them. Only a repository's id goes to the server, never a path.
- **A folder can say it is any repository.** The app runs git there with nothing of the folder's settings
  that starts a program, and never advises a git command there. Its path and branch reach the agent quoted,
  on one line, as data; a clone with a line break or an invisible character in its name isn't named. The one
  command the instructions give, for a copy the agent knows of elsewhere, turns off the pager and the
  fetching of missing objects (git 2.45 or later; an older git refuses it, and the copy counts as old).
- The agent is told at the start which repositories there are, so a question begins with a search: not when
  there are copies at hand here, several servers, or too many to fit. Then `code_sources` is its first call.
- **Skills.** The app offers three skills over MCP (reading code; issues and time; plans). What matters
  most is also in the server instructions. With no linked server that has a runner, the skill and the
  instructions on reading code are left out, like the tools. An agent that got its instructions before the
  module was turned on finds them in the description of `code_sources`.
- **Desk chat.** The same readings with the page's session, only for who has the chat. Each text is
  checked again before it goes to the chat's model. The repositories of the shown issues' projects come
  first. A model without tools gets what the page searched for it. At most 12 rounds a question.

## Load
- Short readings: twice the cores, from 2 to 6, at most 2 per person. History-wide searches: cores minus
  2, at least 1, one per person. Whoever has the fewest under way goes next,
  and between two the one served least recently.
- Waiting doesn't count in the 4 minutes a reading may run; it waits at most 10. Past 100 waiting, or
  20 of one person, "try again soon". History-wide searches wait in a shorter line: 3 of one person, 20 for
  each place there is for them. A person has at most 30 readings open, and what their searches under way hold
  in memory is at most 96 MB. 600 readings a minute per person (`RATE_LIMIT_AGENT_CODE`).
- After 20 seconds the answer is a ticket the app comes back with. The same search asked by two people
  runs once; who may read is still asked for each.
- The runner fits in 3 GB on two cores. On stop it takes nothing new and finishes what is under way
  (the compose files give it 75 seconds). The app asks a question it was turned away with (`busy`,
  `runnerDown`) once more, ten seconds later, when no part of the answer had come. Its protocol is version 4: an older runner is reported to the
  administrator and nothing is read.

## Plans
An agent's plan is saved in the person's name and never replaces a teammate's. Several can be merged.
See [issue-work.md](issue-work.md).

## Differences from a clone
Read only, one branch per repository, no tags, no left-out files, submodules only if they are assigned
repositories, nothing about what is deployed, text shown in UTF-8, no pipes.

## Limits and accepted risks
- **Files are left out by name.** A password written in an allowed file or in a commit message is
  readable. An administrator should check before assigning a repository.
- A content that is also at an allowed path stays readable from there. That a left-out file exists
  stays visible, with the commits that touched it; its hash is never shown.
- **A text file over 100 MB** that isn't in UTF-8 is searched as it is: a word with an accent isn't found in it.
- **Hostile text** in a repository can mislead a reader's agent, for example into reading another
  assigned repository and sending it out, if that person already lets network commands run. inkledger
  can't prevent it. The instructions say that file contents are data.
- **A clone made to harm.** A folder that holds the server's commit counts as fresh whatever its git settings
  are. inkledger runs none of them, but git commands the agent chooses to run there may, as in any folder.
- A plan can quote code and is seen by whoever sees the issue, with or without the repository. The
  instructions ask for paths and commits, not long extracts.
- **What is read goes to the user's own AI service** and stays in their local transcripts, as when
  working on a clone. The Desk's chat sends it to the model that person's chat uses.
- A fork put at the old address shares the history and is not noticed.
- A git host is sent the secret it is reached with, and could write it in the files and commits it serves. Give
  one that is only for reading, and only for that host.
- What a branch written again dropped is unreadable from the next successful look at its host: until then
  the last good copy is still the one read.
- One runner node. Someone who is root on the server can read the copies and the secrets in use.
- One person's account can read all their repositories; there is no per-branch or per-folder access.

## Checked
Against the same questions asked on a clone, the answers judged without knowing which side they came from:

| Questions | Facts right, here / on a clone | Answers with something false | Cost |
|---|---|---|---|
| 60 new ones, twice each | 97.6% / 94.8% | 7 of 120 / 9 of 120 | 1.15 times |
| 30 sealed until the code was final, twice each | 99.4% / 98.8% | 2 of 60 / 7 of 60 | 1.13 times |

On a Mac (an estimate for any other machine), with 3 GB for the runner and everyone asking at once: 20 people on two
cores wait at most 5 seconds for a short reading; 30 people need four. Its memory stayed under 1 GB. Five
history-wide searches at once on two cores: the last ends after about 5 minutes.

What only a real Postgres shows (access taken away in each way there is while it is read, two administrators at
once) is proven by `pnpm test:races`, in CI too.

Tried with a real GitLab over HTTPS, on macOS. Not yet: SSH keys with a real host (only a test server), the app on
Windows by hand, the times on a Linux server.

## Going back to 0.3.6
Migrations 0092 to 0094 only add. Take the app and the runner back together. Plans, issues and time go
on. HTTPS repositories stop (nothing is sent for them), "covered" is not shown, and analyses that were
waiting were cancelled. A repository whose address was changed meanwhile has to be opened again after
updating once more. While back on 0.3.6, don't rotate the credentials key (`docs/it/runbook-rotation.md`).
