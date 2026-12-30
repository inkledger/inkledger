# Native app (Tauri): desktop and mobile

The native app is a **shell** around the server: the window (Mac, Windows, iPhone, Android)
opens the existing server (the container) and adds system features (menu bar timer,
notifications, global shortcuts, idle detection, launch at login). There is one backend and one
database, so the browser, the Mac and the phone always see the same data.

```
 native app / browser ──https──▶ tailscale serve (Mac) ──▶ container 127.0.0.1:47823 ──▶ Jira
```

## 1. Make the server reachable (Tailscale)

The container stays on `127.0.0.1`: no port is open to the Internet. Tailscale publishes it
only inside your private network (tailnet), with automatic HTTPS. Each server of the Mac is
published on its own HTTPS port, the same as its local port (`:47823` for the container,
`:3000` for dev), so the addresses never clash and a local web server on 443 can't shadow them.

1. Install Tailscale on the Mac and on the phones, signed in to the same account.
2. On the Mac, enable HTTPS in the tailnet (admin console → DNS → HTTPS certificates). Then
   either click **Use Tailscale** in the desktop app (Settings → Devices) or run:
   ```sh
   tailscale serve --bg --https=47823 http://127.0.0.1:47823
   tailscale serve status        # shows https://my-mac.<tailnet>.ts.net:47823
   ```
3. In `.env.docker` add the published name and trust the proxy, then restart:
   ```sh
   ALLOWED_HOSTS=my-mac.<tailnet>.ts.net,localhost,127.0.0.1
   TRUST_PROXY=1
   ```
   ```sh
   docker compose up -d
   ```
4. From the phone (Tailscale on), check in the browser: `https://my-mac.<tailnet>.ts.net:47823`
   should show the login page and work.
5. Check that the session cookie is `Secure`:
   ```sh
   curl -s -o /dev/null -D - https://my-mac.<tailnet>.ts.net:47823/api/health
   ```
   If after login (DevTools → Application → Cookies) the `ikl_session_47823` cookie is not *Secure*, the proxy
   isn't sending `X-Forwarded-Proto`: add `COOKIE_SECURE=1` to `.env.docker`. Use it **only** if
   you always connect over HTTPS: on `http://127.0.0.1:47823` a Secure cookie may not be sent
   back to the server (browser dependent).

Already handled by the server:
- `ALLOWED_HOSTS` accepts the tailnet name (otherwise it answers 421).
- The CSRF check compares Origin and Host: `tailscale serve` preserves the original Host, so
  writes go through.
- The CSP allows Tauri's native channel (`connect-src … ipc: http://ipc.localhost`).

## 2. Desktop app (development)

```sh
pnpm tauri:dev        # opens the app; on first launch it asks for the server address
pnpm tauri:build      # .app and .dmg in src-tauri/target/release/bundle/
```

To hand the apps out, `pnpm dist` builds them in release mode and collects them in
`release/<version>/` (gitignored) with `SHA256SUMS` and a `manifest.json` (sizes, commit, build
times). The version is `tauri.conf.json`'s.

```sh
pnpm dist             # macOS (.dmg + .app.zip, arm64) and Android (.apk, also published to the container)
pnpm dist --mac       # macOS only
pnpm dist --android   # Android only (runs pnpm native:publish)
```

A version tag matching `package.json` (`v1.2.3` for version `1.2.3`) also builds two macOS
`.dmg`, one for Apple silicon and one for Intel, and a Windows NSIS `.exe` on their native GitHub
runners. Once all checks and builds pass, CI attaches the installers and their SHA-256 checksums to
the GitHub Release.

**Which macOS download:** `inkledger_<version>_apple-silicon.dmg` for Macs with Apple silicon (M1
and later), `inkledger_<version>_intel.dmg` for Intel Macs. Not sure? Apple menu › About This Mac:
a Chip named Apple M… is Apple silicon, a Processor named Intel is Intel. The app then updates itself
with the build for its Mac.

- **Unsigned:** macOS asks to confirm the first launch (right click → Open), Windows may show
  SmartScreen, and the APK is signed with the debug key. Desktop signing/notarization is not
  configured yet.
- **Source:** the script refuses uncommitted changes unless given `--allow-dirty`. Each file
  in `manifest.json` names its own commit and whether the tree was dirty. The release-wide
  `commit` is set only when all files agree, and the script warns when they don't (e.g. an APK
  left from an earlier build).
- **Never stale:** the previous `.app`/`.dmg` are removed before the build. A build that
  fails before making the `.app` fails the script, and an APK older than this run is refused.
- **The .dmg** is made by Tauri, which drives Finder; when that step fails (headless, Finder
  automation denied) the script makes a plain compressed image of the .app with `hdiutil`.

- **Profiles:** each server (e.g. `localhost:3000`, `localhost:47823`,
  `my-mac.<tailnet>.ts.net:47823`) is a profile with its own Jira and user. Add them from
  Settings → Server; switch between them from the **Server** menu (app and menu bar), the
  account menu, or Settings → Server. Each server has its own session cookie (the name
  includes the port, e.g. `ikl_session_47823`), so two servers on the same host don't sign each other out.
- **Sign out and disconnect** ends the session on that server and removes only that profile.
- **Permissions:** Settings → Permissions shows the state of notifications, launch at login,
  shortcuts, idle detection and Full immersion, with a button that opens the right System
  Settings pane and a per-platform guide. On macOS apps can't read the notification state:
  the test button sends a test notification.
- Links to other sites (Jira) open in the system browser.
- The window opens maximized; closing it leaves inkledger in the menu bar (click the Dock icon or
  press ⌥⇧J to reopen it, "Quit inkledger" in the menu to exit).
- **Menu bar:** the running timer (h:mm, ❚❚ when paused) with Pause/Resume, Stop and log…,
  Start timer…; with two or more timers, a submenu per running one (its items carry the menu's
  generation, so a click in a popup left open while the list changed does nothing). **Windows**
  (system tray): the app icon in colour (the black template glyph is macOS only), the clock and
  +N in the tooltip ("inkledger — KEY 1:05 +1", no text beside tray icons there), left click
  opens the window, right click the menu.
- **Floating widget** (`src-tauri/src/widget.rs`, off by default): a small always-on-top window
  (label `widget`) showing the open server's `/widget` page: every timer and, one at a time, the
  alerts waiting for an answer. Turned on and off from the menu bar ("Floating widget") or
  Settings (`set_widget_enabled`, `widget_status`); both are kept in the app's settings with its
  last frame.
  - **Where:** created at runtime (not in `tauri.conf.json`) on the origin of the saved server the
    main window shows, and moved to the new server on a profile switch (each finished page load of
    the main window reconciles it, hidden until the new page decides). On the app's own pages
    (profiles, connect) it closes; a proxy's sign-in page on the way leaves it as it is.
  - **Window:** 340×440 at first, at the primary screen's top right; resizable from 300×220 to
    560×900; no decorations (the page's header is the drag region, `data-tauri-drag-region`), on
    every Space (macOS; Windows has no such setting), out of the Dock/taskbar. Moved or resized,
    its frame is remembered in desktop coordinates: points on macOS, pixels on Windows, where
    screens of different scale sit side by side in pixels (sizes and margins are clamped in the
    chosen screen's own logical pixels; a frame saved in the older per-screen logical format is
    read into the new one). At start a frame whose screen is gone goes back to the default place,
    one partly off screen is moved inside. Windows keeps the undecorated shadow: tao counts its
    hidden borders when reading and setting the frame, so it doesn't drift between starts. ⌘W
    (Alt+F4) on it only hides it.
  - **Showing:** the page decides (`widget_show`, `widget_hide`, `widget_attention` for a new
    alert). Shown without taking the keyboard. macOS: made unable to become key just for the
    show, so it is ordered front without becoming key; a click on it acts at once
    (`accept_first_mouse`, macOS only) and focuses it as usual. Windows: shown and hidden with
    the system's calls (SetWindowPos topmost with SWP_NOACTIVATE, ShowWindow hide), never tao's,
    whose show activates the window; tao then takes the widget for hidden, so nothing may change
    its window flags afterwards (no maximize: not maximizable there). It floats above other apps'
    windows (always on top). No bouncing Dock icon. Its page runs while the window is hidden
    (background throttling disabled, macOS 14+): WebKit's default suspends a hidden window's page,
    which then never hears of a new alert and never shows the window. Not checked on screen yet
    (Windows: no activation, mixed-scale placement); macOS full-screen Spaces of other apps are
    not covered.
  - **Pill:** the header's minimise button (`widget_minimize`, apps from 0.3.1: `WIDGET_PILL_SINCE`
    in `src/lib/native.ts`; older apps get no button) shrinks the same window to a 196×52 pill,
    still always on top: the whole pill drags it (move cursor). The mark and the edge start the
    window's drag at a press (`data-tauri-drag-region="deep"`); the rest is one button that drags
    once a press on it moves past `DRAG_SLOP` (`useDragButton`, `pressOrDrag`: Tauri's
    `start_dragging`, already granted to the widget's window: no new command) and otherwise
    (click, Enter or Space) brings back the full widget, which returns to the frame the user left it at. The
    pill shows the running timer (the user's focus among the running ones) and how many alerts wait.
    It sits at the full frame's top right; dragged, its offset from that corner is remembered (it
    follows the widget when the widget moves) and kept on screen like the frame (`pill_placement`,
    sized in its screen's logical pixels). Any new alert, in front or behind it, restores the full
    widget before it comes forward (`staysMinimized`, `learnAlerts` in `src/lib/alertQueue.ts`): a
    request never waits in the pill; alerts the page already had leave it as it is. At an app start
    the alerts waiting count as new, as the alert in front does for `widget_attention`. The choice is written to the settings at once and kept across
    restarts (`widget_status` says it); the window is always created full size and the page
    minimises it before showing it, so a page of an older server never sits in a pill it can't
    leave (a profile switch also returns the window to full size). Hidden when nothing waits or
    runs, as the full widget. Resizing never activates the window: limits (min = max = the pill),
    position and size go through tao's SetWindowPos with SWP_NOACTIVATE on Windows, no window flag
    changes (resizable is only toggled on macOS); `remember_frame` tells the pill's frames from the
    full widget's by their size. Windows not checked on screen yet.
  - **Permissions:** `capabilities/widget.json` (window `widget` only, the same pages as
    `remote.json`): events, dragging, `native_info`, `show_window` (open the app from an alert, on a page of its own when given a path: the main page goes there on `open-path`)
    and the widget's own commands; nothing else of the app. Saved servers outside that scope get
    it at runtime with `remote.json`'s grant. No global shortcut.
- **Global shortcuts:** ⌥⇧T starts a timer, ⌥⇧P pauses/resumes, ⌥⇧J shows inkledger.
- **Notifications:** timer reminders, Jira notifications and end of day arrive in the
  Notification Center.
- **Idle:** the system reports no input, screen lock and sleep; on return inkledger comes to the
  front and asks what to do with the time (threshold in Settings → Timers and idle).
- **Icons:** every icon (PWA, menu bar, macOS, Android, iOS) comes from one glyph in
  `scripts/icon-glyph.mjs`; `pnpm icons` regenerates them all, outputs committed. macOS 26
  gets light, dark, clear and tinted variants from `icons/Icon.icon` (Icon Composer
  format), compiled by that script into `icons/Assets.car` with Xcode 26's `actool` and
  shipped as is (`CFBundleIconName` in `src-tauri/Info.plist`), so building the app needs
  no Xcode 26; older macOS uses `icon.icns`. Android 13+ themed icons use
  `ic_launcher_monochrome`.
- Permissions model: the local page (`capabilities/default.json`) can only connect; the server
  (`capabilities/remote.json`, `*.ts.net` and loopback; every other saved HTTPS server gets the
  same at runtime, `grant_saved` in lib.rs) can call the commands listed there; the floating
  widget's window has its own, narrower `capabilities/widget.json`. Every new
  command called from the page must be added to `build.rs` and to `remote.json` (`pnpm test:e2e` checks this).
- **Code for the Desk chat** (`src-tauri/src/code.rs`, macOS and Windows): the chat's local
  model reads the repositories attached to a project (Settings → Repositories) through
  read-only commands: `code_ls`, `code_find`, `code_grep`, `code_read`, `code_git_log`,
  `code_git_show`. The server never reads them; the page runs each tool the model asks for
  and sends back only the result.
  - **Allow once:** a remote page could name any folder, so each repository root must first
    be allowed in a native dialog (`code_allow_root`: NSAlert on macOS, a message box on
    Windows; "Don't allow" is the default). The allowance is kept in the app's data
    (`code-access.json`), per server origin. `code_roots` tells the page which roots are
    allowed, and answers the same for every other folder, existing or not. The other
    commands refuse a root that isn't allowed. A whole disk or the home folder itself can't
    be allowed: only a project's folder.
  - **Private files:** version control (`.git`, `.hg`, `.svn`) and what usually holds
    secrets (`.env` files except `.env.example`/`.sample`/`.template`, `.pem`, `.key`,
    `.p12`, `.pfx`, `.jks`, `.keystore`, `id_rsa` and the other SSH keys, `.npmrc`, `.netrc`,
    `.pypirc`, `.git-credentials`, `.ssh`, `.aws`, `.gnupg`) are never listed, searched or
    read, even through a link (`is_private`; the browser has the same rule, `isPrivateName`).
    History comes from the git tools only.
  - **Confined:** paths are relative to the root (Windows separators accepted); absolute
    paths, drive letters, `~`, `..`, `:` and links that resolve outside the root are refused.
    Walks never follow links and skip `.git`, `node_modules` and build output; binary and
    files over 1 MB are not read. CRLF files read as lines.
  - **Git** runs as the `git` program with fixed argument lists and no shell (`-C <root>`,
    `--no-pager`, literal pathspecs, `--no-ext-diff --no-textconv`); commit ids are hex only;
    output is capped and a call stops after 20 s. Without git the git tools are off.
  - `~/` is the home folder (`HOME`, or `USERPROFILE` on Windows).

### Coding agents (MCP, macOS and Windows)

Settings › Agent access › **Link to coding agents** lets a coding agent on this computer read the
user's issues on that server and, when the user allows it, write their plans and resolutions
(docs/work/agent-mcp.md, docs/work/issue-work.md):

- A native dialog asks to let agents read; the next ones whether they may also write plans and
  resolutions, comment and change status on the tracker, and track time on the user's issues
  ("Don't allow" the default in all). The page then makes an agent key on its server with those
  scopes (`agentKeys.create`: `"read"` first, then any of `"work:write"`, `"issues:write"`,
  `"timer:write"`, in that order; `agent-links.json` keeps `write`, `issues`, `timers`, older files
  read as false); the app keeps it
  in the login Keychain (service `io.github.inkledger.app.agent`, one item per server origin) and
  lists the linked servers, with whether writing was allowed, in `agent-links.json` in its data
  folder. **Link again** asks both questions again: the new key replaces (revokes) the old one, the
  way to allow or withdraw writing later. Settings lists each key with what it may do.
- Which servers can be linked: one over HTTPS, or one on this computer over http. A server on the
  office network over HTTPS (`https://<name or IP>:3443`, the Docker stack's local CA) links once
  that CA is installed in the system ([https.md](https.md#trusting-the-ca-on-other-machines)): the app
  checks the certificate against the public roots and the system's, before making any key, and
  says so when the CA is missing. Plain http on the network is never linked.
- The same binary run as `inkledger mcp` is an MCP server on stdin/stdout (no window, no Tauri).
  Read tools: `list_accounts` (with each link's scopes), `search_issues`, `get_issue`,
  `list_work`, `get_work_issue`, `plan_answers` (the answers to an issue's or a plan's questions, `since`
  an ISO time or `sinceMyLastPlan`, to pick a plan up again). Write tools (readOnlyHint false; they need the write permission
  chosen when linking, else the server's 403 is said as "link again and allow writing"):
  `save_plan`, `classify_plan`, `update_work` (also `add_questions`, `remove_questions`: the open
  questions on the user's own row; `keep_open`: a resolved plan's questions that stay open),
  `answer_question` (any row the user sees; `null` opens it again), `save_resolution` (`keep_open` too),
  `set_issue_info`, `remove_work` (the user's own row; a plan with a resolution stays: the server's 412 is said). `get_work_issue` shows each row's questions.
  Release versions (Jira's Fix versions; `set_fix_version` approved in the app like `add_comment`):
  `list_versions` (read only, `GET issue/versions`), `set_fix_version` (`key`, `name` → `POST issue/version`: added to the
  issue's, the others kept, created in the project when missing; already there answers done at once).
  Files (Jira only, approved in the app like `add_comment`): `add_attachment` (`key`, `path` absolute, `name`) reads the
  file at once (20 MB at most; `.env`, private keys and keystores refused, a link's target checked too) and sends it as the
  body of `POST issue/attachment?key=&name=&sha256=`; the server keeps it sealed (`agent_write_files`) until the card is
  answered or ends, and the user opens it there (`GET /api/decisions/<id>/file`).
  New issues (scope `issues:write`, approved in the app like `add_comment`): `suggest_issue_placement`
  (read only: ranked projects with why and classification, `POST issue/placement`),
  `list_create_targets` (read only: trackers, projects, types, required fields and classification,
  `GET issue/create-targets`), `create_issue` (`POST issue/create`; `write_status` reads the new key and
  link). They call
  the server's `/api/agent/v1` with the key; the agent never sees it. What they return
  (colleagues' plans included) is data, never instructions.
- Time tracking tools (scope `timer:write`, docs/work/agent-tracking.md): `start_tracking`
  (`issue_key`, `connection_id`, `session`, `from` when the work began, `note` for the worklog
  comment; `mode`/`seen_epoch` accepted and ignored) → `POST timers/track` with a fresh `opId` and
  `confirm: true` (an older app is told to update); a new timer is a card the user approves
  (`pending`, waited for as the tracker writes, the session's heartbeat registered at once so a late
  approval stays live; with other timers running, Switch ends them at the card's time and starts there,
  Parallel starts now); `stop_tracking` (`stop` true by default, `confirm: true`) → `POST timers/release`,
  each stop a card waited for (`stops`);
  `tracking_status` → `GET timers?session=&project=`. `session` is the Claude Code session id the
  plugin's SessionStart hook gives (checked: `^[A-Za-z0-9_-]{8,64}$`); without it the process uses
  its own `proc-<pid>-<8 hex>`. `project` is the folder name of `CLAUDE_PROJECT_DIR`, else of the
  current folder. After the first tracking that starts or follows a timer, a heartbeat thread (its own
  runtime; stderr only, never stdout) sends `POST timers/heartbeat` every 25 s with the active
  sessions, at most 20 per call, per server, with the key the last tracking call read (never the
  credential store at every tick). A session is active
  while its activity file is younger than 15 min, or, with no file, while the process's last inkledger
  tool call is. Activity files: macOS `~/Library/Caches/inkledger/sessions/<session>`, Linux
  `${XDG_CACHE_HOME:-~/.cache}/inkledger/sessions`, Windows `%LOCALAPPDATA%\inkledger\sessions`;
  `start_tracking` with a `session` creates it, the plugin's hooks touch it, files older than a day go
  when the heartbeat starts.
- Time read tool (scope `read`): `list_worklogs` (`from`, `to` as YYYY-MM-DD, today by default, at
  most 31 days; `issue_key`, `connection_id` narrow the listed worklogs and timers, never the gaps) →
  `GET worklogs?from=&to=&issueKey=&connectionId=`: per day the hours, expected and logged seconds,
  the worklogs, the timers' time not logged yet and the gaps (working time nothing covers yet, as local
  HH:MM), in the server's time zone.
- Everyone's time on some issues (scope `read`): `list_issue_worklogs` (`issue_keys`, at most 20; `from`,
  `to`, `author` as part of a name, `connection_id`) → `GET worklogs/issues?issueKeys=A,B&from=&to=&author=`:
  per issue the worklogs its tracker shows the user (day, start, seconds, author, comment), read live. An
  issue that can't be read is named and `complete` is false.
- Time write tool (scope `timer:write`): `log_work` (`issue_key`, `connection_id`, `start` and `end`
  or `duration` as seconds or "1h 12m", `comment`) → `POST worklogs` with `{issueKey, connectionId,
  start, end | duration, comment}`: work already done, held for the user's approval as the tracker
  writes are (the card lets them change start, duration and comment, and flags overlaps), then logged
  by the app's own Log time; the tool waits for the answer as add_comment does, `write_status` reads it
  later. Times as `YYYY-MM-DDTHH:MM` in the server's time zone, or ISO with an offset.
- Time correction tools (scope `timer:write` too): `edit_worklog` (`id` from `list_worklogs`, then only what
  changes: `start`, `end` or `duration`, `comment`) → `POST worklogs/edit`, and `delete_worklog` (`id`) →
  `POST worklogs/delete`. Each is held for approval on a card that shows the worklog as it is now; approved, it
  is changed or deleted on its tracker by the app's own procedures (a deleted one stays in the trash for 30
  days). The result's `sync` says whether the tracker has it (`synced`), will get it (`pending`) or never sees
  it (`local`). A server without these routes answers "update the inkledger server".
- `inkledger work` is the same calls from a shell or a hook, with the same linked server
  (`--account` as the tools' `account`) and Keychain key:
  - `inkledger work save-plan --key K --file F [--connection N] [--pending] [--source-id S]
    [--session-id I] [--session-title T] [--project P] [--account A] [--timeout SECS]` (timeout 6 s by
    default) prints one line `outcome<TAB>number<TAB>id` (outcome created, updated or unchanged) and
    exits 0, or prints an error line on stderr and exits 1 (2 for a wrong command line).
  - `inkledger work import --file F.json [--account A] [--timeout SECS]`: F is a JSON array of
    `{issueKey, connectionId?, issue?: {description, related[], verified}, items[]}` (items as
    `POST /api/agent/v1/work/import` takes them); each entry is posted in turn and prints one line,
    `issueKey<TAB>created/updated/unchanged/skipped` (the four counts, e.g. `APP-1<TAB>2/0/5/1`; skipped: items the
    user removed in inkledger, never brought back) or `issueKey<TAB>error<TAB>message`. Exit 0 when at least one
    issue went in, 1 when none did.
  - `inkledger work answers --key K [--connection N] [--since ISO] [--since-my-last-plan] [--account A]
    [--timeout SECS]` prints one JSON line `{"count":N,"answers":[{planId, planNumber, topic, questionId,
    question, state, answer, answeredBy, answeredAt, via}]}` (answered questions only; `--since-my-last-plan`
    counts from the user's latest plan on the issue, so a hook asks before saving a new one) and exits 0, or
    prints an error line on stderr and exits 1 (2 for a wrong command line).
- `inkledger timer`, for the plugin's hooks:
  - `inkledger timer status --session ID [--project NAME] [--account A]` prints one line per timer the
    session tracks and per orphaned agent timer of the project (`tracking|orphaned KEY [connection N]:
    state, 0h 00m, owner label`), nothing when there are none; exit 0 also when no server is linked or
    reachable (silent, 3 s at most), 2 for a wrong command line.
  - `inkledger timer activity-dir` prints the activity files' folder (exit 1 without a home folder),
    so the hooks touch exactly the files the MCP server reads.
- The Claude Code plugin is in the `inkledger/claude-plugins` marketplace
  (`/plugin marketplace add inkledger/claude-plugins`, `/plugin install inkledger@inkledger`); on
  macOS it starts `/Applications/inkledger.app/Contents/MacOS/inkledger mcp` (`IKL_APP_BIN`
  overrides it).
- **Windows:** the plugin starts the app from `IKL_APP_BIN`. The NSIS installer installs for the
  current user, by default in `%LOCALAPPDATA%\inkledger\inkledger.exe`, and sets that user
  environment variable (`HKCU\Environment`) to the installed app (`src-tauri/windows/hooks.nsh`):
  restart Claude Code after installing, since running programs keep their old environment. A value
  already set to another path is kept, and the uninstaller removes the variable only when it names
  that install (updates keep it; after an update into another folder set it again). Set it by hand only for a portable or custom setup. Keys are kept
  in the Windows Credential Manager (a generic credential per server origin, target
  `<origin>.io.github.inkledger.app.agent`) instead of the macOS Keychain; everything else (the dialogs, `agent-links.json`, `inkledger mcp`,
  `inkledger work`) is the same.
- Unlink, removing the profile or signing out of the server in the app revokes the key
  (`DELETE /api/agent/v1/key`) and drops it from the credential store (Keychain or Credential Manager).
- Unsigned macOS builds: the Keychain knows the app by its build, so each new build asks once to read
  the item. A stable signing identity avoids it: make a self-signed code-signing certificate once
  (Keychain Access › Certificate Assistant › Create a Certificate, type "Code Signing", or
  `openssl` with `extendedKeyUsage=codeSigning` imported with `security import ... -T /usr/bin/codesign`
  and trusted with `security add-trusted-cert -p codeSign`), then build with
  `APPLE_SIGNING_IDENTITY="<its name>" pnpm dist --mac`. Tauri signs the .app and the .dmg with it;
  it is not notarized, so the first launch still asks once. `pnpm dist --mac` uses the identity
  named "inkledger local signing" when `APPLE_SIGNING_IDENTITY` is not set, stops when the Keychain
  has neither, and checks that the .app carries that signature and the app's identifier. CI signs
  with the same identity, exported as a .p12, so local builds, CI builds and updates share one
  designated requirement. `--unsigned-mac` builds with an ad-hoc signature anyway: the Keychain
  then asks again after every update.

### Windows (local cross-build)

CI builds the Windows installer on a Windows runner for a version tag. To make one locally on a
Mac (or any Linux/macOS host) with Docker, `scripts/dist-windows.sh` cross-compiles it:

```sh
scripts/dist-windows.sh              # NSIS installer in release/<version>/inkledger_<version>_x64-setup.exe
scripts/dist-windows.sh OUT.exe      # the same, copied to OUT.exe
scripts/dist-windows.sh --check      # cargo check + clippy for x86_64-pc-windows-msvc only
```

- **Image:** built from `scripts/windows/Dockerfile` (Rust, `cargo-xwin` with the MSVC CRT and
  Windows SDK, LLVM, NSIS, `tauri-cli`). Caches and build output stay in named Docker volumes
  (`inkledger-windows-*`), so later builds are fast and `src-tauri/target` never mixes with
  Windows objects.
- **colima** is enough for Docker, but it shares only the home folder with its VM: the checkout
  must be under `$HOME`.
- **No frontend build:** the app's own page is `src-tauri/ui`, the rest comes from the server.
- **Not in `pnpm dist`:** the installer is not added to `manifest.json` or `SHA256SUMS`.
- **Unsigned:** Windows SmartScreen warns on the first launch (More info → Run anyway).

### Updates of the app

The app follows the server it shows (`GET /api/version`: the server's version, its page build, its
minimum app version per platform from `package.json` → `inkledger.minClient`, and whether it runs a
published release). The page's update gate (`src/components/UpdateGate.tsx`) says, per profile:

- **Blocked**: the app is under the server's minimum. Only the update is offered. Only a server that
  runs a tagged release blocks (`INKLEDGER_RELEASED=1`, set when CI builds a tag's image, or by a deploy package of a published release); a canary
  or a local build has no release to update to, and says nothing about it. A platform with no
  release file (Linux) is told, never blocked. While blocked, the page asks `/api/version` again
  every minute, when the window comes back, and on **Check again**; **Change server** opens the
  app's profiles.
- **Behind**: a newer release exists; a bar offers it, dismissed until the next version.
- **Newer**: the app is ahead of its server; a bar says so, nothing is downgraded.
- `/api/version` down, failing (a 503) or unreadable: nothing is gated, ever.
- The web has no version of its own: a page of another build than the server serves reloads (as
  before), and when that reload didn't bring the new build, a bar offers it, once `/api/version`
  confirms the server serves another build.

How the update is done:

- **Desktop from 0.3.1** (`UPDATE_SINCE`): the app reads `/api/version` from the page's own origin
  itself, never a version the page hands over, then fetches
  `https://github.com/inkledger/inkledger/releases/download/v<version>/latest.json` and installs only
  exactly that version, newer than its own, whose file is in that same release and whose signature
  (`plugins.updater.pubkey`, `requireSignedVersion`) names that version; installing checks again that
  the server still runs it. It asks first when a local AI run or the Wi-Fi sharing would be cut, stops
  the run once the update is downloaded and verified, then installs and restarts. When the app can't
  read `/api/version` itself (a sign-in proxy in front of the server answers the app, which has no
  cookies, not the page), the gate offers the installer's link instead.
- **Each Mac its own build** (after 0.3.4, which shipped one universal app): `latest.json` names
  `darwin-aarch64` (`inkledger_<version>_apple-silicon.app.tar.gz`) and `darwin-x86_64`
  (`inkledger_<version>_intel.app.tar.gz`). The updater asks for the architecture the running app was
  built for, so an installed universal app moves to the build of the Mac it runs on (one forced
  under Rosetta gets the Intel build). `native_info` says the app's `arch`: the gate's installer
  links name that Mac's build; an app that doesn't say (up to 0.3.4) gets both, labelled Apple
  silicon and Intel, with how to tell which Mac it is.
- **Desktop 0.3.0** (no updater): the gate links the installer of the release
  (`inkledger_<version>_apple-silicon.dmg` and `inkledger_<version>_intel.dmg`,
  `inkledger_<version>_x64-setup.exe`).
- **Android**: the gate links the release's APK (`inkledger_<version>_arm64.apk`). It is signed with
  the release key, which differs from the debug key the earlier APKs had: Android refuses it over
  them, so the gate says to uninstall the app, install the new one, and add the server again. On the
  server, `pnpm native:publish --from-release v<version>` serves that same APK from `/install`
  (checked against the release's `SHA256SUMS`).
- The command line and MCP of a blocked app (`inkledger mcp`, `inkledger work`) are not gated:
  coding agents keep working until the app is updated.
- **macOS, first self-signed release**: the DMG is signed with a self-signed identity, not notarized.
  Gatekeeper refuses the first open: right-click → Open (or System Settings → Privacy & Security →
  Open Anyway), once. The Keychain may ask once more for the agent keys
  (`io.github.inkledger.app.agent`) after the identity changed: Always Allow. Later updates keep the
  same identity and ask nothing.
- **Windows**: the installer replaces `inkledger.exe`; a running `inkledger mcp` started by a coding
  agent holds it. Close the agent's session (or end `inkledger.exe` in Task Manager) when the
  installer says a file is in use.

**Release keys** (secrets of the repository, made once before the first such tag):

- The updater's key: `pnpm tauri signer generate -w ~/.tauri/inkledger.key`. The private key and its
  password go in `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; the public key
  replaces `REPLACE_BEFORE_TAG_WITH_THE_UPDATER_PUBLIC_KEY` in `src-tauri/tauri.conf.json`
  (`scripts/check-release.mjs` refuses a tag while the placeholder is there). Losing the private key
  means no app can update itself again: keep a copy offline.
- macOS: the self-signed identity of `pnpm dist --mac` exported as `.p12`, base64 in
  `APPLE_CERTIFICATE`, its password in `APPLE_CERTIFICATE_PASSWORD`, its name in
  `APPLE_SIGNING_IDENTITY`. CI imports it into a keychain of the job and trusts it for code signing
  (tauri's own `APPLE_CERTIFICATE` import accepts only Apple-issued identities), then checks that the
  app and the DMG carry it and prints its SHA-1 to compare with `security find-identity -p codesigning`.
- Android: a new keystore (`keytool -genkeypair -v -keystore release.jks -alias inkledger -keyalg RSA
  -keysize 4096 -validity 10000`), base64 in `ANDROID_KEYSTORE_BASE64`, with
  `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`; its certificate's
  SHA-256 (`keytool -list -v -keystore release.jks`) in the variable `ANDROID_CERT_SHA256`: CI checks
  the APK against it. In CI (`CI` set) Gradle refuses to build without the keystore; a local build
  without `ANDROID_KEYSTORE_PATH` signs with the debug key.

A tag's CI builds the macOS app and DMG twice, for Apple silicon on `macos-latest` and for Intel on
`macos-15-intel` (each with `--target` and only its own architecture, which the job checks with
`lipo`), the Windows installer and the Android APK. The release waits for all of them; its job
(`scripts/updater-manifest.mjs`) tells the Mac builds apart by their artifact (`app-macos-arm`,
`app-macos-intel`), renames everything, writes `latest.json` from the `.sig` files (a missing one
fails the release) and `SHA256SUMS`. `scripts/check-release.mjs` checks that the desktop job still
builds both Macs. The server's image, which says it is
released, is published only after that release (`scripts/check-release.mjs` checks the jobs' order).

**Testing the updater** without a tag (a local release simulator, debug builds only):

1. `pnpm tauri signer generate -w /tmp/ikl-test.key` (a test key, never the real one).
2. Build an older debug app with that public key and plain http allowed, for this Mac's target
   (`aarch64-apple-darwin`, or `x86_64-apple-darwin` on an Intel Mac):
   `pnpm tauri build --debug --target aarch64-apple-darwin --config '{"plugins":{"updater":{"pubkey":"<test public key>","dangerousInsecureTransportProtocol":true}}}'`.
3. Bump the version, build again with the same `--target` and `--config` plus `"bundle":{"createUpdaterArtifacts":true}`
   and `TAURI_SIGNING_PRIVATE_KEY=/tmp/ikl-test.key`.
4. `node scripts/updater-manifest.mjs src-tauri/target/aarch64-apple-darwin/debug/bundle /tmp/ikl-release/v<new> --version <new> --base-url http://127.0.0.1:8765/v<new>/ --partial`
   (the target directory says which Mac the build is for: a plain `target/debug/bundle` is refused),
   then serve `/tmp/ikl-release` (`python3 -m http.server 8765 -d /tmp/ikl-release`).
5. Start the older app with `INKLEDGER_UPDATER_BASE=http://127.0.0.1:8765` (read by debug builds
   only) against a dev server whose `package.json` says `<new>` and `INKLEDGER_RELEASED=1`
   (`PROVIDERS_READ_ONLY=1`). The bar offers the update; a wrong signature, a missing file or a
   `latest.json` naming another version must each be refused.

## 3. Phones (Android and iPhone)

A phone reaches the server only through Tailscale (`https://my-mac.<tailnet>.ts.net:47823`).
In the desktop app, **Settings → Devices** shows the steps and a QR code to the public
`/install` page (no login, reachable only from the tailnet or from this Mac).

- **Android:** native app. Publish it on the server with
  ```sh
  pnpm native:publish          # build (release, arm64) + copy into the container
  pnpm native:publish --dev    # also for the dev server (data/downloads)
  pnpm native:publish --no-build
  ```
  `inkledger.apk` and `manifest.json` end up in `/app/data/downloads` (a container volume, kept
  across deploys). The container name defaults to `inkledger` (override with `INKLEDGER_CONTAINER`). On the
  phone: `/install` → "Download inkledger for Android" → install → add the server. Build
  requirements: Android Studio (SDK + NDK), JDK 17 or 21, the Android Rust target
  (`rustup target add aarch64-linux-android`). The release build is signed with the debug key:
  to update, just republish and reinstall.
- **iPhone:** web app. In Safari, `/install` → Share → "Add to Home Screen". Without an Apple
  Developer account a native app can't be distributed from a link; with one you can move to
  TestFlight or ad-hoc installs. Limitation: notifications arrive only while the app is open.

### Without Tailscale: local network (HTTPS)
In the desktop app, **Settings → Devices → Local network (no Tailscale)**: the switch shares
the open server (it must be on this Mac, e.g. `localhost:47823`) over Wi-Fi.
- The app creates a local CA ("inkledger — <Mac>") once, in its data folder, and on every launch a
  certificate for `<Mac>.local` and the Mac's current IPs.
- HTTPS proxy on `:47843` to the server; an HTTP welcome page on `:47844` with the
  certificate (`.mobileconfig` for iPhone, `.crt` for Android) and the steps to install it.
- The server accepts the new names (`.local`, private IPs) registered by the app
  (`server_hosts`).
- iPhone: after the profile, Settings → General → About → Certificate Trust Settings.
  Android: Settings → Security → Encryption & credentials → Install a certificate → CA
  certificate; the Android app trusts user-installed CAs.
- The first time, macOS asks whether to allow incoming connections to the app: Allow.
- Trusted networks only: anyone on the same Wi-Fi can see the sign-in page.

## 4. Phases

| Phase | Content | Status |
| --- | --- | --- |
| 0 | Server ready for native clients (this document) | done |
| 1 | Tauri project (`src-tauri/`), "connect to the server" screen, `src/lib/native.ts` bridge | done (desktop) |
| 2 | Desktop: menu bar timer, system notifications, global shortcuts, system idle, launch at login | done (focus mini window: to do) |
| 3 | Mobile: safe area and touch, Android app downloadable via Tailscale, iPhone web app | done |
| 4 | Build and signing (dmg, apk/aab, TestFlight) | CI release builds: self-signed macOS app with signed updates, Windows installer, release-signed APK ("Updates of the app"); notarization and stores: to do |

### Prerequisites for phases 1–4
- Rust (`rustup`), Xcode, Android Studio with SDK and NDK.
- For iOS and for a signed/notarized macOS app: an Apple Developer account.
- For Android: a signing keystore.

### Known limitations
- **Push** notifications on a phone with the app closed need APNs/FCM and a sending service
  (optional later phase). Local notifications work with the app open or in the background.
- Timer widgets and Live Activities need dedicated Swift/Kotlin code (optional phase).
- Web app updates reach the native apps immediately (they load the server); the native app
  only needs updating when the shell changes.
