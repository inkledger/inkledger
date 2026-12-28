import { describe, it, expect } from "vitest";
import { relativeTime } from "./initials";
import { activityText, branchName, issueTransitionName, byRelevance, commitMessage, issuePath, parseIssuePath, readIssueDragData, relevanceText, setIssueDragData, ISSUE_DRAG_TYPE } from "./issues";
import { issueSharePath } from "@contracts/links";

describe("branchName", () => {
  it("builds a short ASCII slug after the key", () => {
    expect(
      branchName(
        "DEMO-22744",
        "issue error 500 spain BUT ALSO THE REST OF THE WORLD"
      )
    ).toBe("feature/DEMO-22744-issue-error-500-spain-but-also");
    expect(branchName("MAGA-1", "Why is the café quality higher?")).toBe(
      "feature/MAGA-1-why-is-the-cafe-quality-higher"
    );
    expect(
      branchName("REST-9", "REST (Pet-IT)(/AppVenditore/Pet/save) >>>>")
    ).toBe("feature/REST-9-rest-pet-it-appvenditore-pet-save");
    expect(branchName("X-1", "!!!")).toBe("feature/X-1");
  });

  it("never ends on a one-letter or linking word (a name that reads as cut)", () => {
    expect(branchName("MAGA-399", "Creazione inventario da app magazziniere v.2 e altro")).toBe(
      "feature/MAGA-399-creazione-inventario-da-app-magazziniere"
    );
    expect(branchName("MAGA-12", "Export of the orders for the")).toBe("feature/MAGA-12-export-of-the-orders");
    expect(branchName("MAGA-13", "Import step 2")).toBe("feature/MAGA-13-import-step-2");
  });

  it("stays within the length, cut at a word", () => {
    const name = branchName("MAGA-7", "Riconciliazione automatica movimentazioni magazzino internazionale straordinaria");
    expect(name.length).toBeLessThanOrEqual(60);
    expect(name).toBe("feature/MAGA-7-riconciliazione-automatica-movimentazioni");
  });

  it("a bug is a bugfix branch, in the tracker's language too", () => {
    expect(branchName("MAGA-5", "Crash on save", { issueType: "Bug" })).toBe("bugfix/MAGA-5-crash-on-save");
    expect(branchName("MAGA-6", "Errore al salvataggio", { issueType: "Errore" })).toBe("bugfix/MAGA-6-errore-al-salvataggio");
    expect(branchName("MAGA-8", "Nuova vista", { issueType: "Attività" })).toBe("feature/MAGA-8-nuova-vista");
  });
});

describe("commitMessage", () => {
  it("starts with the key, as Jira links commits by it", () => {
    expect(commitMessage("MAGA-399", "  Creazione inventario\n da app ")).toBe("MAGA-399 Creazione inventario da app");
    expect(commitMessage("MAGA-1", "")).toBe("MAGA-1");
    // Control characters dropped: a terminal may act on them when the message is pasted.
    expect(commitMessage("APP-1", "Fix\x1b[31m red\x07 now\x9bx\x7f\r\nend")).toBe("APP-1 Fix[31m red nowx end");
  });
});

describe("byRelevance", () => {
  it("orders by the most relevant moment, unknown last", () => {
    const rows = [
      { key: "A", relevantAt: 1000 },
      { key: "B", relevantAt: null },
      { key: "C", relevantAt: 5000 },
    ];
    expect([...rows].sort(byRelevance).map(r => r.key)).toEqual(["C", "A", "B"]);
  });

  it("speaks in minutes, hours, then days", () => {
    const now = new Date(2026, 9, 16, 15).getTime();
    expect(relevanceText(now - 30_000, now)).toBe("just now");
    expect(relevanceText(now - 20 * 60_000, now)).toBe("20 minutes ago");
    expect(relevanceText(now - 3 * 3600_000, now)).toBe("3 hours ago");
  });

  it("counts days on the calendar: late yesterday is yesterday, not today", () => {
    const now = new Date(2026, 9, 16, 9).getTime();
    const lateYesterday = new Date(2026, 9, 15, 22).getTime();
    expect(activityText({ activityAt: lateYesterday, lastCommentAt: null, statusChangedAt: null }, now)).toBe("created · yesterday");
    expect(activityText({ activityAt: now - 3600_000, lastCommentAt: null, statusChangedAt: null }, now)).toBe("created · today");
    // Past a day, against the "now" given, not the clock.
    expect(relevanceText(new Date(2026, 9, 14, 22).getTime(), now)).toBe("2 days ago");
  });
});

describe("issueSharePath", () => {
  it("names the tracker and the issue there, never the sender's connection", () => {
    expect(issueSharePath({ key: "APP-1", remoteId: "10001" }, "jira.example.it")).toBe("/issues/APP-1?on=jira.example.it&id=10001");
    expect(issueSharePath({ key: "repo#7", remoteId: "owner/repo#7" }, "github.com")).toBe("/issues/repo%237?on=github.com&id=owner%2Frepo%237");
    expect(issueSharePath({ key: "APP-1" }, undefined)).toBe("/issues/APP-1");
  });
});

describe("parseIssuePath", () => {
  it("reads back every link issuePath makes", () => {
    for (const issue of [
      { key: "APP-1", connectionId: 3, remoteId: "10001" },
      { key: "APP-1", connectionId: 3, remoteId: "owner/repo#12" },
      { key: "APP-1", connectionId: 3 },
      { key: "APP-1" },
      { key: "repo#7" },
    ]) {
      const ref = parseIssuePath(issuePath(issue));
      expect(ref).not.toBeNull();
      expect(parseIssuePath(issuePath({ key: "", ...ref }))).toEqual(ref);
    }
    expect(parseIssuePath("/issues/3/10001")).toEqual({ connectionId: 3, remoteId: "10001" });
    expect(parseIssuePath("/issues/3/10001?k=APP-1")).toEqual({ connectionId: 3, remoteId: "10001" });
    expect(parseIssuePath("/issues/APP-1?c=3#comment-4")).toEqual({ key: "APP-1", connectionId: 3 });
    expect(parseIssuePath("/issues/APP-1")).toEqual({ key: "APP-1" });
  });

  it("carries the key on a link by identity, so an issue not imported still opens", () => {
    expect(issuePath({ key: "APP-1", connectionId: 3, remoteId: "10001" })).toBe("/issues/3/10001?k=APP-1");
    expect(issuePath({ key: "repo#7", connectionId: 3, remoteId: "owner/repo#7" })).toBe("/issues/3/owner%2Frepo%237?k=repo%237");
    expect(issuePath({ key: "", connectionId: 3, remoteId: "10001" })).toBe("/issues/3/10001");
  });

  it("is null for anything else: the list, the desk, other pages, broken escapes", () => {
    for (const path of ["/issues", "/issues/", "/issues/desk", "/board", "/issues/0/1", "/issues/3/10001/board?k=APP-1", "/issues/a/b/c", "/issues/%E0%A4%A", "https://jira.example.com/browse/APP-1"]) expect(parseIssuePath(path)).toBeNull();
  });
});

describe("issue drag data", () => {
  const transfer = () => {
    const data = new Map<string, string>();
    return { setData: (type: string, value: string) => void data.set(type, value), getData: (type: string) => data.get(type) ?? "", data };
  };

  it("carries the issue's identity under its own type, read back as it was", () => {
    const dt = transfer();
    setIssueDragData(dt, { connectionId: 2, key: "APP-1", remoteId: "10001" });
    expect([...dt.data.keys()]).toContain(ISSUE_DRAG_TYPE);
    expect(readIssueDragData(dt)).toEqual({ connectionId: 2, key: "APP-1", remoteId: "10001" });
    setIssueDragData(dt, { connectionId: 2, key: "APP-2" });
    expect(readIssueDragData(dt)).toEqual({ connectionId: 2, key: "APP-2", remoteId: null });
  });

  it("refuses what isn't an issue", () => {
    const dt = transfer();
    expect(readIssueDragData(dt)).toBeNull();
    dt.setData(ISSUE_DRAG_TYPE, "{nope");
    expect(readIssueDragData(dt)).toBeNull();
    dt.setData(ISSUE_DRAG_TYPE, JSON.stringify({ key: "A-1" }));
    expect(readIssueDragData(dt)).toBeNull();
  });
});

describe("issueTransitionName", () => {
  // Two trackers can hold the same key: one name for both made the browser skip the transition.
  it("is unique per connection, not only per key", () => {
    expect(issueTransitionName({ connectionId: 1, key: "APP-12" })).not.toBe(issueTransitionName({ connectionId: 2, key: "APP-12" }));
    expect(issueTransitionName({ connectionId: 1, key: "APP-12" })).toBe(issueTransitionName({ connectionId: 1, key: "APP-12" }));
  });
});

describe("time ago, one rule everywhere", () => {
  it("a card and a comment say the same of the same moment (whole units, never rounded up)", () => {
    const now = Date.UTC(2026, 5, 15, 12, 0);
    for (const minutes of [5, 59, 90, 150, 23 * 60 + 50]) {
      const at = now - minutes * 60_000;
      expect(relevanceText(at, now), String(minutes)).toBe(relativeTime(new Date(at), now));
    }
  });
});
