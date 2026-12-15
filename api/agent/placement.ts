// Where a new issue should go, and how to classify it (suggest_issue_placement): ranked from what
// inkledger already knows of the user's work, never by a model. Signals, each said in the "why":
// - a hint the agent passes (a project key or name the user said);
// - the repository the agent works in: the projects of issues whose plans and resolutions the user
//   wrote from sessions in it (issue_work's session project, its commits' repositories; the
//   user's own rows only: session fields are the author's);
// - the projects the user logged time on, ran timers on, or wrote plans for lately;
// - issues like it by their words, and how those are classified (type, labels, components, priority).
// The ranking (rankPlacements) is pure and tested alone; placementFor gathers the signals and checks
// the top candidates against the tracker's create screen (types, labels, components, priority).
import { and, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import { connections, issueWork, issues, timers, worklogs, type User } from "@db/schema";
import { getDb } from "../queries/connection";
import { parseStringList } from "../lib/json";
import type { appRouter } from "../router";
import { typeOf } from "./createCheck";

const DAY = 86_400_000;
/** How far back the user's own activity counts. */
const RECENT_DAYS = 60;
/** How many of the user's issues are compared by their words (the most recently changed). */
const COMPARED = 3_000;
/** How many candidates are checked against their tracker's create screen (a live call each). */
const CHECKED = 3;

export type PlacementTarget = { connectionId: number; tracker: string; label: string; asksType: boolean; projects: { key: string; name: string; mine: boolean }[] };
export type ProjectActivity = { connectionId: number; project: string; seconds: number; timers: number; work: number; repoWork: number };
export type CatalogueIssue = { connectionId: number; project: string; key: string; summary: string; issueType: string; labels: string[]; components: string[]; priority: string };
export type PlacementInput = { summary: string; description?: string; hint?: string; repo?: string };
export type Suggested = {
  connectionId: number;
  tracker: string;
  trackerLabel: string;
  project: string;
  projectName: string;
  score: number;
  why: string[];
  /** The classification its like issues have there (names, as the catalogue keeps them) */
  type: string | null;
  labels: string[];
  components: string[];
  priority: string | null;
  /** Like issues found there, best first */
  similar: { key: string; summary: string }[];
};

const STOP = new Set(
  "the and for with from that this into when then than not are was were has have had but can will should would could its our your their per via una uno gli lo la le il di da in con su per tra fra che non del della dei delle dal dalla nel nella sul sulla alla allo agli alle come anche sono essere fare deve dove quando".split(" "),
);

/** A text's words, as compared: lower case, accents off, 3 letters or more, no common words. */
export function wordsOf(text: string): Set<string> {
  const plain = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  return new Set((plain.match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w)));
}

/** How alike two word sets are: the shared words over the smaller set's size (0 to 1). */
function alike(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let common = 0;
  for (const w of a) if (b.has(w)) common++;
  return common / Math.min(a.size, b.size);
}

/** The most common value, when it is most of them (more than half), else null. */
function mostly(values: string[]): string | null {
  const counts = new Map<string, number>();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  const [top] = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return top && top[1] * 2 > values.length ? top[0] : null;
}

/** The values at least two of them have, and at least 40% of them. */
function shared(lists: string[][]): string[] {
  const counts = new Map<string, number>();
  for (const l of lists) for (const v of new Set(l)) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts]
    .filter(([, n]) => n >= 2 && n >= lists.length * 0.4)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([v]) => v);
}

const hours = (s: number) => Math.round(s / 360) / 10;

/**
 * The projects a new issue may go to, best first (score, then connection and project, so equal
 * ones keep one order), each with why and the classification its like issues there have.
 */
export function rankPlacements(input: PlacementInput, targets: PlacementTarget[], activity: ProjectActivity[], catalogue: CatalogueIssue[], limit = 5): Suggested[] {
  const words = wordsOf(`${input.summary} ${input.description ?? ""}`);
  const hint = input.hint?.trim().toLowerCase() ?? "";
  const scored = catalogue.map((i) => ({ i, s: alike(words, wordsOf(i.summary)) })).filter((x) => x.s >= 0.34);
  const out: Suggested[] = [];
  for (const t of targets) {
    for (const p of t.projects) {
      const why: string[] = [];
      let score = 0;
      const key = p.key.toLowerCase();
      const name = p.name.toLowerCase();
      if (hint) {
        if (hint === key || hint === name) {
          score += 20;
          why.push(`named in the hint ("${input.hint}")`);
        } else if (hint.length >= 3 && (key.includes(hint) || name.includes(hint) || t.label.toLowerCase().includes(hint))) {
          score += 4;
          why.push(`matches the hint ("${input.hint}")`);
        }
      }
      const a = activity.find((x) => x.connectionId === t.connectionId && x.project === p.key);
      if (a?.repoWork) {
        score += 6 * Math.min(1, a.repoWork / 3);
        why.push(`${a.repoWork} of your plans or resolutions there come from sessions in ${input.repo ?? "this repository"}`);
      }
      if (a && a.seconds > 0) {
        score += 3 * Math.min(1, a.seconds / (20 * 3600));
        why.push(`you logged ${hours(a.seconds)} h there in the last ${RECENT_DAYS} days`);
      }
      if (a?.timers) {
        score += Math.min(1, a.timers / 2);
        why.push(`${a.timers} of your timers are on its issues`);
      }
      if (a?.work) {
        score += 2 * Math.min(1, a.work / 5);
        why.push(`you wrote ${a.work} plans or resolutions there lately`);
      }
      const like = scored.filter((x) => x.i.connectionId === t.connectionId && x.i.project === p.key).sort((x, y) => y.s - x.s || x.i.key.localeCompare(y.i.key));
      if (like.length > 0) {
        score += 4 * Math.min(1, like.slice(0, 5).reduce((n, x) => n + x.s, 0) / 2);
        why.push(`${like.length} like issue(s) there, e.g. ${like.slice(0, 3).map((x) => x.i.key).join(", ")}`);
      }
      if (score <= 0) continue;
      if (p.mine) score += 0.5;
      // Classified as its like issues are, else as the project's issues the user has.
      const basis = like.length > 0 ? like.slice(0, 10).map((x) => x.i) : catalogue.filter((i) => i.connectionId === t.connectionId && i.project === p.key);
      out.push({
        connectionId: t.connectionId,
        tracker: t.tracker,
        trackerLabel: t.label,
        project: p.key,
        projectName: p.name,
        score: Math.round(score * 100) / 100,
        why,
        type: mostly(basis.map((i) => i.issueType)),
        labels: shared(basis.map((i) => i.labels)),
        components: shared(basis.map((i) => i.components)),
        priority: mostly(basis.map((i) => i.priority)),
        similar: like.slice(0, 5).map((x) => ({ key: x.i.key, summary: x.i.summary })),
      });
    }
  }
  return out.sort((a, b) => b.score - a.score || a.connectionId - b.connectionId || a.project.localeCompare(b.project)).slice(0, limit);
}

/** A repository's last name ("~/src/web-shop" and "acme/web-shop" are both "web-shop"). */
export function repoName(s: string): string {
  const last = s.trim().replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  return last.replace(/\.git$/i, "").toLowerCase();
}

type Caller = ReturnType<typeof appRouter.createCaller>;

/** The repositories a row's commits name. */
function commitRepos(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.flatMap((c: unknown) => (c && typeof c === "object" && "repo" in c && typeof c.repo === "string" ? [c.repo] : [])) : [];
  } catch {
    return [];
  }
}

/** The user's activity per (connection, project): time logged and timers lately, plans and resolutions, those from sessions in the repository. */
async function activityOf(user: User, repo: string | undefined, now: number): Promise<ProjectActivity[]> {
  const db = getDb();
  const since = new Date(now - RECENT_DAYS * DAY);
  const out = new Map<string, ProjectActivity>();
  const at = (connectionId: number, project: string) => {
    const k = `${connectionId}|${project}`;
    let a = out.get(k);
    if (!a) out.set(k, (a = { connectionId, project, seconds: 0, timers: 0, work: 0, repoWork: 0 }));
    return a;
  };
  const logged = await db
    .select({ connectionId: issues.connectionId, project: issues.projectKey, seconds: worklogs.timeSpentSeconds })
    .from(worklogs)
    .innerJoin(issues, and(eq(issues.userId, worklogs.userId), eq(issues.connectionId, worklogs.connectionId), eq(issues.key, worklogs.issueKey)))
    .where(and(eq(worklogs.userId, user.id), gte(worklogs.started, since)));
  for (const r of logged) at(r.connectionId, r.project).seconds += r.seconds;
  const timed = await db
    .select({ connectionId: issues.connectionId, project: issues.projectKey })
    .from(timers)
    .innerJoin(issues, and(eq(issues.userId, timers.userId), eq(issues.connectionId, timers.connectionId), eq(issues.key, timers.issueKey)))
    .where(eq(timers.userId, user.id));
  for (const r of timed) at(r.connectionId, r.project).timers++;
  // Plans and resolutions the user wrote (their own rows: session fields are only the author's).
  const work = await db
    .select({ issueKey: issueWork.issueKey, type: issueWork.trackerType, base: issueWork.trackerBase, project: issueWork.project, commits: issueWork.commits, updatedAt: issueWork.updatedAt })
    .from(issueWork)
    .where(eq(issueWork.authorId, user.id))
    .orderBy(desc(issueWork.updatedAt))
    .limit(2_000);
  if (work.length === 0) return [...out.values()];
  const conns = await db
    .select({ id: connections.id, type: connections.type, base: connections.baseUrl })
    .from(connections)
    .where(and(eq(connections.userId, user.id), isNull(connections.archivedAt)));
  const keys = [...new Set(work.map((w) => w.issueKey))].slice(0, 1_000);
  const known = await db
    .select({ connectionId: issues.connectionId, key: issues.key, project: issues.projectKey })
    .from(issues)
    .where(and(eq(issues.userId, user.id), inArray(issues.key, keys)));
  const wanted = repo ? repoName(repo) : "";
  const trim = (u: string) => u.replace(/\/+$/, "");
  for (const w of work) {
    const conn = conns.find((c) => c.type === w.type && trim(c.base) === trim(w.base));
    const hit = conn ? known.find((k) => k.connectionId === conn.id && k.key === w.issueKey) : undefined;
    if (!hit) continue;
    const a = at(hit.connectionId, hit.project);
    if (w.updatedAt.getTime() >= since.getTime()) a.work++;
    if (wanted && [w.project ?? "", ...commitRepos(w.commits)].map(repoName).includes(wanted)) a.repoWork++;
  }
  return [...out.values()];
}

/** The user's issues as compared: the most recently changed, with how each is classified. */
async function catalogueOf(user: User): Promise<CatalogueIssue[]> {
  const rows = await getDb()
    .select({ connectionId: issues.connectionId, project: issues.projectKey, key: issues.key, summary: issues.summary, issueType: issues.issueType, labels: issues.labels, components: issues.components, priority: issues.priority })
    .from(issues)
    .where(and(eq(issues.userId, user.id), isNull(issues.goneAt)))
    .orderBy(desc(issues.remoteUpdatedAt))
    .limit(COMPARED);
  return rows.map((r) => ({ ...r, labels: parseStringList(r.labels), components: parseStringList(r.components) }));
}

export type Placement = Suggested & {
  /** As create_issue takes it: the type's id, the classification the create screen offers (names) */
  create: { connectionId: number; project: string; type?: string; labels?: string[]; components?: string[]; priority?: string };
  /** What couldn't be suggested or checked, said plainly */
  missing: string[];
};

/** One candidate checked against its tracker's create screen: the type it offers, the labels, components and priority it has. */
async function checked(caller: Caller, s: Suggested, asksType: boolean): Promise<Placement> {
  const missing: string[] = [];
  const create: Placement["create"] = { connectionId: s.connectionId, project: s.project };
  const out = { ...s };
  try {
    let typeId: string | undefined;
    if (asksType) {
      const types = await caller.issues.createTypes({ connectionId: s.connectionId, container: s.project });
      const t = (s.type ? typeOf(types, s.type) : null) ?? typeOf(types, undefined);
      if (s.type && t?.name !== s.type) missing.push(`type "${s.type}" (as its like issues) isn't offered here: ${t?.name ?? "none"} instead`);
      if (t) {
        typeId = t.id;
        create.type = t.id;
        out.type = t.name;
      }
    }
    const extras = await caller.issues.createExtras({ connectionId: s.connectionId, container: s.project, ...(typeId ? { type: typeId } : {}) });
    const role = (r: string) => extras.find((e) => e.role === r);
    const options = (r: string) => {
      const e = role(r);
      return e && (e.type === "choice" || e.type === "multiChoice") ? e.options : [];
    };
    if (out.labels.length > 0 && !role("labels")) {
      missing.push("labels: this create screen has none");
      out.labels = [];
    }
    if (out.components.length > 0) {
      const ok = role("components") ? out.components.filter((v) => options("components").some((o) => o.name.toLowerCase() === v.toLowerCase())) : [];
      if (ok.length < out.components.length) missing.push(`components ${out.components.filter((v) => !ok.includes(v)).join(", ")}: not offered here`);
      out.components = ok;
    }
    if (out.priority) {
      const wanted = out.priority.toLowerCase();
      if (!options("priority").some((o) => o.name.toLowerCase() === wanted)) {
        missing.push(role("priority") ? `priority "${out.priority}" isn't offered here` : "priority: this create screen has none");
        out.priority = null;
      }
    }
    if (out.labels.length) create.labels = out.labels;
    if (out.components.length) create.components = out.components;
    if (out.priority) create.priority = out.priority;
    if (role("parent")) missing.push("parent (epic): inkledger doesn't keep which epic issues are under; ask the user, or leave it out");
  } catch (e) {
    missing.push(`the tracker's create screen couldn't be read (${e instanceof Error ? e.message : String(e)}): check it with list_create_targets`);
  }
  return { ...out, create, missing };
}

/** The candidates, best first, the top ones checked against their create screen. */
export async function placementFor(caller: Caller, user: User, input: PlacementInput & { connectionId?: number }, now = Date.now()): Promise<{ candidates: Placement[]; note: string }> {
  const targets: PlacementTarget[] = (await caller.issues.createTargets())
    .filter((x) => !input.connectionId || x.connectionId === input.connectionId)
    .map((x) => ({ connectionId: x.connectionId, tracker: x.name, label: x.label, asksType: x.types, projects: x.containers }));
  const ranked = rankPlacements(input, targets, await activityOf(user, input.repo, now), await catalogueOf(user));
  const candidates = await Promise.all(
    ranked.map((s, n) =>
      n < CHECKED
        ? checked(caller, s, targets.find((x) => x.connectionId === s.connectionId)?.asksType ?? false)
        : Promise.resolve({ ...s, create: { connectionId: s.connectionId, project: s.project }, missing: ["not checked against the tracker's create screen (only the top ones are): list_create_targets says what it takes"] }),
    ),
  );
  const note =
    candidates.length === 0
      ? "Nothing points to a project: no hint, no work from this repository, no time or plans lately, no like issues. Ask the user where it goes (list_create_targets lists the projects)."
      : "Ranked from the user's own data, not certain: propose the first with its why and let the user choose before create_issue.";
  return { candidates, note };
}
