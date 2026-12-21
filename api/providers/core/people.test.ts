import { describe, expect, it } from "vitest";
import type { AssigneePage, RemoteIssue } from "../types";
import { walkAt, walkContainers, WALK_START, type WalkAt } from "./people";

const issue = (key: string) => ({ key }) as RemoteIssue;

describe("someone's issues, container by container", () => {
  it("reads every page of every container once, an empty page after a long run with none", async () => {
    // Three pages of ten containers; issues only in the first (two pages of them) and the last.
    const containers = async (page: number) => ({ rows: Array.from({ length: 10 }, (_, n) => (page - 1) * 10 + n), more: page < 3 });
    const issues = async (c: number, page: number) => (c === 0 ? { items: [issue(`0-${page}`)], more: page < 2 } : { items: c === 29 ? [issue("29-1")] : [], more: false });
    const pages: string[][] = [];
    let at: WalkAt | null = WALK_START;
    while (at) {
      const p: AssigneePage = await walkContainers(at, { containers, issues, token: (n) => JSON.stringify(n) });
      pages.push(p.items.map((i) => i.key));
      at = p.next === null ? null : walkAt(JSON.parse(p.next) as Partial<WalkAt>);
    }
    expect(pages).toEqual([["0-1"], ["0-2"], [], ["29-1"]]);
  });

  it("a place that isn't one is none", () => {
    expect(walkAt({ rp: 1, ri: 0, ip: 3 })).toEqual({ rp: 1, ri: 0, ip: 3 });
    for (const t of [{}, { rp: 0, ri: 0, ip: 1 }, { rp: 1, ri: -1, ip: 1 }, { rp: 1, ri: 0, ip: 1.5 }, { rp: "1", ri: 0, ip: 1 }]) expect(walkAt(t)).toBeNull();
  });
});
