// What a choice of readers opens (repoReaders.ts): how many people, each once, and when it is asked about
// before it is saved: when it opens to everyone or to new company accounts, never when it only narrows.
import { describe, expect, it } from "vitest";
import type { RepoReaders } from "@contracts/code";
import { COPY, repo } from "@/lib/testing/repoFixture";
import { newlyOpen, peopleIn, readersNow, whoReads, type Picked } from "./repoReaders";

// Owner 1, Member 2 (new company accounts get it), Auditor 3; Core 7, Support 8.
const choices: RepoReaders = {
  roles: [{ id: 1, name: "Owner", system: "owner", newAccounts: false }, { id: 2, name: "Member", system: "member", newAccounts: true }, { id: 3, name: "Auditor", system: "auditor", newAccounts: false }],
  teams: [{ id: 7, name: "Core", newAccounts: false }, { id: 8, name: "Support", newAccounts: false }],
  people: [
    { roleIds: [1], teamIds: [7], count: 1 },
    { roleIds: [2], teamIds: [7, 8], count: 2 },
    { roleIds: [2], teamIds: [], count: 4 },
    { roleIds: [], teamIds: [8], count: 1 },
  ],
};
const picked = (roleIds: number[], teamIds: number[] = []): Picked => ({ roleIds, teamIds });
const reads = (p: Picked) => whoReads(choices, p);

describe("how many people", () => {
  it("each role and team, and all of a choice with whoever is in two counted once", () => {
    expect(peopleIn(choices, picked([2]))).toBe(6);
    expect(peopleIn(choices, picked([3]))).toBe(0);
    expect(peopleIn(choices, picked([], [7]))).toBe(3);
    expect(reads(picked([2], [7]))).toMatchObject({ people: 7, all: 8, twice: true, everyone: false });
    expect(reads(picked([1], [8]))).toMatchObject({ people: 4, twice: false });
    expect(reads(picked([]))).toEqual({ people: 0, all: 8, twice: false, everyone: false, everyRole: false, newAccounts: [] });
  });
  it("everyone: by role and team together, which is not every role while someone has none", () => {
    expect(reads(picked([1, 2], [8]))).toMatchObject({ people: 8, everyone: true, everyRole: false });
    expect(reads(picked([1, 2, 3]))).toMatchObject({ people: 7, everyone: false, everyRole: true });
  });
  it("names the roles and teams new company accounts get", () => {
    expect(reads(picked([1, 2])).newAccounts).toEqual([{ kind: "role", id: 2 }]);
    expect(whoReads({ ...choices, teams: [{ id: 7, name: "Core", newAccounts: true }] }, picked([1], [7])).newAccounts).toEqual([{ kind: "team", id: 7 }]);
  });
});

describe("asked before it is saved", () => {
  const asks = (from: Picked, to: Picked) => newlyOpen(choices, from, to);
  it("to everyone, to every role, or to what new accounts get", () => {
    expect(asks(picked([1]), picked([1, 3], [7]))).toBeNull();
    expect(asks(picked([1]), picked([1, 2]))).toBe("newAccounts");
    expect(asks(picked([2]), picked([1, 2], [8]))).toBe("everyone");
    expect(asks(picked([1, 2]), picked([1, 2, 3]))).toBe("everyone");
    expect(asks(picked([]), picked([2]))).toBe("newAccounts");
  });
  it("never for a save that only narrows, nor for one that opens nothing new", () => {
    const [roles, teams] = [[1, 2, 3], [7, 8]];
    const subsets = (ids: number[]) => ids.reduce<number[][]>((all, id) => [...all, ...all.map((s) => [...s, id])], [[]]);
    for (const r of subsets(roles)) for (const x of subsets(teams)) for (const r2 of subsets(r)) for (const x2 of subsets(x)) expect(asks(picked(r, x), picked(r2, x2))).toBeNull();
    expect(asks(picked([1, 2], [8]), picked([1, 2], [7, 8]))).toBeNull();
  });
  it("from who reads it now: nobody, while it waits to be confirmed at a new address", () => {
    const readers = { roleIds: [2], teamIds: [] };
    expect(readersNow(repo({ state: "ready", readers, copy: COPY }))).toEqual(readers);
    expect(readersNow(repo({ state: "confirm", readers }))).toEqual({ roleIds: [], teamIds: [] });
    // Another history: they go on reading the copy there was.
    expect(readersNow(repo({ state: "confirm", readers, copy: { ...COPY, error: "otherHistory" } }))).toEqual(readers);
  });
  it("a server with no account to count is never everyone", () => {
    expect(whoReads({ ...choices, people: [] }, picked([1])).everyone).toBe(false);
  });
});
