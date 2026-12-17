// Where a plan was written (docs/work/issue-links-and-plan-context.md): its folder's name and its
// repository, recorded from the session (never an address as given), shown to its author, and to
// someone else who sees the plan only when one of their own GitHub or GitLab connections reaches that
// repository; filled for older plans only where their author's later resolutions name one repository.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const { connect, hold, one, person, q, team } = await import("./testFixtures");

type Who = Awaited<ReturnType<typeof person>>;
let author: Who, reaching: Who, notReaching: Who;
let planA = "", planB = "";

/** A GitHub connection of the person's that knows this repository (a container synced from it). */
async function reachRepo(userId: number, key: string, base = "https://api.github.com") {
  const { id } = await one<{ id: number }>("INSERT INTO connections (user_id, type, base_url, remote_account_id, options, encrypted_secret, created_at) VALUES (?, 'github', ?, ?, '{}', 'x', 1) RETURNING id", userId, base, `gh-${userId}-${key}`);
  await q("INSERT INTO containers (connection_id, remote_id, key, name, kind, created_at) VALUES (?, ?, ?, ?, 'repository', 1)", id, `c-${key}`, key, key.split("/").pop());
  return id;
}

const folderOf = async (who: Who, id: string) => (await who.c.work.issue({ issueKey: "APP-1" })).items.find((i) => i.id === id)?.folder;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  author = await person("Author");
  reaching = await person("Reaching");
  notReaching = await person("NotReaching");
  await team("Core", author.id, reaching.id, notReaching.id);
  for (const who of [author, reaching, notReaching]) await hold(who.id, await connect(who.id), "APP-1");
  await reachRepo(reaching.id, "Acme/Web");
  await reachRepo(notReaching.id, "acme/other");
});

describe("a plan's folder", () => {
  it("is recorded from the session: the folder's name and the remote as host/path, never a token", async () => {
    const saved = await author.c.work.savePlan({ issueKey: "APP-1", text: "Plan A", sourceId: "src-a", session: { project: "/home/someone/src/web", repo: "https://someone:ghp_secret@github.com/acme/web.git" } });
    planA = saved.item.id;
    expect(saved.item.folder).toEqual({ name: "web", repo: "github.com/acme/web" });
    expect(saved.item.session).toMatchObject({ project: "web", repo: "github.com/acme/web" });
    expect(JSON.stringify(await q("SELECT * FROM issue_work"))).not.toMatch(/ghp_secret|someone/);
  });

it("a remote that doesn't read as one stores no repository", async () => {
    const saved = await author.c.work.savePlan({ issueKey: "APP-1", text: "Plan B", sourceId: "src-b", session: { project: "web", repo: "/srv/git/web" } });
    planB = saved.item.id;
    expect(planB).not.toBe(planA);
    expect(saved.item.folder).toEqual({ name: "web", repo: null });
  });

  it("someone who sees the plan sees its folder only when one of their connections reaches the repository", async () => {
    const a = { id: planA }, b = { id: planB };
    expect(await folderOf(reaching, a.id)).toEqual({ name: "web", repo: "github.com/acme/web" });
    expect(await folderOf(notReaching, a.id)).toBeNull();
    // No repository recorded: nothing says who else may know the folder.
    expect(await folderOf(reaching, b.id)).toBeNull();
    // The session stays the author's.
    expect((await reaching.c.work.issue({ issueKey: "APP-1" })).items.every((i) => i.session === null)).toBe(true);
    // The tree and the cross-issue list decide the same way.
    const tree = await reaching.c.work.tree();
    expect(tree.issues[0].items.find((i) => i.id === a.id)?.folder).toEqual({ name: "web", repo: "github.com/acme/web" });
    expect((await notReaching.c.work.list({})).items.find((i) => i.id === a.id)?.folder).toBeNull();
  });

  it("an archived connection reaches nothing", async () => {
    await q("UPDATE connections SET archived_at = 1 WHERE user_id = ? AND type = 'github'", reaching.id);
    expect(await folderOf(reaching, planA)).toBeNull();
    await q("UPDATE connections SET archived_at = NULL WHERE user_id = ? AND type = 'github'", reaching.id);
  });

  it("the tree carries the issue's page on the tracker, from the caller's own catalogue row", async () => {
    const tree = await reaching.c.work.tree();
    expect(tree.issues[0].url).toBe("u");
  });
});

describe("older plans' folders", () => {
  it("names one repository only when the values name exactly one", async () => {
    const { onlyRepo } = await import("./folderBackfill");
    expect(onlyRepo(["git@github.com:acme/web.git", "https://github.com/acme/web"])).toEqual({ name: "web", repo: "github.com/acme/web" });
    expect(onlyRepo(["web", " web "])).toEqual({ name: "web", repo: null });
    expect(onlyRepo(["web", "api"])).toBeNull();
    expect(onlyRepo([])).toBeNull();
  });

  it("are filled only where the author's resolutions of the plan name one repository, once", async () => {
    const { backfillPlanFolders } = await import("./folderBackfill");
    const { BASE } = await import("./testFixtures");
    const other = await person("Other");
    let n = 0;
    const row = async (kind: "plan" | "resolution", authorId: number, createdAt: number, repos: string[] = []) =>
      (
        await one<{ id: string }>(
          "INSERT INTO issue_work (tracker_type, tracker_base, remote_id, issue_key, kind, number, author_id, status, commits, created_at, updated_at) VALUES ('jira', ?, 'r-OLD-1', 'OLD-1', ?, ?, ?, ?, ?, ?, ?) RETURNING id",
          BASE, kind, ++n, authorId, kind === "plan" ? "approved" : "done", JSON.stringify(repos.map((repo, i) => ({ hash: `abcd${n}${i}`, repo, date: "2026-11-02", subject: "fix" }))), createdAt, createdAt,
        )
      ).id;
    const early = await row("resolution", author.id, 50, ["api"]);
    const certain = await row("plan", author.id, 100);
    await row("resolution", author.id, 200, ["git@github.com:acme/web.git", "https://github.com/acme/web"]);
    const several = await row("plan", author.id, 300);
    await row("resolution", author.id, 400, ["web", "api"]);
    const othersOnly = await row("plan", author.id, 3000);
    await row("resolution", other.id, 3100, ["web"]);
    void early;

    const db = (await import("../queries/connection")).getDb();
    const first = await backfillPlanFolders(db);
    expect(first.filled).toBe(1);
    const folders = async () => new Map((await q<{ id: string; project: string | null; repo: string | null }>("SELECT id, project, repo FROM issue_work WHERE issue_key = 'OLD-1' AND kind = 'plan'")).map((r) => [r.id, [r.project, r.repo]]));
    const after = await folders();
    expect(after.get(certain)).toEqual(["web", "github.com/acme/web"]);
    // Its resolution (after it, before the author's next plan) names web and api: not certain.
    expect(after.get(several)).toEqual([null, null]);
    // Only someone else's resolution after it: not the author's word.
    expect(after.get(othersOnly)).toEqual([null, null]);
    // Run again: nothing more, nothing changed.
    expect((await backfillPlanFolders(db)).filled).toBe(0);
    expect(await folders()).toEqual(after);
  });
});
