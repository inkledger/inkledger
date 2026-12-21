import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY_MS } from "@contracts/time";
import { instant } from "@contracts/values";
import type { RemoteIssue } from "../types";
import { phasedFeed, type FeedAt } from "./feed";
import { readPass } from "./paging";

const NOW = Date.UTC(2026, 9, 20, 10);
const conn = { type: "gitea" as const, id: 1 };
const box = { remoteId: "7", key: "acme/web" };
const issue = (key: string, closedAt: number | null = null) =>
  ({ key, status: { category: closedAt === null ? "todo" : "done" }, statusChangedAt: closedAt === null ? null : instant(closedAt) }) as RemoteIssue;

describe("a followed container's feed", () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ["Date"] }));
  afterEach(() => void vi.useRealTimers());

  it("reads the open ones, then those closed lately, then only what changed", async () => {
    const asked: [FeedAt["phase"], number, number | null][] = [];
    const read = async (at: FeedAt, since: number | null) => {
      asked.push([at.phase, at.page, since]);
      if (at.phase === "open") return at.page === 1 ? { items: [issue("a#1")], next: { page: 2 } } : { items: [issue("a#2")], next: null };
      if (at.phase === "closed") return { items: [issue("a#3", NOW - DAY_MS), issue("a#4", NOW - 31 * DAY_MS)], next: null };
      return { items: [issue("a#4", NOW - 31 * DAY_MS)], next: null };
    };
    const feed = (q: Parameters<typeof phasedFeed>[2]) => phasedFeed(conn, box, q, { version: 1, overlapMs: 60_000, read });
    const first = await readPass(feed, null);
    // Changed lately but closed long ago: not on a first read.
    expect(first.items.map((i) => i.key)).toEqual(["a#1", "a#2", "a#3"]);
    expect(asked).toEqual([["open", 1, null], ["open", 2, null], ["closed", 1, NOW - 30 * DAY_MS]]);
    asked.length = 0;
    const later = await readPass(feed, first.checkpoint);
    expect(later.items.map((i) => i.key)).toEqual(["a#4"]);
    expect(asked).toEqual([["changed", 1, NOW - 60_000]]);
  });
});
