import { describe, expect, it } from "vitest";
import { rankPlacements, repoName, wordsOf, type CatalogueIssue, type PlacementTarget } from "./placement";

const targets: PlacementTarget[] = [
  { connectionId: 1, tracker: "Jira", label: "Work Jira", asksType: true, projects: [{ key: "SHOP", name: "Web shop", mine: true }, { key: "OPS", name: "Operations", mine: false }] },
  { connectionId: 2, tracker: "GitHub", label: "GitHub", asksType: false, projects: [{ key: "acme/web-shop", name: "web-shop", mine: true }] },
];
const issue = (connectionId: number, project: string, key: string, summary: string, o: Partial<CatalogueIssue> = {}): CatalogueIssue => ({ connectionId, project, key, summary, issueType: "Bug", labels: [], components: [], priority: "", ...o });

describe("ranking where a new issue goes", () => {
  it("words: lower case, accents off, common words out", () => {
    expect([...wordsOf("Il carrello non è aggiornato dopo il Login")]).toEqual(["carrello", "aggiornato", "dopo", "login"]);
    expect(repoName("/Users/x/src/Web-Shop/")).toBe("web-shop");
    expect(repoName("acme/web-shop.git")).toBe("web-shop");
  });

  it("like issues rank their project and classify it; nothing at all ranks nothing", () => {
    const catalogue = [
      issue(1, "SHOP", "SHOP-1", "Cart total wrong after coupon", { labels: ["cart", "checkout"], components: ["Frontend"], priority: "High" }),
      issue(1, "SHOP", "SHOP-2", "Cart badge wrong after login", { labels: ["cart"], components: ["Frontend"], priority: "High" }),
      issue(1, "OPS", "OPS-1", "Rotate certificates", { issueType: "Task" }),
    ];
    const [top, ...rest] = rankPlacements({ summary: "Cart total is wrong with two coupons" }, targets, [], catalogue);
    expect(top).toMatchObject({ connectionId: 1, project: "SHOP", type: "Bug", labels: ["cart"], components: ["Frontend"], priority: "High" });
    expect(top.similar.map((s) => s.key)).toEqual(["SHOP-1", "SHOP-2"]);
    expect(rest).toEqual([]);
    expect(rankPlacements({ summary: "Something new" }, targets, [], catalogue)).toEqual([]);
  });

  it("the repository's work outranks time elsewhere; a hint naming a project outranks both; ties keep one order", () => {
    const activity = [
      { connectionId: 1, project: "OPS", seconds: 30 * 3600, timers: 0, work: 0, repoWork: 0 },
      { connectionId: 2, project: "acme/web-shop", seconds: 0, timers: 0, work: 1, repoWork: 3 },
    ];
    const ranked = rankPlacements({ summary: "x", repo: "~/src/web-shop" }, targets, activity, []);
    expect(ranked.map((r) => r.project)).toEqual(["acme/web-shop", "OPS"]);
    expect(ranked[0].why[0]).toContain("sessions in ~/src/web-shop");
    expect(rankPlacements({ summary: "x", hint: "Operations" }, targets, activity, []).map((r) => r.project)).toEqual(["OPS", "acme/web-shop"]);
    expect(rankPlacements({ summary: "x", hint: "shop" }, targets, activity, []).map((r) => r.project)).toEqual(["SHOP", "acme/web-shop", "OPS"]);
    const tie = rankPlacements({ summary: "x", hint: "web" }, targets, [], []);
    expect(tie.map((r) => [r.connectionId, r.project])).toEqual([[1, "SHOP"], [2, "acme/web-shop"]]);
  });
});
