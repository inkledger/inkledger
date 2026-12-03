// The People filter's world (oversight), shared by the Board's and the Issues list's tests: Mario's Jira
// (connection 1) and his GitHub; the catalogue knows Giulia (a followed project: OPS-9) and Luca; their
// issues as people.issues reads them live (faked: tests never reach a tracker).
import { trpcProcs } from "../harness.mjs";

/** The GitHub connection's id, once seeded. */
export let github = 0;
export const seed = async db => {
  const now = Date.now();
  [{ id: github }] = await db.q(
    "INSERT INTO connections (user_id, type, label, base_url, remote_account_id, display_name, options, encrypted_secret, created_at) VALUES (1, 'github', 'Side projects', 'https://api.github.com', '4242', 'Mario Rossi', '{}', 'x', ?) RETURNING id",
    now,
  );
  await db.q("INSERT INTO connection_sync (connection_id, stream, last_ok_at, last_full_at) VALUES (?, 'issues', ?, ?)", github, now, now);
  const row = (connectionId, id, key, assignee, name) =>
    db.q(
      `INSERT INTO issues (user_id, connection_id, jira_id, key, summary, status, status_category, category, project_key, project_name, issue_type, priority, labels, assignee_id, assignee_name, url, synced_at)
       VALUES (1, ?, ?, ?, ?, 'To Do', 'To Do', 'todo', ?, 'Project', 'Task', 'Medium', '[]', ?, ?, ?, ?)`,
      connectionId, id, key, `Followed ${key}`, key.split(/[-#]/)[0], assignee, name, `https://x.example/${key}`, now,
    );
  await row(1, "9001", "OPS-9", "gbianchi", "Giulia Bianchi");
  await row(github, "I_9", "acme/web#9", "777", "Luca Verdi");
};

const DAY = 86_400_000;
/** Giulia's issues on Jira and Luca's on GitHub, as the server reads them. */
export function cardsOf(connectionId, remoteId) {
  const card = (key, remoteKey, summary, status, category, assignee, ago) => ({
    connectionId, remoteId: remoteKey, key, summary, status, category, projectKey: key.split(/[-#]/)[0], issueType: "Task", priority: "Media", priorityRank: null, dueDate: null,
    assignee, url: `https://x.example/${key}`, updatedAt: Date.now() - ago, createdAt: Date.now() - 30 * DAY, statusChangedAt: null, isMine: false, picked: [remoteId],
  });
  if (connectionId === 1 && remoteId === "gbianchi") {
    const giulia = { remoteId: "gbianchi", name: "Giulia Bianchi", avatarUrl: null };
    return [card("DEMO-201", "20201", "Rivedere il contratto", "Da fare", "todo", giulia, DAY), card("DEMO-202", "20202", "Migrare i report", "In corso", "doing", giulia, 2 * DAY), card("DEMO-203", "20203", "Chiudere il trimestre", "Completato", "done", giulia, 3 * DAY), card("OPS-9", "9001", "Followed OPS-9", "To Do", "todo", giulia, 4 * DAY)];
  }
  if (connectionId === github && remoteId === "777") return [card("acme/web#5", "I_5", "Dark mode flickers", "open", "todo", { remoteId: "777", name: "Luca Verdi", avatarUrl: null }, DAY)];
  return [];
}

/** people.issues by the people picked, the ways on of someone else's card, and its move (what was sent kept). */
export async function fakeOversight(page, sent, asked = []) {
  const ours = n => n === "people.issues" || n === "issues.transitions" || n === "issues.transition";
  await page.route(/\/api\/trpc\//, async route => {
    const url = new URL(route.request().url());
    const names = trpcProcs(url);
    if (!names.some(ours)) return route.continue();
    const batched = url.searchParams.has("batch");
    const body = route.request().method() === "POST" ? JSON.parse(route.request().postData() ?? "{}") : JSON.parse(url.searchParams.get("input") ?? "{}");
    let real = [];
    if (!names.every(ours)) {
      // The page may be closing (end of the test): nothing left to answer.
      const res = await route.fetch().catch(() => null);
      if (!res) return;
      real = await res.json().catch(() => []);
    }
    const out = names.map((n, i) => {
      if (!ours(n)) return real[i];
      const args = (batched ? body[i]?.json : body.json) ?? {};
      if (n === "people.issues") {
        asked.push(args);
        const ids = [...new Set(args.who.map(w => w.connectionId))];
        const groups = ids.map(id => {
          const people = args.who.filter(w => w.connectionId === id);
          const cards = people.flatMap(w => cardsOf(id, w.remoteId));
          return { connectionId: id, label: id === 1 ? "Jira" : "Side projects", type: id === 1 ? "jira" : "github", people: people.map(w => ({ remoteId: w.remoteId, count: cardsOf(id, w.remoteId).length, total: cardsOf(id, w.remoteId).length, complete: true, at: Date.now() })), cards, failed: null };
        });
        return { result: { data: { json: { groups, total: groups.reduce((s, g) => s + g.cards.length, 0) } } } };
      }
      if (n === "issues.transitions") {
        return { result: { data: { json: [{ id: "21", name: "Avvia", toStatus: "In corso", toCategory: "doing", requirements: [], executable: true, remoteUrl: null }] } } };
      }
      sent.push(args);
      return { result: { data: { json: { moved: args.key, to: args.toStatus, category: "doing" } } } };
    });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(out) }).catch(() => {});
  });
}

/** A phone's browser: a touch screen (coarse pointer), as the tab bar and touch targets read it. */
export const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

export const pick = async (page, list, name) => {
  await list.getByRole("option", { name: new RegExp(name) }).click();
};

