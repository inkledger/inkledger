// A repository's state in words and its one next step, for every state and every reason a copy isn't there.
import { describe, expect, it } from "vitest";
import { COPY_ERRORS, REPO_STATES, type RepositoryView } from "@contracts/code";
import { COPY, https, NOW, repo } from "@/lib/testing/repoFixture";
import { accessSeenOf, faultOf, isConflict, mergedDeny, nextStep, readyAt, refreshEvery, repoChanges, repoFacts, stateSays } from "./repoCopy";

const DAY = 86_400_000;

describe("the next step", () => {
  it("a new repository: its host's key, then who reads it; over https no host key", () => {
    expect(nextStep(repo({ hostKeyFingerprint: null }), "ok")).toBe("hostKey");
    expect(nextStep(repo(), "ok")).toBe("readers");
    expect(nextStep(repo(https), "ok")).toBe("readers");
  });

  it("without a runner the host can't be asked for its key: who reads it can still be chosen", () => {
    expect(nextStep(repo({ hostKeyFingerprint: null }), "off")).toBe("readers");
    expect(stateSays(repo({ hostKeyFingerprint: null }), "off")).toContain("Nobody reads it");
  });

  it("nothing to do while it goes on by itself", () => {
    for (const state of ["waitingRunner", "preparing", "ready"] as const) expect(nextStep(repo({ state }), "ok")).toBeNull();
  });

  it("another history is asked about; anything else to confirm is who reads it", () => {
    expect(nextStep(repo({ state: "confirm", copy: { ...COPY, error: "otherHistory" } }), "ok")).toBe("history");
    expect(nextStep(repo({ state: "confirm" }), "ok")).toBe("readers");
  });

  it("each fault leads to what mends it", () => {
    const step = (error: (typeof COPY_ERRORS)[number], over: Partial<RepositoryView> = {}) => nextStep(repo({ state: "failed", copy: { ...COPY, commit: null, error }, ...over }), "ok");
    expect(step("hostKey")).toBe("hostKey");
    expect(step("hostKeyMissing")).toBe("hostKey");
    expect(step("repoAuth")).toBe("publicKey");
    expect(step("repoAuth", https)).toBe("access");
    expect(step("secretMoved", https)).toBe("access");
    expect(step("keyUnreadable")).toBe("access");
    for (const e of ["certificate", "redirect", "repoRef", "host"] as const) expect(step(e), e).toBe("edit");
    for (const e of ["repoUnreachable", "unresolved", "full", "lowDisk", "tooBig", "failed"] as const) expect(step(e), e).toBe("update");
  });

  it("an access tried by hand before anyone reads it: its fault, and what mends it", () => {
    const tried = repo({ ...https, status: "failed", errorCode: "certificate" });
    expect(faultOf(tried)).toBe("certificate");
    expect(nextStep(tried, "ok")).toBe("edit");
    expect(stateSays(tried, "ok")).toContain("certificate isn't valid");
  });
});

describe("the state in words", () => {
  it("every state and every fault has a sentence, never a key or an empty one", () => {
    for (const state of REPO_STATES)
      for (const error of [null, ...COPY_ERRORS]) {
        const said = stateSays(repo({ state, copy: { ...COPY, error } }), "ok");
        expect(said.length, `${state} ${error}`).toBeGreaterThan(10);
        expect(said, `${state} ${error}`).not.toMatch(/settings\.|\{|undefined|null/);
      }
  });

  it("the commit people read: the same words whether its date comes in ms or in ISO", () => {
    const said = readyAt(COPY);
    expect(said).toMatch(/^main at 9f2c4e1b7a, .*\d/);
    expect(readyAt({ ...COPY, committedAt: new Date(COPY.committedAt).toISOString() })).toBe(said);
    expect(stateSays(repo({ state: "ready", copy: COPY }), "ok").startsWith(said)).toBe(true);
  });

  it("behind: what is wrong, then what people read meanwhile", () => {
    const said = stateSays(repo({ state: "behind", copy: { ...COPY, error: "repoUnreachable" } }), "ok");
    expect(said).toMatch(/^The git host can't be reached\. People read main at 9f2c4e1b7a, /);
  });

  it("the quiet line: a certificate only when it is about to end or has", () => {
    const facts = (expiresAt: number) => repoFacts(repo({ ...https, url: "https://git.example.test/team/shop.git", readers: { roleIds: [1], teamIds: [2] }, scopeIds: [3], certificates: [{ subject: "CN=Example", expiresAt }] }), NOW);
    expect(facts(NOW + 90 * DAY)).toBe("https://git.example.test/team/shop.git · token · open to 2 roles and teams · 1 project");
    expect(facts(NOW + 5 * DAY)).toContain("certificate until");
    expect(facts(NOW - DAY)).toContain("certificate ended on");
  });
});

describe("the page and what it was opened on", () => {
  it("asks again soon only while something is on its way", () => {
    expect(refreshEvery([repo({ state: "ready" })], false)).toBe(30_000);
    expect(refreshEvery([repo({ state: "ready" })], true)).toBe(5_000);
    expect(refreshEvery([repo({ state: "ready" }), repo({ state: "preparing" })], false)).toBe(5_000);
  });

  it("says back the address, its version, its branch and the readers it showed", () => {
    expect(accessSeenOf(repo({ sourceVersion: 4, readers: { roleIds: [1, 2], teamIds: [7] } }))).toEqual({ url: "ssh://git@git.example.test:22/team/shop.git", sourceVersion: 4, branch: null, roleIds: [1, 2], teamIds: [7] });
  });

  it("says what someone changed under it, each with what there is now, and nothing of how the copy stands", () => {
    const was = repo({ readers: { roleIds: [2, 1], teamIds: [] } });
    const said = (over: Parameters<typeof repo>[0]) => repoChanges(was, repo({ readers: { roleIds: [1, 2], teamIds: [] }, mark: "m2", ...over })).map(c => `${c.label}: ${c.value}`);
    expect(said({ copy: COPY, status: "failed", updatedAt: NOW + 1 })).toEqual([]);
    expect(said({ name: "Shop web", branch: "main" })).toEqual(["Name: Shop web", "Branch: main"]);
    expect(said({ ...https, url: "https://git.example.test/team/shop.git", accessUser: "bot", readers: { roleIds: [], teamIds: [] }, scopeIds: [3] })).toEqual(["Address: https://git.example.test/team/shop.git", "How inkledger reaches it: HTTPS token · bot", "Who reads it: nobody", "Projects: 1 project"]);
    expect(said({ keyFingerprint: "SHA256:b", hostKeyFingerprint: null, hostKeyConfirmedAt: null })).toEqual(["Deploy key: SHA256:b", "Host key: to be confirmed"]);
  });

  it("a token replaced is never shown, so it is said", () => {
    const was = repo({ ...https });
    expect(repoChanges(was, repo({ ...https, mark: "m2" }))).toEqual([{ what: "access", label: "How inkledger reaches it", value: "its token or password was replaced" }]);
    expect(repoChanges(was, repo({ ...https }))).toEqual([]);
  });

  it("tells a conflict from any other refusal", () => {
    expect(isConflict({ data: { code: "CONFLICT" } })).toBe(true);
    expect(isConflict({ data: { code: "FORBIDDEN" } })).toBe(false);
    expect(isConflict(new Error("CONFLICT"))).toBe(false);
  });

  it("a conflict on the paths keeps the new ones typed here, and none that someone else took away", () => {
    expect(mergedDeny(["a", "c"], ["a", "b"], ["a", "b", "mine"])).toEqual(["a", "c", "mine"]);
  });
});
