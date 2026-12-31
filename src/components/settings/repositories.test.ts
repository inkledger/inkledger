// The repositories of the server as they are drawn (Settings › Repository, Agent access, Cluster): every
// state with its one next step, what is said before a choice is saved, and nothing where there is nothing.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { REPO_STATES, type CodeSources, type CopiesStatus, type RepoReaders, type RepositoryView } from "@contracts/code";
import { t } from "@/i18n";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";
import { COPY, https, NOW, repo } from "@/lib/testing/repoFixture";

const queries: Record<string, FakeQuery> = {};
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
vi.stubGlobal("window", fakeWindow());

const { CopiesNote, RepoRow, PlanningRepositories } = await import("./sections/AiRepos");
const { ReadersChoice } = await import("./sections/RepoReaders");
const { AccessFields, AccessKindField, CaField } = await import("./sections/RepoAccess");
const { AgentCodeGroup } = await import("./AgentCodeGroup");
const { RunnerSection } = await import("@/components/cluster/RunnerSection");
const { emptyAccess } = await import("./repoForm");

const noop = () => {};
/** What is read on the page: the text without its tags. */
const said = (el: ReactElement) =>
  renderToString(createElement(MemoryRouter, null, el))
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "|")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"');
const status = (over: Partial<CopiesStatus> = {}): CopiesStatus => ({ runner: "ok", usedBytes: 2 * 1024 ** 3, maxBytes: 20 * 1024 ** 3, full: false, readings: null, otherHistory: [], ...over });

beforeEach(() => {
  for (const k of Object.keys(queries)) delete queries[k];
});

describe("a repository's row", () => {
  const row = (r: RepositoryView, over: { runner?: CopiesStatus["runner"]; looking?: boolean } = {}) => said(createElement(RepoRow, { repo: r, runner: over.runner ?? "ok", now: NOW, looking: over.looking ?? false, onAction: noop }));

  it.each([
    ["unassigned", {}, "Choose who reads it…"],
    ["confirm", { copy: { ...COPY, error: "otherHistory" as const } }, "Check the history…"],
    ["waitingRunner", {}, null],
    ["preparing", {}, null],
    ["behind", { copy: { ...COPY, error: "repoUnreachable" as const } }, "Update now"],
    ["failed", { copy: { ...COPY, commit: null, error: "failed" as const } }, "Update now"],
    ["ready", { copy: COPY }, null],
  ] as const)("%s: its name, its state and its one next step", (state, over, step) => {
    const text = row(repo({ state, ...over }));
    expect(text).toContain("Shop");
    const buttons = text.match(/\|(Confirm the host key…|Choose who reads it…|Check the history…|Show the public key…|Enter the access again…|Correct it…|Update now)\|/g) ?? [];
    expect(buttons.map(b => b.replaceAll("|", ""))).toEqual(step === null ? [] : [step]);
  });

  it("covers every state there is", () => {
    for (const state of REPO_STATES) expect(row(repo({ state }))).toContain("Manage");
  });

  it("while its branch is looked at: that, and nothing to press but the menu", () => {
    const text = row(repo({ state: "behind", copy: { ...COPY, error: "repoUnreachable" } }), { looking: true });
    expect(text).toContain("The branch is being looked at now");
    expect(text).not.toContain("Update now");
  });

  it("over https no host's key is ever asked", () => {
    expect(row(repo({ ...https, state: "unassigned" }))).not.toContain("host key");
  });
});

describe("the copies as a whole", () => {
  it("the room they take, and when there is no more", () => {
    expect(said(createElement(CopiesNote, { status: status() }))).toContain("2.0 GB of 20.0 GB");
    expect(said(createElement(CopiesNote, { status: status({ full: true }) }))).toContain("no room for another repository");
  });
  it.each([
    ["off", "No runner is set up"],
    ["down", "doesn't answer"],
    ["outdated", "older than this server"],
  ] as const)("runner %s: what it means", (runner, words) => {
    expect(said(createElement(CopiesNote, { status: status({ runner, usedBytes: null, maxBytes: null }) }))).toContain(words);
  });
});

describe("the list", () => {
  it("none yet: how to start, and no projects to link", () => {
    queries["ai.repos.list"] = { data: [] };
    const text = said(createElement(PlanningRepositories));
    expect(text).toContain("No repository yet");
    expect(text).not.toContain("DEMO");
  });
  it("a project linked says its repositories by name", () => {
    queries["ai.repos.list"] = { data: [repo()] };
    queries["ai.scopes.list"] = { data: [{ id: 1, trackerType: "jira", trackerBase: "https://jira.example.test", projectKey: "DEMO", denyGlobs: [], addendum: "", linkedProjects: [], repositoryIds: [1], updatedAt: NOW }] };
    queries["ai.scopes.candidates"] = { data: [{ trackerType: "jira", trackerBase: "https://jira.example.test", projectKey: "DEMO", projectName: "Demo" }] };
    expect(said(createElement(PlanningRepositories))).toContain("jira.example.test · Shop");
  });
});

describe("choosing who reads", () => {
  // 14 can sign in: 2 with the first role (one of them in Core too), 9 members, 1 in Core alone, 2 with nothing.
  const choices: RepoReaders = {
    roles: [{ id: 1, name: "Admin", system: "it-admin", newAccounts: false }, { id: 2, name: "Member", system: "member", newAccounts: false }],
    teams: [{ id: 7, name: "Core", newAccounts: false }],
    people: [{ roleIds: [1], teamIds: [], count: 1 }, { roleIds: [1], teamIds: [7], count: 1 }, { roleIds: [2], teamIds: [], count: 9 }, { roleIds: [], teamIds: [7], count: 1 }, { roleIds: [], teamIds: [], count: 2 }],
  };
  const choice = (roleIds: number[], teamIds: number[] = [], from: RepoReaders = choices) => said(createElement(ReadersChoice, { choices: from, picked: { roleIds, teamIds }, onPicked: noop }));

  it("nobody chosen: no warning, and how many people each role and team stands for", () => {
    const text = choice([]);
    expect(text).not.toContain("Before you save");
    for (const words of [/IT admin\|* · 2 people/, /Member\|* · 9 people/, /Core\|* · 2 people/]) expect(text).toMatch(words);
  });
  it("a team: files are left out by name, and whoever writes there reaches the readers' agent", () => {
    const text = choice([], [7]);
    expect(text).toMatch(/left out by their name/);
    expect(text).toMatch(/Whoever can write in this repository/);
    expect(text).not.toMatch(/Every role|everyone who can sign in/);
  });
  it("how many in all, with whoever is in two of them once", () => {
    expect(choice([2])).toContain("Readers with this choice: 9 of the 14 who can sign in.");
    expect(choice([2])).not.toContain("counts once");
    expect(choice([1], [7])).toMatch(/Readers with this choice: 3 of the 14 who can sign in\..*Whoever is in more than one counts once\./);
  });
  it("every role: said, whoever gets one later too", () => {
    expect(choice([1, 2])).toMatch(/Every role/);
  });
  it("everyone who can sign in, without every role: said too", () => {
    const small = { ...choices, people: [{ roleIds: [2], teamIds: [], count: 3 }] };
    expect(choice([2], [], small)).toContain("That is everyone who can sign in today.");
  });
  it("what new single sign-on accounts get by themselves: named", () => {
    const sso = { ...choices, roles: choices.roles.map(r => ({ ...r, newAccounts: r.id === 2 })) };
    expect(choice([1, 2], [], sso)).toMatch(/New single sign-on accounts get Member by themselves/);
    expect(choice([1], [], sso)).not.toMatch(/New single sign-on accounts/);
  });
});

describe("the access", () => {
  it("a user and password is advised against, a deploy key is the one recommended", () => {
    expect(said(createElement(AccessKindField, { kind: "ssh", onKind: noop }))).toMatch(/[Rr]ecommended/);
    expect(said(createElement(AccessKindField, { kind: "password", onKind: noop }))).toMatch(/Not advised: it opens everything the account opens/);
  });
  it("another repository's key only where there is one", () => {
    const fields = (shareable: RepositoryView[]) => said(createElement(AccessFields, { draft: emptyAccess("ssh"), onDraft: noop, shareable, refused: null }));
    expect(fields([])).not.toContain("Same as another");
    expect(fields([repo()])).toContain("Same as another");
  });
  it("a refusal stands beside its field, read with it", () => {
    const html = renderToString(createElement(AccessFields, { draft: emptyAccess("token"), onDraft: noop, shareable: [], refused: { field: "secret", text: "Not that one" } }));
    expect(html).toMatch(/id="repo-secret"[^>]*aria-describedby="repo-secret-said"/);
    expect(html).toMatch(/id="repo-secret-said" role="alert"[^>]*>Not that one/);
  });
  it("the internal authority says whose it is and until when, or that it ended", () => {
    const ca = (expiresAt: number) => said(createElement(CaField, { draft: { mode: "keep" }, onDraft: noop, kept: [{ subject: "CN=Example internal CA", expiresAt }], now: NOW, refused: null }));
    expect(ca(NOW + 86_400_000)).toMatch(/CN=Example internal CA.*valid until/);
    expect(ca(NOW - 86_400_000)).toMatch(/CN=Example internal CA.*ended on/);
  });
});

describe("what one's own agents read", () => {
  const source = { id: 1, key: "k", name: "Shop", folder: "shop", branch: "main", commit: COPY.commit, committedAt: "2026-12-30T09:00:00Z", checkedAt: null, behind: false, failed: false, projects: ["DEMO"], remotes: [], excludes: [] };
  const mine = (over: Partial<CodeSources> = {}) => {
    queries["code.mine"] = { data: { on: true, runner: "ok", reason: null, message: null, signIn: null, repositories: [source], ...over } satisfies CodeSources };
    queries["sso.loginOptions"] = { data: { providers: [{ id: 3, name: "Example ID" }], enforced: false } };
    return said(createElement(AgentCodeGroup));
  };

  it("the repositories at their commit, with the switch", () => {
    const text = mine();
    expect(text).toContain("Use inkledger's repositories");
    expect(text).toMatch(/main at 9f2c4e1b7a, .*DEMO/);
  });
  it("no copy yet: on its way, or not possible for now", () => {
    const none = { ...source, commit: null, committedAt: null };
    expect(mine({ repositories: [none] })).toContain(t("settings.agents.code.preparing"));
    const text = mine({ repositories: [{ ...none, failed: true }] });
    expect(text).toContain(t("settings.agents.code.failed"));
    expect(text).not.toContain(t("settings.agents.code.preparing"));
  });
  it("a server that keeps none: nothing at all, with repositories open to them too", () => {
    expect(mine({ runner: "off", reason: "none", repositories: [] })).toBe("");
    expect(mine({ runner: "off", reason: "runnerOff", message: "This server keeps no copies of the repositories." })).toBe("");
    expect(mine({ runner: "off", reason: "off", on: false })).toBe("");
    expect(mine({ runner: "off", reason: "signInAgain", repositories: [] })).toBe("");
  });
  it("none open to them: said, with no switch for nothing", () => {
    const text = mine({ reason: "none", repositories: [] });
    expect(text).toContain("None is open to you yet");
    expect(text).not.toContain("Use inkledger's repositories");
  });
  it("turned off: the switch stays, to turn it on again", () => {
    expect(mine({ on: false, reason: "off" })).toContain("Use inkledger's repositories");
  });
  it("the company sign-in is over, or nearly: said, with the way to sign in again", () => {
    expect(mine({ reason: "signInAgain", repositories: [] })).toMatch(/too old.*Sign in again with Example ID/);
    expect(mine({ signIn: { until: "2026-12-31T09:00:00Z", soon: true } })).toMatch(/until .*2026.*Sign in again with Example ID/);
    expect(mine({ signIn: { until: "2027-01-31T09:00:00Z", soon: false } })).not.toContain("Sign in again");
  });
  it("a reason signing in again can't settle, or one this page doesn't know: as the server says it, with no way to sign in", () => {
    const text = mine({ reason: "provisioningOff", message: "Ask an administrator.", repositories: [] });
    expect(text).toContain("Ask an administrator.");
    expect(text).not.toContain("Sign in again");
  });
  it("the runner doesn't answer: why, as the server says it", () => {
    expect(mine({ runner: "down", reason: "runnerDown", message: "The runner doesn't answer." })).toContain("The runner doesn't answer.");
    expect(mine({ runner: "outdated", reason: "runnerOutdated", message: "The runner is older." })).toContain("The runner is older.");
  });
});

describe("the runner on the Cluster page", () => {
  const runner = () => said(createElement(RunnerSection));
  it("none set up, or not known yet: nothing at all", () => {
    expect(runner()).toBe("");
    queries["ai.repos.copies"] = { data: status({ runner: "off", usedBytes: null, maxBytes: null }) };
    expect(runner()).toBe("");
  });
  it("its room and the commit each copy is at", () => {
    queries["ai.repos.copies"] = { data: status({ readings: { running: 2, waiting: 5 } }) };
    queries["ai.repos.list"] = { data: [repo({ state: "ready", copy: COPY }), repo({ id: 2, name: "App", state: "preparing" }), repo({ id: 3, name: "Unread" })] };
    const text = runner();
    expect(runner()).toContain("2 under way, 5 in line");
    expect(text).toContain("2.0 GB of 20.0 GB");
    expect(text).toContain("1 of 2");
    expect(text).toContain("main at 9f2c4e1b7a");
    expect(text).not.toContain("Unread");
  });
  it("not answering: what it means, without failing the page", () => {
    queries["ai.repos.copies"] = { data: status({ runner: "down", usedBytes: null, maxBytes: null }) };
    expect(runner()).toContain("the copies can't be read or brought up to date now");
  });
});
