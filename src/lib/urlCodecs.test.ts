import { describe, expect, it } from "vitest";
import { day, flag, int, oneOf, people, readFields, text, textSet, writeFields, type Fields, type PersonPick } from "./urlCodecs";

type S = { q: string; fav: boolean; page: number; sort: "a" | "b"; from: Date; done: Set<string> };
const FIELDS: Fields<S> = {
  q: { key: "q", fallback: "", codec: text },
  fav: { key: "favorites", fallback: false, codec: flag },
  page: { key: "p", fallback: 1, codec: int },
  sort: { key: "sort", fallback: "a", codec: oneOf(["a", "b"] as const) },
  from: { key: "from", fallback: new Date(2026, 9, 16), codec: day },
  done: { key: "expanded", fallback: new Set(), codec: textSet },
};

describe("url fields", () => {
  it("reads values and falls back on missing or bad ones", () => {
    const s = readFields(new URLSearchParams("q=hello&favorites&p=3&sort=zzz&from=2026-10-01&expanded=B,A"), FIELDS);
    expect(s.q).toBe("hello");
    expect(s.fav).toBe(true);
    expect(s.page).toBe(3);
    expect(s.sort).toBe("a");
    expect(s.from.getDate()).toBe(1);
    expect([...s.done].sort()).toEqual(["A", "B"]);
    expect(readFields(new URLSearchParams("p=-1"), FIELDS).page).toBe(1);
  });

  it("keeps the URL clean: defaults are not written", () => {
    const p = writeFields(new URLSearchParams("x=1"), FIELDS, { q: "", fav: false, page: 1, sort: "b", done: new Set(["Z", "A"]) });
    expect(p.toString()).toBe("x=1&sort=b&expanded=A%2CZ");
    const fav = writeFields(new URLSearchParams(), FIELDS, { fav: true, page: 2 });
    expect(fav.toString()).toBe("favorites=&p=2");
    expect(readFields(fav, FIELDS).fav).toBe(true);
  });
});

describe("people picked (the Board's who)", () => {
  const WHO: Fields<{ who: readonly PersonPick[] }> = { who: { key: "who", fallback: [], codec: people } };
  it("round-trips ids with colons, commas, percent signs and spaces, and nobody, through a real URL", () => {
    const who: PersonPick[] = [
      { connectionId: 3, remoteId: "557058:f58131cb-b67d-43c7-b30d-6b58d40bd077" },
      { connectionId: 12, remoteId: "Rossi, Mario 100%" },
      { connectionId: 3, remoteId: null },
      { connectionId: 3, remoteId: "~" },
    ];
    const written = writeFields(new URLSearchParams("q=x"), WHO, { who });
    const url = new URL(`https://app.example/board?${written.toString()}`);
    const back = readFields(url.searchParams, WHO).who;
    expect([...back].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([...who].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    expect(url.searchParams.get("q")).toBe("x");
  });

  it("writes each pick once, in a stable order; none leaves the URL clean", () => {
    const a = { connectionId: 2, remoteId: "bob" };
    expect(people.format([a, { connectionId: 1, remoteId: null }, a])).toBe("1~,2:bob");
    expect(writeFields(new URLSearchParams("who=1~"), WHO, { who: [] }).toString()).toBe("");
  });

  it("leaves out what isn't a pick (hand-typed or cut URLs)", () => {
    expect(people.parse("abc,0:x,7,,5:%E0,9~")).toEqual([{ connectionId: 5, remoteId: "%E0" }, { connectionId: 9, remoteId: null }]);
  });
});
