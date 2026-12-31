// The site's own pages (the docs, the blog post and the changelog come from the repository's Markdown).
import type { ReactNode } from "react";
import { shortcutsByPlatform } from "@contracts/shortcutList";
import { CODESPACES, DEMO, REPO, to, type Page } from "./layout";

export const Shot = ({ src, alt, caption }: { src: string; alt: string; caption: ReactNode }) => (
  <figure className="shot">
    <img src={"/media/" + src} alt={alt} loading="lazy" />
    <figcaption>{caption}</figcaption>
  </figure>
);

export const Cta = () => (
  <div className="cta">
    <a className="button primary" href={DEMO}>
      Explore the demo
    </a>
    <a className="button" href={to("docs/self-hosting/")}>
      Install with Docker
    </a>
    <a className="button quiet" href={CODESPACES}>
      Run it in Codespaces
    </a>
  </div>
);

export const home: Page = {
  path: "",
  title: "inkledger · your time, from every tracker, in one ledger you host",
  description:
    "A self-hosted time tracker for the issues you already have in Jira, GitHub and GitLab: timers, the gaps in your day, worklogs written once. Open source, MIT.",
  body: (
    <>
      <section className="hero">
        <div className="site-row narrow">
          <p className="eyebrow">Self-hosted · open source · MIT</p>
          <h1>Your time, from every tracker, in one ledger you host yourself.</h1>
          <p className="lead">
            inkledger keeps your issues from Jira, GitHub and GitLab in one place, runs your timers, shows the holes in your working day and fills them in seconds. Where the
            tracker keeps time, as Jira does, it writes real worklogs, once, even when the tracker is down.
          </p>
          <Cta />
          <p className="note">The demo runs in your browser on fictional data: nothing you do leaves the page.</p>
        </div>
        <div className="site-row">
          <img className="hero-shot" src="/media/hero.webp" alt="The inkledger dashboard: today's timeline with a running timer, quick stats and issues" />
        </div>
      </section>
      <section className="site-row grid3">
        <div>
          <h2>See the gaps, fill them</h2>
          <p>The day as a timeline: what is logged, what runs, what is missing. Cut a gap into pieces and give each to an issue.</p>
        </div>
        <div>
          <h2>Every tracker, one place</h2>
          <p>Jira Cloud, Server and Data Center, GitHub and GitLab verified on real accounts; more trackers read-only until you allow writes.</p>
        </div>
        <div>
          <h2>Yours, on your server</h2>
          <p>No telemetry. Tracker secrets sealed with AES-256-GCM and used only from your server to the tracker.</p>
        </div>
      </section>
      <section className="site-row">
        <div className="shots">
          <Shot src="fill-the-gap.webp" alt="Filling a gap in the day" caption="Fill the gap: cut a hole, assign the pieces" />
          <Shot src="timesheet-week.webp" alt="The timesheet week view" caption="The week at a glance, closed when it is right" />
        </div>
        <p className="more">
          <a href={to("features/")}>All the features →</a>
        </p>
      </section>
      <section className="site-row band">
        <h2>Coding with Claude Code?</h2>
        <p>
          inkledger links Claude Code to your server: it reads your issues, keeps the plans it makes for them, and writes on the tracker only after you approve it.{" "}
          <a href={to("claude/")}>How it works →</a>
        </p>
      </section>
    </>
  ),
};

export const FEATURES: { slug: string; title: string; text: string }[] = [
  { slug: "day-timeline", title: "Day timeline", text: "The working day with logged time, running timers and the gaps still to fill; cut a gap into pieces and assign each to an issue." },
  { slug: "timers", title: "Timers and quick log", text: "Live timers, familiar syntax (2h 30m, 1d), idle detection and an end-of-day review." },
  { slug: "timesheet-reports", title: "Timesheet and reports", text: "Week and month views, close a week, any date range grouped by day, issue, project or client, CSV export." },
  { slug: "board", title: "Board", text: "One per tracker with its own workflow, by category or with your own columns, plus a pinboard of post-its." },
  { slug: "notes", title: "Private notes", text: "Markdown notes in folders, on their own or linked to an issue, with a diary of each day; kept in inkledger and never sent to the tracker." },
  { slug: "team-time", title: "Team time", text: "Everyone's logged hours against their own schedule, day by day, for a team lead or an admin; a cell opens that person's day." },
  { slug: "issue-chat", title: "Issue chat", text: "Threads about an issue with the teammates who hold it: rich text, files, reactions, permalinks and live updates; a message can become a tracker comment." },
  { slug: "notifications", title: "Notifications", text: "One triage page for assignments, mentions, status changes, chats, TODOs and the projects you follow, with a preview beside the list." },
  { slug: "desk-todo-ideas", title: "Desk, TODO and ideas", text: "Issues side by side on a desk, a plan for today and someday, and raw ideas that grow until they become issues." },
  { slug: "search", title: "Search", text: "One query language for every tracker, also sent to the trackers themselves." },
  { slug: "trackers", title: "Trackers", text: "Jira, GitHub and GitLab verified on real accounts; eighteen more trackers and five time trackers built against simulators, read-only until you allow writes." },
  { slug: "offline-queue", title: "Offline queue", text: "Worklogs wait while a tracker is unreachable and are replayed without duplicates." },
  { slug: "backups-accounts-devices", title: "Backups, accounts, devices", text: "Scheduled Postgres backups with restore, local accounts with invitations, native apps for macOS, Windows and Android, an installable web app for iPhone." },
  { slug: "teams-sso", title: "Teams and sign-on", text: "Roles and teams, single sign-on with OIDC or SAML, SCIM provisioning and an append-only audit log." },
  { slug: "everyday", title: "Made to be used every day", text: "English and Italian, light and dark themes, a ⌘K command palette and keyboard alternatives to every drag and drop." },
];

export const features: Page = {
  path: "features/",
  title: "Features",
  description: "What inkledger does: day timeline, timers, timesheet, reports, board, team time, issue chat, notes, one search for every tracker, an offline queue, backups and native apps.",
  body: (
    <section className="site-row">
      <h1>Features</h1>
      <p className="lead">Everything below is in the open-source app; try most of it in the demo.</p>
      <div className="cards">
        {FEATURES.map((f) => (
          <article key={f.title} className="card">
            <h2>
              <a href={to(`features/${f.slug}/`)}>{f.title}</a>
            </h2>
            <p>{f.text}</p>
          </article>
        ))}
      </div>
      <div className="shots">
        <Shot src="timeline.webp" alt="The day timeline with a running timer" caption="Day timeline with a running timer" />
        <Shot src="board.webp" alt="The board with the pinboard" caption="Board, one per tracker, with its workflow" />
        <Shot src="issue.webp" alt="An issue with its worklogs" caption="Issue details with worklogs and totals" />
        <Shot src="reports.webp" alt="Reports grouped by issue" caption="Reports by day, issue, project or client" />
        <Shot src="team-time.webp" alt="Team time: each person's logged hours by day" caption="Team time against each person's schedule" />
        <Shot src="chat.webp" alt="A chat about an issue with two teammates" caption="Chat about an issue with the teammates who hold it" />
        <Shot src="notifications.webp" alt="The notifications triage page" caption="Notifications: one page to triage" />
        <Shot src="desk.webp" alt="Three issues side by side on the desk" caption="The desk: issues side by side" />
        <Shot src="notes.webp" alt="A private note linked to an issue" caption="Private notes, linked to issues" />
        <Shot src="ideas.webp" alt="Ideas from raw to ready" caption="Ideas, from raw to ready for an issue" />
        <Shot src="dashboard-dark.webp" alt="The dashboard in the dark theme" caption="Light and dark, in every look" />
        <Shot src="mobile-dashboard.webp" alt="The dashboard on a phone" caption="On a phone" />
      </div>
      <p className="more">
        Each feature has its own page: what it is for, how to use it, its shortcuts and its limits. The tracker capabilities, one by one: <a href={to("docs/trackers/")}>the capability matrix</a>.
      </p>
      <Cta />
    </section>
  ),
};

export const claude: Page = {
  path: "claude/",
  title: "inkledger and Claude Code",
  description: "Link Claude Code to your inkledger server: it reads your issues and your repositories' code, keeps the plans it makes, and writes on your tracker only after you approve.",
  body: (
    <section className="site-row narrow">
      <p className="eyebrow">inkledger + Claude Code</p>
      <h1>Your coding agent, on your issues, with your approval.</h1>
      <p className="lead">
        The inkledger desktop app (macOS and Windows) links Claude Code to your server with a key kept in the system's credential store, and only the scopes you choose. The{" "}
        <a href="https://github.com/inkledger/claude-plugins">inkledger plugin</a> comes from a public marketplace.
      </p>
      <h2>What it does</h2>
      <ul className="checks">
        <li>
          <strong>Your issues, read by the agent.</strong> It looks up, filters and reads the issues inkledger syncs, from every tracker, with the key's read scope.
        </li>
        <li>
          <strong>Plans kept with the issue.</strong> The plans an agent makes for an issue, with their resolutions and open questions, are kept in inkledger and shared with the
          teammates who hold the issue (Notes › Work). Each plan has its author, nobody's replaces another's, and several can be merged into one.
        </li>
        <li>
          <strong>Code, with nothing to clone.</strong> The agent finds, searches and reads the files and the git history of the repositories an admin opened to you, from read-only copies your
          server keeps at the last commit. New in 0.3.7; it needs an optional container on the server, off until an admin turns it on.
        </li>
        <li>
          <strong>Time told apart.</strong> The agent can run your timer on the issue it works on, and inkledger shows how much was yours and how much was Claude's.
        </li>
        <li>
          <strong>Nothing written without you.</strong> Comments, status moves, new issues and logged time are held as a request on every page you have open; you can change the text
          first, then approve or reject.
        </li>
      </ul>
      <Shot src="work.webp" alt="Notes › Work: a plan an agent made for an issue, with its resolution" caption="A plan and its resolution, kept with the issue (Notes › Work)" />
      <h2>Where your data goes</h2>
      <p>
        inkledger runs on your server. The agent runs on your computer with your Claude account, and reads only what its key's scopes allow (and, of the code, the repositories an admin opened to you); what it sends to Anthropic is what
        Claude Code sends. The server itself calls Anthropic only if an admin turns Claude on in Settings › AI (off by default).
      </p>
      <p className="more">
        <a href={to("docs/native/")}>Set it up: the desktop app and its agents →</a>
      </p>
    </section>
  ),
};

export interface DocLink {
  path: string;
  title: string;
  about: string;
}

export const docsIndex = (docs: DocLink[]): Page => ({
  path: "docs/",
  title: "Docs",
  description: "How to install, run and connect inkledger: self-hosting with Docker, HTTPS, the native apps and the tracker capability matrix.",
  body: (
    <section className="site-row narrow">
      <h1>Docs</h1>
      <ul className="list">
        {docs.map((d) => (
          <li key={d.path}>
            <a href={to(d.path)}>{d.title}</a>
            <p>{d.about}</p>
          </li>
        ))}
      </ul>
      <p className="more">
        Every <a href={to("shortcuts/")}>keyboard shortcut</a> on one page. Everything else is in the <a href={REPO}>repository</a>.
      </p>
    </section>
  ),
});

const Keys = ({ keys }: { keys: string[] }) => (
  <>
    {keys.map((k, i) => (
      <kbd key={i}>{k}</kbd>
    ))}
  </>
);

/** Every keyboard shortcut, from the same list as the app's "?" dialog (contracts/shortcutList.ts). */
export const shortcutsPage = (): Page => ({
  path: "shortcuts/",
  title: "Keyboard shortcuts",
  description: "Every keyboard shortcut of inkledger, on macOS and on Windows and Linux.",
  body: (
    <article className="site-row narrow">
      <h1>Keyboard shortcuts</h1>
      <p>
        Press <kbd>?</kbd> in the app to see this list. Letter keys work while no text field has the focus; two keys in a row, like <kbd>g</kbd> <kbd>d</kbd>, are pressed one after the other, not together. Where the
        keys differ, macOS is on the left and Windows and Linux on the right.
      </p>
      {shortcutsByPlatform().map((g) => (
        <section key={g.group}>
          <h2>{g.group}</h2>
          <table className="keys">
            <thead>
              <tr>
                <th scope="col">Action</th>
                <th scope="col">macOS</th>
                <th scope="col">Windows and Linux</th>
              </tr>
            </thead>
            <tbody>
              {g.items.map((i, n) => (
                <tr key={n}>
                  <td>{i.label}</td>
                  {i.mac.join("\u0000") === i.other.join("\u0000") ? (
                    <td colSpan={2}>
                      <Keys keys={i.mac} />
                    </td>
                  ) : (
                    <>
                      <td>
                        <Keys keys={i.mac} />
                      </td>
                      <td>
                        <Keys keys={i.other} />
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
      <p>
        Some shortcuts only appear in the app while the feature is on (the pinboard, the TODO list, the Desk's chat). Each installed module can add commands of its own: they are listed in the app's "?" dialog under the
        module's name.
      </p>
    </article>
  ),
});

export const blogIndex = (posts: DocLink[]): Page => ({
  path: "blog/",
  title: "Blog",
  description: "Engineering notes from building inkledger.",
  body: (
    <section className="site-row narrow">
      <h1>Blog</h1>
      <ul className="list">
        {posts.map((d) => (
          <li key={d.path}>
            <a href={to(d.path)}>{d.title}</a>
            <p>{d.about}</p>
          </li>
        ))}
      </ul>
    </section>
  ),
});

const VERIFIED = "16 December 2026";

const Src = ({ href }: { href: string }) => (
  <>
    {" "}
    (<a href={href}>source</a>)
  </>
);

export const compare: Page = {
  path: "compare/",
  title: "inkledger compared",
  description: "How inkledger differs from Jira's own Log work, Tempo Timesheets and Kimai, with the sources for every fact about them.",
  body: (
    <section className="site-row narrow">
      <h1>inkledger compared</h1>
      <p className="lead">
        Facts about other products come from their own pages, checked on {VERIFIED}; each links its source. They change: if one is out of date, please{" "}
        <a href={REPO + "/issues"}>tell us</a>.
      </p>
      <h2>Jira's own Log work</h2>
      <ul>
        <li>
          Jira logs time on one work item at a time, from its Log work action or Time tracking field.
          <Src href="https://support.atlassian.com/jira-software-cloud/docs/log-time-on-an-issue/" />
        </li>
        <li>
          Its built-in Time Tracking report compares original and current estimates for a project.
          <Src href="https://support.atlassian.com/jira/kb/time-tracking-report-in-jira-cloud-project-is-not-accessible/" />
        </li>
        <li>inkledger writes the same Jira worklogs, from a view of your whole day across trackers: the gaps, the timers, the week to close.</li>
      </ul>
      <h2>Tempo Timesheets</h2>
      <ul>
        <li>
          A commercial Jira app, paid through Atlassian, for Jira Cloud and Data Center.
          <Src href="https://marketplace.atlassian.com/apps/6820/tempo-timesheets-for-jira" />
        </li>
        <li>
          Atlassian stopped selling new Data Center apps on 30 March 2026; Data Center reaches its end of life on 28 March 2029.
          <Src href="https://www.tempo.io/cloud-migration" />
        </li>
        <li>inkledger is open source (MIT), free, runs on your own server whatever your Jira, and also keeps time for GitHub and GitLab issues.</li>
      </ul>
      <h2>Kimai</h2>
      <ul>
        <li>
          An open-source time tracker (AGPL-3.0), self-hosted or as a paid cloud service.
          <Src href="https://github.com/kimai/kimai" />
        </li>
        <li>
          Jira worklog sync comes from paid store plugins, such as one at €49 a year.
          <Src href="https://www.kimai.org/en/store/jira-sync.html" />
        </li>
        <li>inkledger is built around the issues already in your trackers and writes their worklogs itself, on Jira, GitHub and GitLab, with nothing to buy.</li>
      </ul>
      <p className="more">
        <a href={DEMO}>See for yourself in the demo →</a>
      </p>
    </section>
  ),
};
