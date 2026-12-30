import { describe, expect, it } from "vitest";
import type { AiScopeView } from "@contracts/aiPlanning";
import { linkInput, linkTargets } from "./repoLinks";

const base = { trackerType: "jira", trackerBase: "https://jira.example.test" };
const scope = (projectKey: string, repositoryIds: number[]): AiScopeView => ({ ...base, id: 1, projectKey, denyGlobs: ["config/**"], addendum: "House rules", linkedProjects: ["LIB"], repositoryIds, dataSourceIds: [9], updatedAt: 42 });
const candidate = (projectKey: string) => ({ ...base, projectKey, projectName: `Name of ${projectKey}` });

describe("a project's link to its repositories", () => {
  it("only the ones with a repository are linked; the others can be, those the server already knows too", () => {
    const { linked, free } = linkTargets([scope("APP", [3]), scope("OPS", [])], [candidate("APP"), candidate("OPS"), candidate("DEMO")]);
    expect(linked.map(p => [p.projectKey, p.projectName])).toEqual([["APP", "Name of APP"]]);
    expect(free.map(p => p.projectKey)).toEqual(["DEMO", "OPS"]);
    expect(free[1].scope?.addendum).toBe("House rules");
  });

  it("a save changes the link alone: everything else goes back as read, its databases aren't named", () => {
    const [app] = linkTargets([scope("APP", [3])], []).linked;
    expect(linkInput(app, [3, 4])).toEqual({ ...base, projectKey: "APP", denyGlobs: ["config/**"], addendum: "House rules", linkedProjects: ["LIB"], repositoryIds: [3, 4], seen: { updatedAt: 42, repositoryIds: [3] } });
  });

  it("a project never linked says it was seen as not there", () => {
    const [demo] = linkTargets([], [candidate("DEMO")]).free;
    expect(linkInput(demo, [3])).toMatchObject({ denyGlobs: [], addendum: "", seen: { updatedAt: null, repositoryIds: [] } });
  });
});
