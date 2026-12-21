// The demo's data: a fictional company (Lumen Robotics) with its Jira and GitHub,
// three weeks of worklogs, a running timer, notifications, post-its and a Desk,
// owned by one demo account with a known password. Used by `seed-demo` (api/cli.ts:
// the demo image, Codespaces) and by the static demo's recorder.
// It writes only on a server nobody uses yet (demoSeedRefusal) and in one
// transaction: a failure leaves nothing behind. Every host and address is fictional.
import { randomBytes } from "node:crypto";
import { count, eq } from "drizzle-orm";
import {
  connectionSync,
  connections,
  desks,
  issues,
  notifications,
  pinboardNotes,
  pinboards,
  syncState,
  timers,
  users,
  worklogs,
} from "@db/schema";
import { getDb } from "../queries/connection";
import { DEFAULT_ADMIN } from "@contracts/accounts";
import { addDays } from "@contracts/time";
import { roleByKey } from "../queries/accounts";
import { hashPassword } from "../lib/password";
import { sealSecret } from "../lib/crypto";
import { seedDemoTeam } from "./team";

export const DEMO_USERNAME = "alex";
export const DEMO_JIRA = "https://jira.lumen-robotics.example";
/** GitHub Enterprise on a fictional host: a demo never calls github.com. */
export const DEMO_GITHUB = "https://github.lumen-robotics.example/api/v3";
const GITHUB_WEB = "https://github.lumen-robotics.example";

const PROJECTS: Record<string, string> = { APP: "Mobile App", WEB: "Web Platform", OPS: "Infrastructure", DATA: "Analytics" };
type Category = "To Do" | "In Progress" | "Done";
type Priority = "Highest" | "High" | "Medium" | "Low";
/** key, summary, status, category, type, priority, estimate h, due in days (null) */
export const DEMO_ISSUES: readonly (readonly [string, string, string, Category, string, Priority, number, number | null])[] = [
  ["APP-214", "Offline sync for field inspections", "In Progress", "In Progress", "Story", "High", 16, 3],
  ["APP-221", "Crash when rotating the camera screen on Android 15", "In Progress", "In Progress", "Bug", "Highest", 6, 1],
  ["APP-198", "Biometric sign-in on iOS", "In Review", "In Progress", "Story", "Medium", 10, null],
  ["APP-230", "Push notification preferences screen", "To Do", "To Do", "Task", "Medium", 8, 9],
  ["APP-233", "Reduce cold start time below 1.5 s", "To Do", "To Do", "Improvement", "High", 12, null],
  ["APP-205", "Dark mode polish for charts", "Done", "Done", "Task", "Low", 4, null],
  ["APP-240", "Accessibility audit: VoiceOver labels", "To Do", "To Do", "Task", "Medium", 6, 14],
  ["WEB-512", "Customer portal: invoice history page", "In Progress", "In Progress", "Story", "High", 20, 5],
  ["WEB-498", "Migrate auth to passkeys", "In Review", "In Progress", "Epic", "High", 40, null],
  ["WEB-520", "Fix timezone drift in scheduled reports", "In Progress", "In Progress", "Bug", "Highest", 5, 2],
  ["WEB-505", "Public status page", "Done", "Done", "Story", "Medium", 12, null],
  ["WEB-527", "Search: typo-tolerant matching", "To Do", "To Do", "Improvement", "Medium", 10, null],
  ["WEB-531", "Onboarding checklist for new workspaces", "To Do", "To Do", "Story", "Medium", 14, 12],
  ["WEB-489", "Rate limiting on public API", "Done", "Done", "Task", "High", 8, null],
  ["WEB-534", "CSV import for bulk user invites", "Blocked", "In Progress", "Story", "Low", 6, null],
  ["OPS-77", "Postgres 17 upgrade on staging", "In Progress", "In Progress", "Task", "High", 6, 4],
  ["OPS-81", "Nightly backups to object storage", "To Do", "To Do", "Task", "Medium", 4, 7],
  ["OPS-69", "Kubernetes autoscaling for workers", "Done", "Done", "Story", "Medium", 10, null],
  ["OPS-84", "Alert fatigue: tune on-call thresholds", "To Do", "To Do", "Improvement", "Low", 3, null],
  ["OPS-86", "Rotate TLS certificates before expiry", "In Progress", "In Progress", "Task", "Highest", 2, 0],
  ["DATA-42", "Weekly retention dashboard", "In Progress", "In Progress", "Story", "Medium", 12, 6],
  ["DATA-39", "Event schema v2 rollout", "In Review", "In Progress", "Task", "High", 8, null],
  ["DATA-45", "Churn prediction prototype", "To Do", "To Do", "Spike", "Low", 16, null],
  ["DATA-31", "Backfill missing events from March", "Done", "Done", "Task", "Medium", 5, null],
  ["DATA-48", "Self-serve SQL for product managers", "To Do", "To Do", "Story", "Medium", 18, 20],
];
const FAVORITES = ["APP-214", "WEB-512", "OPS-86"];
const CATEGORY: Record<Category, "todo" | "doing" | "done"> = { "To Do": "todo", "In Progress": "doing", Done: "done" };
const RANK: Record<Priority, number> = { Highest: 0, High: 1, Medium: 2, Low: 3 };

/** The same person on GitHub: firmware and docs live there. key, title, open/closed, labels, due in days (null). */
export const DEMO_GITHUB_ISSUES: readonly (readonly [string, string, "open" | "closed", readonly string[], number | null])[] = [
  ["lumen-robotics/firmware#58", "Motor controller drops CAN frames under load", "open", ["bug", "firmware"], 2],
  ["lumen-robotics/firmware#61", "OTA update: resume after power loss", "open", ["enhancement"], 8],
  ["lumen-robotics/firmware#47", "Battery telemetry every 5 s", "closed", ["enhancement"], null],
  ["lumen-robotics/docs#112", "Field inspection guide for the new app", "open", ["docs"], 10],
  ["lumen-robotics/docs#108", "API reference: webhooks", "closed", ["docs"], null],
  ["lumen-robotics/sdk-python#23", "Async client for the telemetry API", "open", ["enhancement", "good first issue"], null],
];

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** ms at h:m on the local day of `base` (the server's zone is the user's: lib/tz). */
const at = (base: number, h: number, m = 0) => {
  const d = new Date(base);
  d.setHours(h, m, 0, 0);
  return d.getTime();
};
const localKey = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/**
 * Why the demo may not be written here, or null when it may: only on a server
 * nobody uses yet, that is with no other account than the untouched bootstrap
 * admin (ensureAdmin) and no tracker, issue or worklog. A real server is never seeded.
 */
export async function demoSeedRefusal(): Promise<string | null> {
  const db = getDb();
  const accounts = await db.select({ username: users.username, mustChange: users.mustChangePassword }).from(users);
  if (accounts.some((a) => a.username !== DEFAULT_ADMIN || a.mustChange !== 1)) return "the server already has accounts in use";
  for (const [name, table] of [["trackers", connections], ["issues", issues], ["worklogs", worklogs]] as const) {
    const [{ n }] = await db.select({ n: count() }).from(table);
    if (n > 0) return `the server already has ${name}`;
  }
  return null;
}

export interface DemoAccount {
  username: string;
  password: string;
}

/**
 * Writes the demo (see the file's head) for `now` (default: the current time;
 * today's worklogs stop before it, the timer started 52 minutes earlier).
 * Throws, writing nothing, when demoSeedRefusal says no.
 */
export async function seedDemo(o: { now?: number; password?: string } = {}): Promise<DemoAccount> {
  const refusal = await demoSeedRefusal();
  if (refusal) throw new Error(`not seeding the demo: ${refusal}`);
  const now = o.now ?? Date.now();
  const T = new Date(now);
  const today = at(now, 0);
  const password = o.password ?? randomBytes(9).toString("base64url");
  const passwordHash = await hashPassword(password);
  const owner = await roleByKey("owner");
  const member = await roleByKey("member");
  // Deterministic randomness: the same data every run.
  let s = 42;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const pickOne = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)];

  await getDb().transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        username: DEMO_USERNAME,
        displayName: "Alex Morgan",
        email: "alex.morgan@lumen-robotics.example",
        role: "admin",
        roleId: owner?.id ?? null,
        passwordHash,
        createdAt: T,
      })
      .returning({ id: users.id });
    const userId = user.id;
    const tracker = async (values: Omit<typeof connections.$inferInsert, "userId" | "encryptedSecret">) => {
      const [c] = await tx.insert(connections).values({ ...values, userId, encryptedSecret: "", createdAt: T }).returning({ id: connections.id });
      await tx.update(connections).set({ encryptedSecret: sealSecret("demo", c.id) }).where(eq(connections.id, c.id));
      // Looks synced: the app runs no first sync on open, and the demo turns background sync off.
      for (const stream of ["issues", "worklogs"]) {
        await tx.insert(connectionSync).values({ connectionId: c.id, stream, lastOkAt: new Date(now - 4 * MINUTE), lastFullAt: T });
      }
      return c.id;
    };
    const jira = await tracker({
      type: "jira",
      baseUrl: DEMO_JIRA,
      remoteAccountId: "amorgan",
      displayName: "Alex Morgan",
      options: JSON.stringify({ deployment: "server", authType: "basic", username: "alex.morgan" }),
    });
    const github = await tracker({ type: "github", label: "GitHub", baseUrl: DEMO_GITHUB, remoteAccountId: "4242", displayName: "Alex Morgan" });
    await tx.insert(syncState).values({ userId, lastSyncAt: new Date(now - 4 * MINUTE), lastFullSyncAt: T });

    for (const [key, summary, status, cat, type, prio, est, due] of DEMO_ISSUES) {
      const project = key.split("-")[0];
      const fav = FAVORITES.indexOf(key);
      const activity = now - Math.floor(rnd() * 5 * DAY);
      await tx.insert(issues).values({
        userId,
        connectionId: jira,
        remoteId: key,
        key,
        summary,
        status,
        statusCategory: cat,
        category: CATEGORY[cat],
        priorityRank: RANK[prio],
        projectKey: project,
        projectName: PROJECTS[project],
        issueType: type,
        priority: prio,
        assigneeId: "amorgan",
        assigneeName: "Alex Morgan",
        reporterName: pickOne(["Priya Shah", "Marco Bianchi", "Lena Fischer", "Tom Becker"]),
        url: `${DEMO_JIRA}/browse/${key}`,
        syncedAt: T,
        favorite: fav >= 0 ? 1 : 0,
        favoriteRank: Math.max(fav, 0),
        timeEstimateSeconds: est * 3600,
        timeSpentSeconds: Math.round(est * 3600 * (cat === "Done" ? 1 : rnd() * 0.8)),
        dueDate: due === null ? null : localKey(addDays(new Date(today), due).getTime()),
        remoteUpdatedAt: activity,
        activityAt: activity,
        remoteCreatedAt: now - Math.floor((3 + rnd() * 40) * DAY),
      });
    }
    for (const [i, [key, title, state, labels, due]] of DEMO_GITHUB_ISSUES.entries()) {
      const repo = key.split("#")[0];
      const activity = now - Math.floor(rnd() * 4 * DAY);
      await tx.insert(issues).values({
        userId,
        connectionId: github,
        remoteId: `I_demo${i}`,
        key,
        summary: title,
        status: state === "open" ? "Open" : "Closed",
        statusCategory: state === "open" ? "To Do" : "Done",
        category: state === "open" ? "todo" : "done",
        projectKey: repo,
        projectName: repo.split("/")[1],
        issueType: "Issue",
        labels: JSON.stringify(labels),
        assigneeId: "4242",
        assigneeName: "Alex Morgan",
        reporterName: pickOne(["Priya Shah", "Lena Fischer"]),
        url: `${GITHUB_WEB}/${repo}/issues/${key.split("#")[1]}`,
        syncedAt: T,
        dueDate: due === null ? null : localKey(addDays(new Date(today), due).getTime()),
        remoteUpdatedAt: activity,
        activityAt: activity,
        remoteCreatedAt: now - Math.floor((5 + rnd() * 30) * DAY),
      });
    }

    // Three weeks of worklogs on working days, and today's until now.
    const connectionOf = new Map<string, number>([
      ...DEMO_ISSUES.map(([key]) => [key, jira] as const),
      ...DEMO_GITHUB_ISSUES.map(([key]) => [key, github] as const),
    ]);
    const active = [
      ...DEMO_ISSUES.filter((i) => i[3] !== "To Do").map((i) => i[0]),
      ...DEMO_GITHUB_ISSUES.filter((g) => g[2] === "open").slice(0, 2).map((g) => g[0]),
    ];
    let n = 1;
    const log = async (issueKey: string, start: number, minutes: number, comment = "") => {
      if (start + minutes * MINUTE > now) return;
      await tx.insert(worklogs).values({
        userId,
        connectionId: connectionOf.get(issueKey) ?? jira,
        issueKey,
        remoteId: `demo-${n++}`,
        timeSpentSeconds: minutes * 60,
        started: new Date(start),
        comment,
        authorAccountId: connectionOf.get(issueKey) === github ? "4242" : "amorgan",
        syncedAt: T,
      });
    };
    const notes = ["Pairing with Priya", "Code review", "Implementation", "Investigation", "Tests and fixes", "Standup + planning", ""];
    for (let d = 20; d >= 1; d--) {
      const day = today - d * DAY;
      const weekday = new Date(day).getDay();
      if (weekday === 0 || weekday === 6) continue;
      for (const [from, to] of [[9 * 60, 13 * 60], [14 * 60, 18 * 60]]) {
        let m = from;
        while (m < to) {
          const len = Math.min(to - m, pickOne([45, 60, 75, 90, 120]));
          if (rnd() < 0.06) break; // some days end early: goals are not always met
          await log(pickOne(active), at(day, 0, m), len, pickOne(notes));
          m += len;
        }
      }
    }
    await log("OPS-86", at(today, 9), 30, "Standup + planning");
    await log("APP-221", at(today, 9, 30), 105, "Reproduced on Pixel 8, fix in review");
    await log("WEB-520", at(today, 11, 15), 85, "Root cause: DST in cron parser");
    // 12:40–13:00 left open: a gap to fill.
    await log("APP-214", at(today, 14), 90, "Queue persistence");
    // 15:30 onwards open too; the timer runs for the last 52 minutes.
    await tx.insert(timers).values({
      userId,
      connectionId: jira,
      issueKey: "WEB-512",
      state: "running",
      startedAt: new Date(now - 52 * MINUTE),
      note: "Invoice table + filters",
      createdAt: T,
      updatedAt: T,
    });

    const notify = (kind: string, issueKey: string, detail: string, ago: number) =>
      tx.insert(notifications).values({ userId, kind, issueKey, detail, dedupe: `${kind}-${issueKey}`, createdAt: new Date(now - ago) });
    await notify("assigned", "APP-240", "", 25 * MINUTE);
    await notify("priority", "APP-221", "Highest", 2 * 60 * MINUTE);
    await notify("due", "OPS-86", localKey(today), 5 * 60 * MINUTE);

    const [board] = await tx.insert(pinboards).values({ userId, name: "Sprint 42", createdAt: T }).returning({ id: pinboards.id });
    const postIt = (issueKey: string | null, note: string, color: string, x: number, y: number, rotation: number) =>
      tx.insert(pinboardNotes).values({ userId, boardId: board.id, issueKey, note, color, x, y, rotation, z: 1, createdAt: T, updatedAt: T });
    await postIt("WEB-512", "Demo to finance on Thursday", "yellow", 40, 40, -2);
    await postIt("APP-221", "Ask QA for a Pixel 8", "pink", 300, 70, 2);
    await postIt(null, "Retro: fewer meetings on Wednesdays", "blue", 120, 260, 1);
    await postIt("DATA-42", "Check numbers with Lena", "green", 420, 250, -1);

    // The Desk: three issues side by side, one parked.
    const pane = (key: string) => ({ connectionId: jira, key, remoteId: key });
    await tx.insert(desks).values({
      userId,
      layout: JSON.stringify({ v: 1, preset: "cols-3", tracks: {}, panes: [pane("APP-214"), pane("WEB-512"), pane("APP-221")], parked: [pane("OPS-86")], maximized: null, compare: false, onlyDifferences: false, noteId: null }),
      createdAt: T,
      updatedAt: T,
    });

    await seedDemoTeam({ tx, now, today, userId, jira, jiraBase: DEMO_JIRA, memberRoleId: member?.id ?? null, at, localKey });
  });
  return { username: DEMO_USERNAME, password };
}
