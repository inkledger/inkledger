import { describe, expect, it } from "vitest";
import { appRouter } from "../../api/router";
import { inTurn, TRACKER_READS } from "./trackerReads";

/** Calls that end when told to, and the order they started in. */
function calls() {
  const started: number[] = [];
  const end = new Map<number, { ok: () => void; fail: () => void }>();
  const run = (n: number) =>
    new Promise<number>((resolve, reject) => {
      started.push(n);
      end.set(n, { ok: () => resolve(n), fail: () => reject(new Error("down")) });
    });
  return { started, end, run };
}

describe("tracker reads", () => {
  it("are all queries of the API", () => {
    // Flat at run time ("issues.get"), nested in its type.
    const procedures = appRouter._def.procedures as unknown as Record<string, { _def: { type: string } } | undefined>;
    for (const path of TRACKER_READS) expect(procedures[path]?._def.type, path).toBe("query");
  });

  it("go at most so many at a time, in order; one that fails leaves its place too", async () => {
    const { started, end, run } = calls();
    const turn = inTurn(2, run);
    const answers = [1, 2, 3, 4].map(n => turn(n));
    expect(started).toEqual([1, 2]);
    end.get(1)?.fail();
    await expect(answers[0]).rejects.toThrow("down");
    expect(started).toEqual([1, 2, 3]);
    end.get(3)?.ok();
    await answers[2];
    expect(started).toEqual([1, 2, 3, 4]);
    end.get(2)?.ok();
    end.get(4)?.ok();
    expect(await Promise.all([answers[1], answers[3]])).toEqual([2, 4]);
    void turn(5);
    void turn(6);
    void turn(7);
    expect(started).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("all go at once where requests don't wait for a connection", () => {
    const { started, run } = calls();
    const turn = inTurn(1, run, () => true);
    void turn(1);
    void turn(2);
    expect(started).toEqual([1, 2]);
  });
});
