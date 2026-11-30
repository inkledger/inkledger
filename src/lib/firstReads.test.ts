import { describe, expect, it } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { restartFirstReads } from "./firstReads";

/** A query function whose answers are given by hand, in any order. */
const answers = () => {
  const calls: Array<{ promise: Promise<string>; resolve: (value: string) => void }> = [];
  return {
    fn: () => {
      let resolve: (value: string) => void = () => undefined;
      const promise = new Promise<string>(r => (resolve = r));
      calls.push({ promise, resolve });
      return promise;
    },
    calls,
    /** Answers call `i` and lets what follows from it run. */
    answer: async (i: number, value: string) => {
      calls[i].resolve(value);
      await calls[i].promise;
      await Promise.resolve();
    },
  };
};

const KEY = ["mails"];
const setup = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  restartFirstReads(client);
  const a = answers();
  const stop = new QueryObserver(client, { queryKey: KEY, queryFn: a.fn }).subscribe(() => undefined);
  // Every value the query ever held.
  const held: unknown[] = [];
  client.getQueryCache().subscribe(e => {
    if (e.type === "updated" && e.action.type === "success") held.push(e.action.data);
  });
  /** The read in flight (handed back, not restarted). */
  const inFlight = () => client.getQueryCache().find({ queryKey: KEY })?.fetch();
  return { client, a, stop, held, inFlight };
};

describe("restartFirstReads", () => {
  it("an invalidation during the first read reads again; the old answer, come late, is dropped", async () => {
    const { client, a, stop, held } = setup();
    expect(a.calls).toHaveLength(1);
    const invalidated = client.invalidateQueries({ queryKey: KEY });
    expect(a.calls).toHaveLength(2);
    await a.answer(1, "after");
    await invalidated;
    await a.answer(0, "before");
    expect(client.getQueryData(KEY)).toBe("after");
    expect(held).toEqual(["after"]);
    stop();
  });

  it("whoever awaited the first read gets the new answer, not an error", async () => {
    const { client, a, stop, inFlight } = setup();
    const awaited = inFlight();
    void client.invalidateQueries({ queryKey: KEY });
    await a.answer(0, "before");
    await a.answer(1, "after");
    await expect(awaited).resolves.toBe("after");
    stop();
  });

  it("a query with data is refetched as before (its running fetch restarted)", async () => {
    const { client, a, stop, held, inFlight } = setup();
    const first = inFlight();
    await a.answer(0, "one");
    await first;
    void client.refetchQueries({ queryKey: KEY });
    expect(a.calls).toHaveLength(2);
    const invalidated = client.invalidateQueries({ queryKey: KEY });
    expect(a.calls).toHaveLength(3);
    await a.answer(2, "three");
    await invalidated;
    await a.answer(1, "two");
    expect(held).toEqual(["one", "three"]);
    stop();
  });

  it("a read the refetch will not run is left alone", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    restartFirstReads(client);
    const a = answers();
    // An unwatched read in flight: an invalidation refetches only active queries.
    const read = client.fetchQuery({ queryKey: KEY, queryFn: a.fn });
    const invalidated = client.invalidateQueries({ queryKey: KEY });
    expect(a.calls).toHaveLength(1);
    await a.answer(0, "only");
    await invalidated;
    await expect(read).resolves.toBe("only");
  });

  it("cancelRefetch: false keeps the read in flight", async () => {
    const { client, a, stop } = setup();
    const refetched = client.refetchQueries({ queryKey: KEY }, { cancelRefetch: false });
    expect(a.calls).toHaveLength(1);
    await a.answer(0, "only");
    await refetched;
    expect(client.getQueryData(KEY)).toBe("only");
    stop();
  });
});
