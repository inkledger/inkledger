// The demo company's team at work (api/demo/seed.ts calls it in the same transaction): four
// teammates on the same Jira, a team, their time this month, an issue chat, private notes, ideas,
// and the plans, resolutions and assessments coding agents saved on issues. Everything fictional.
// Only additions: the demo account's own time, timer and notifications stay as seed.ts writes them.
import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { chatMembers, chatMessages, chatReactions, chatThreads, connections, ideas, issueWork, issueWorkIssues, issueWorkTags, issues, markdownNotes, statusPolicies, statusSnapshots, teamMembers, teams, users, worklogs } from "@db/schema";
import { hashPassword } from "../lib/password";
import type { Db } from "../queries/connection";
import { noteDerived } from "../queries/noteSearch";
import { sealSecret } from "../lib/crypto";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface DemoScene {
  tx: Tx;
  now: number;
  /** Local midnight of today */
  today: number;
  userId: number;
  jira: number;
  jiraBase: string;
  memberRoleId: number | null;
  /** ms at h:m on the local day of base */
  at: (base: number, h: number, m?: number) => number;
  localKey: (ms: number) => string;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** username, full name, Jira account, the issues they work on */
const TEAMMATES = [
  ["priya", "Priya Shah", "pshah", ["APP-221", "APP-198", "APP-233", "APP-214"]],
  ["marco", "Marco Bianchi", "mbianchi", ["WEB-498", "WEB-520", "WEB-527", "WEB-512"]],
  ["lena", "Lena Fischer", "lfischer", ["DATA-42", "DATA-39", "DATA-45", "APP-214"]],
  ["tom", "Tom Becker", "tbecker", ["OPS-77", "OPS-84", "OPS-86", "WEB-534"]],
] as const;

/** A row as a new insert takes it: the database numbers it. */
const withoutId = <R extends { id: number }>(row: R): Omit<R, "id"> => Object.fromEntries(Object.entries(row).filter(([k]) => k !== "id")) as Omit<R, "id">;

const hashOf = (text: string) => createHash("sha256").update(text.replace(/\r\n?/g, "\n").trim(), "utf8").digest("hex");

export async function seedDemoTeam(s: DemoScene): Promise<void> {
  const { tx, now, today, userId, jira, jiraBase, at, localKey } = s;
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const T = new Date(now);
  const ago = (ms: number) => new Date(now - ms);

  // Teammates, each with their own connection to the same Jira and the issues it shows them.
  const mates = new Map<string, number>();
  for (const [username, name, account, keys] of TEAMMATES) {
    const [u] = await tx
      .insert(users)
      // A password nobody knows: they have signed in before (no pending invite), the demo signs in only as its own account.
      .values({ username, displayName: name, email: `${username}@lumen-robotics.example`, role: "member", roleId: s.memberRoleId, passwordHash: await hashPassword(randomBytes(18).toString("base64url")), createdAt: new Date(now - 60 * DAY) })
      .returning({ id: users.id });
    const [c] = await tx
      .insert(connections)
      .values({ userId: u.id, type: "jira", baseUrl: jiraBase, remoteAccountId: account, displayName: name, options: JSON.stringify({ deployment: "server", authType: "basic", username: account }), encryptedSecret: "", createdAt: T })
      .returning({ id: connections.id });
    await tx.update(connections).set({ encryptedSecret: sealSecret("demo", c.id) }).where(eq(connections.id, c.id));
    // The same issues as the demo account's copy, held by them (a chat or a plan reaches who holds it).
    const held = await tx.select().from(issues).where(and(eq(issues.userId, userId), eq(issues.connectionId, jira)));
    await tx.insert(issues).values(held.map((row) => ({ ...withoutId(row), userId: u.id, connectionId: c.id, favorite: 0, favoriteRank: 0 })));
    mates.set(username, u.id);
    // Their time this month on working days, up to yesterday: a full day for most, a short one now and then.
    let n = 1;
    const first = new Date(today);
    first.setDate(1);
    for (let day = first.getTime(); day < today; day += DAY) {
      const weekday = new Date(day).getDay();
      if (weekday === 0 || weekday === 6) continue;
      let m = 9 * 60;
      const end = rnd() < 0.12 ? 13 * 60 : rnd() < 0.2 ? 17 * 60 : 18 * 60;
      while (m < end) {
        if (m === 13 * 60) m = 14 * 60;
        const len = Math.min(end - m, [60, 90, 120, 150][Math.floor(rnd() * 4)]);
        await tx.insert(worklogs).values({
          userId: u.id,
          connectionId: c.id,
          issueKey: keys[Math.floor(rnd() * keys.length)],
          remoteId: `demo-${username}-${n++}`,
          timeSpentSeconds: len * 60,
          started: new Date(at(day, 0, m)),
          comment: "",
          authorAccountId: account,
          syncedAt: T,
        });
        m += len;
      }
    }
  }
  const priya = mates.get("priya")!;
  const marco = mates.get("marco")!;
  const lena = mates.get("lena")!;
  const tom = mates.get("tom")!;

  // One team, led by the demo account.
  const [team] = await tx.insert(teams).values({ name: "Field apps", createdAt: new Date(now - 60 * DAY) }).returning({ id: teams.id });
  await tx.insert(teamMembers).values([
    { teamId: team.id, userId, role: "lead" },
    ...[priya, marco, lena, tom].map((id) => ({ teamId: team.id, userId: id, role: "member" })),
  ]);
  // The Jira workflow as this server last saw it, and the status each situation moves an issue to.
  const workflow = [["1", "To Do", "todo"], ["3", "In Progress", "doing"], ["10101", "In Review", "doing"], ["10102", "Blocked", "doing"], ["10200", "In Test", "doing"], ["10001", "Done", "done"]] as const;
  await tx.insert(statusSnapshots).values(workflow.map(([statusId, name, category]) => ({ connectionId: jira, statusId, name, category, seenAt: T })));
  const rule = (owner: { userId: number } | { teamId: number }, situation: string, statusId: string, allowBackward = false) => {
    const target = workflow.find((w) => w[0] === statusId)!;
    return { ...owner, trackerType: "jira", trackerBase: jiraBase, projectKey: null, situation, targetStatusId: statusId, targetStatusName: target[1], allowBackward, updatedBy: userId, updatedAt: T };
  };
  await tx.insert(statusPolicies).values([
    rule({ teamId: team.id }, "started", "3"),
    rule({ teamId: team.id }, "fixPushed", "10101"),
    rule({ teamId: team.id }, "inTest", "10200"),
    rule({ teamId: team.id }, "verified", "10001"),
    rule({ teamId: team.id }, "reopened", "3", true),
    rule({ userId }, "needsInfo", "10102"),
  ]);
  await tx.insert(issueWorkTags).values([
    { teamId: team.id, tag: "offline", meaning: "Works without a network and syncs later", createdBy: userId, createdAt: T },
    { teamId: team.id, tag: "android", meaning: "Android only", createdBy: priya, createdAt: T },
    { teamId: team.id, tag: "release-blocker", meaning: "Must ship before the next release", createdBy: userId, createdAt: T },
  ]);

  // A chat about the camera crash with Priya and Marco, and one about invoices with Lena (unread).
  const issueOf = async (key: string) => (await tx.select({ remoteId: issues.remoteId, summary: issues.summary, status: issues.status, statusCategory: issues.statusCategory }).from(issues).where(and(eq(issues.userId, userId), eq(issues.key, key))))[0];
  const chat = async (key: string, members: number[], lines: readonly (readonly [number, string, number])[], readAll: boolean, reactions: readonly (readonly [number, number, string])[] = []) => {
    const issue = await issueOf(key);
    const opened = now - lines[0][2] - 2 * MINUTE;
    const [thread] = await tx
      .insert(chatThreads)
      .values({ createdBy: members[0], trackerType: "jira", trackerBase: jiraBase, issueRemoteId: issue.remoteId, issueKey: key, issueTitle: issue.summary, issueStatus: issue.status, issueCategory: issue.statusCategory, createdAt: new Date(opened), lastMessageAt: ago(lines.at(-1)![2]) })
      .returning({ id: chatThreads.id });
    const [system] = await tx.insert(chatMessages).values({ threadId: thread.id, authorId: members[0], kind: "system", system: JSON.stringify({ kind: "opened" }), createdAt: new Date(opened) }).returning({ id: chatMessages.id });
    const ids: number[] = [];
    for (const [author, body, before] of lines) {
      const [m] = await tx.insert(chatMessages).values({ threadId: thread.id, authorId: author, body, createdAt: ago(before) }).returning({ id: chatMessages.id });
      ids.push(m.id);
    }
    for (const [line, who, emoji] of reactions) await tx.insert(chatReactions).values({ messageId: ids[line], userId: who, emoji, createdAt: T });
    await tx.insert(chatMembers).values(
      members.map((id) => ({ threadId: thread.id, userId: id, role: id === members[0] ? "owner" : "member", joinedAt: new Date(opened), lastReadId: id === userId && !readAll ? system.id : ids.at(-1)! })),
    );
  };
  await chat(
    "APP-221",
    [priya, userId, marco],
    [
      [priya, "Reproduced on a Pixel 8 with Android 15: rotating while the preview starts crashes every time.", 26 * HOUR],
      [userId, "The camera session is released twice. I have a fix in review, a lifecycle observer instead of onPause.", 25 * HOUR],
      [marco, "Does it touch the web upload? The portal reads the same EXIF fields.", 5 * HOUR],
      [userId, "No, only the capture screen. EXIF stays as it is.", 4 * HOUR],
      [priya, "QA confirmed on three devices, no crash in 50 rotations. I'll move it to In Review.", 40 * MINUTE],
    ],
    true,
    [[1, priya, "👍"], [4, userId, "🎉"], [4, marco, "✅"]],
  );
  await chat(
    "WEB-512",
    [lena, userId],
    [
      [lena, "Finance wants the invoice history filtered by cost centre too. Can the table take one more filter?", 3 * HOUR],
      [lena, "Not for Thursday's demo, the week after is fine.", 2 * HOUR + 50 * MINUTE],
    ],
    false,
  );

  // Private notes: a folder for the sprint, a design note on an issue, today's standup.
  const note = async (title: string, body: string, o: { parentId?: string | null; issueKey?: string; kind?: "note" | "folder"; daysAgo?: number; position?: number }) => {
    const derived = noteDerived(title, body);
    const when = now - (o.daysAgo ?? 0) * DAY - 3 * HOUR;
    const [row] = await tx
      .insert(markdownNotes)
      .values({
        userId,
        parentId: o.parentId ?? null,
        kind: o.kind ?? "note",
        position: o.position ?? 0,
        title,
        body,
        bodyText: derived.bodyText,
        searchTitle: derived.searchTitle,
        searchText: derived.searchText,
        connectionId: o.issueKey ? jira : null,
        issueKey: o.issueKey ?? null,
        notedOn: o.kind === "folder" ? null : localKey(when),
        createdAt: new Date(when),
        updatedAt: new Date(when),
      })
      .returning({ id: markdownNotes.id });
    return row.id;
  };
  const sprint = await note("Sprint 42", "", { kind: "folder" });
  await note("Standup", "- Camera crash fix in review, QA on three devices\n- Invoice page: filters done, export next\n- Blocked: TLS certificates need the ops vault key", { parentId: sprint, position: 0 });
  await note(
    "Offline sync: decisions",
    "## Queue\n\nInspections are saved to a local queue first and sent in order once the device is online.\n\n## Conflicts\n\nLast write wins per field, the server's time decides a tie.\n\n## Open\n\n- Photos larger than 8 MB: resize on the device?\n- How long do we keep a failed item?",
    { parentId: sprint, issueKey: "APP-214", position: 1, daysAgo: 2 },
  );
  await note("Retro ideas", "- Fewer meetings on Wednesdays\n- Pair on reviews longer than 400 lines\n- Demo every Thursday", { parentId: sprint, position: 2, daysAgo: 5 });
  await note("1:1 with Priya", "Wants to lead the accessibility audit (APP-240). Agreed: she drafts the checklist this week.", { daysAgo: 1, position: 1 });

  // Ideas, raw to ready.
  const idea = (title: string, body: string, state: string, position: number, extra: Partial<typeof ideas.$inferInsert> = {}) =>
    tx.insert(ideas).values({ userId, title, body, state, position, createdAt: new Date(now - (position + 1) * DAY), updatedAt: new Date(now - position * HOUR), ...extra });
  await idea("Offline map tiles for inspectors", "Basements and car parks have no signal: cache the site's map before leaving the office.", "raw", 0);
  await idea("Weekly digest e-mail for managers", "", "raw", 1);
  await idea("Scan a QR code on the device to open its inspection", "Every robot has a QR sticker already.", "refining", 0, {
    acceptance: JSON.stringify([{ id: "a1", text: "Opens the device's last inspection" }, { id: "a2", text: "Works offline" }]),
    questions: JSON.stringify([{ id: "q1", text: "Old stickers use the serial number, new ones the asset id: both?", answer: null, blocking: true }]),
    labels: JSON.stringify(["mobile"]),
  });
  await idea("Export inspections as PDF for customers", "Customers ask for a signed report after each visit.", "ready", 0, {
    acceptance: JSON.stringify([{ id: "a1", text: "One PDF per inspection, with photos" }, { id: "a2", text: "The customer's logo on the cover" }]),
    labels: JSON.stringify(["portal", "customers"]),
    estimateSeconds: 12 * 3600,
  });

  // Issue work: plans and resolutions saved by coding agents, and a triage of bugs.
  const anchor = async (key: string) => ({ trackerType: "jira", trackerBase: jiraBase, remoteId: (await issueOf(key)).remoteId, issueKey: key });
  const work = async (key: string, v: Partial<typeof issueWork.$inferInsert> & Pick<typeof issueWork.$inferInsert, "kind" | "number" | "authorId" | "status">, hoursAgo: number) => {
    const [row] = await tx
      .insert(issueWork)
      .values({ ...(await anchor(key)), relation: "new", ...v, hash: v.planText ? hashOf(v.planText) : null, createdAt: ago(hoursAgo * HOUR), updatedAt: ago(hoursAgo * HOUR) })
      .returning({ id: issueWork.id });
    return row.id;
  };
  const offlinePlan = [
    "## Goal",
    "Inspections saved on the device without a network, sent in order when it is back, never twice.",
    "",
    "## Steps",
    "1. A local queue (SQLite) with one row per inspection and its photos.",
    "2. A sync worker that sends the oldest item first and retries with backoff.",
    "3. An idempotency key per inspection, so a retry after a lost answer is not a duplicate.",
    "4. A banner with what is still waiting, and a manual \"Send now\".",
    "",
    "## Tests",
    "- Airplane mode for 48 h, then back online: every inspection arrives once.",
    "- Kill the app halfway through a send.",
  ].join("\n");
  const plan = await work("APP-214", { kind: "plan", number: 1, authorId: userId, status: "done", implemented: true, topic: "Offline queue", tags: JSON.stringify(["offline"]), summary: "Local queue, ordered sync, idempotency keys", planText: offlinePlan, sessionTitle: "offline queue", project: "field-app" }, 50);
  await work(
    "APP-214",
    {
      kind: "resolution",
      number: 1,
      authorId: userId,
      status: "done",
      planId: plan,
      topic: "Offline queue",
      tags: JSON.stringify(["offline"]),
      summary: "Queue and sync worker in place, photos still resized on upload",
      sections: JSON.stringify({
        problem: "Inspectors lost work in basements and car parks: the app needed a network to save.",
        changes: "A local queue with a sync worker; each inspection carries an idempotency key the API checks.",
        files: "app/sync/queue.ts, app/sync/worker.ts, api/inspections/create.ts",
        verification: "48 h in airplane mode on two devices, 120 inspections, each arrived once.",
        risks: "Photos over 8 MB are slow on 3G: resizing on the device is a follow-up.",
      }),
      commits: JSON.stringify([
        { hash: "4f1c2a9", repo: "lumen-robotics/field-app", date: localKey(now - DAY), subject: "feat(sync): local queue for inspections" },
        { hash: "b83e0d4", repo: "lumen-robotics/field-app", date: localKey(now - DAY), subject: "feat(api): idempotency key on create" },
      ]),
    },
    20,
  );
  await tx.insert(issueWorkIssues).values({ ...(await anchor("APP-214")), description: "Field inspections must work offline for up to 48 h.", related: JSON.stringify(["APP-221", "APP-233"]), updatedBy: userId, updatedAt: ago(20 * HOUR) });
  await work(
    "APP-221",
    {
      kind: "plan",
      number: 1,
      authorId: priya,
      status: "approved",
      topic: "Camera lifecycle",
      tags: JSON.stringify(["android", "release-blocker"]),
      summary: "Release the camera session once, from a lifecycle observer",
      planText: "## Cause\nThe session is released in onPause and again in onDestroy when the screen rotates.\n\n## Fix\n1. Move the release to a lifecycle observer.\n2. Guard the release with the session's state.\n3. A rotation test on the emulator in CI.",
      questions: JSON.stringify([{ id: "q1", text: "Do tablets in landscape lock hit the same path?", askedBy: priya, askedAt: now - 30 * HOUR, answer: null, answeredBy: null, answeredAt: null }]),
      sessionTitle: "camera crash",
      project: "field-app",
    },
    30,
  );
  await work("WEB-520", { kind: "plan", number: 1, authorId: marco, status: "pending", topic: "Scheduled reports", summary: "Store schedules in the customer's zone, convert at send time", planText: "## Cause\nSchedules are stored in UTC, so a report set for 08:00 moves by an hour at each DST change.\n\n## Fix\n1. Keep the customer's zone with each schedule.\n2. Compute the next run in that zone.\n3. A migration for existing schedules.", sessionTitle: "report drift", project: "portal" }, 6);
  const triage = "Bug triage · " + localKey(now - 2 * DAY);
  const assess = (key: string, number: number, verdict: string, evidence: string, next: string) =>
    work(key, { kind: "assessment", number, authorId: marco, status: "done", batch: triage, sections: JSON.stringify({ verdict, evidence, next }) }, 48);
  await assess("WEB-520", 1, "partial", "Reports sent in the right hour since the hotfix, but schedules made before it still drift.", "Migrate the old schedules.");
  await assess("APP-221", 1, "notResolved", "Still crashes on Android 15 when rotating during the preview.", "Priya's plan, then QA on three devices.");
  await assess("WEB-534", 1, "needsInfo", "Which CSV columns does HR export? The sample has none for the cost centre.", "Ask HR for a real export.");
  await assess("OPS-77", 1, "resolved", "Staging runs Postgres 17 since Monday, backups restored fine.", "Plan production for next week.");
  void lena;
  void tom;
}
