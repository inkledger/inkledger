import { describe, it, expect, beforeEach } from "vitest";
import { arrival, peopleSelection } from "./peopleSelection";

/** sessionStorage as the browser has it (a plain map), or one that refuses every access. */
function fakeStorage(refuse = false) {
  const m = new Map<string, string>();
  const no = () => {
    throw new Error("refused");
  };
  const s = {
    getItem: (k: string) => (refuse ? no() : (m.get(k) ?? null)),
    setItem: (k: string, v: string) => (refuse ? no() : void m.set(k, v)),
    removeItem: (k: string) => (refuse ? no() : void m.delete(k)),
  };
  Object.defineProperty(globalThis, "sessionStorage", { value: s, configurable: true });
  return m;
}

describe("peopleSelection", () => {
  beforeEach(() => peopleSelection.reset());

  it("keeps the people picked for the tab's session, in the URL's form, and forgets them when cleared", () => {
    const m = fakeStorage();
    expect(peopleSelection.get()).toBe("");
    let heard = 0;
    const off = peopleSelection.subscribe(() => heard++);
    peopleSelection.set([{ connectionId: 2, remoteId: "a:b" }, { connectionId: 1, remoteId: null }]);
    expect(peopleSelection.get()).toBe("1~,2:a%3Ab");
    expect(heard).toBe(1);
    // The same again: nothing written, nobody told.
    peopleSelection.set([{ connectionId: 1, remoteId: null }, { connectionId: 2, remoteId: "a:b" }]);
    expect(heard).toBe(1);
    // Another page of the same tab reads it back.
    peopleSelection.reset();
    expect(peopleSelection.get()).toBe("1~,2:a%3Ab");
    peopleSelection.set([]);
    expect(peopleSelection.get()).toBe("");
    expect(m.size).toBe(0);
    off();
  });

  it("remembers the names learnt, so someone found by a search arrives by name", () => {
    fakeStorage();
    peopleSelection.learn({ connectionId: 1, remoteId: "gb" }, { name: "Giulia Bianchi", handle: "gb" });
    peopleSelection.reset();
    expect(peopleSelection.names().get("1:gb")).toEqual({ name: "Giulia Bianchi", handle: "gb" });
  });

  it("leaves out what is malformed, and lives in memory where storage is refused", () => {
    const m = fakeStorage();
    m.set("ikl-people", JSON.stringify({ who: "1:ok,garbage,0:no", names: { "1:ok": { name: 3 } } }));
    expect(peopleSelection.get()).toBe("1:ok");
    expect(peopleSelection.names().size).toBe(0);
    peopleSelection.reset();
    m.set("ikl-people", "{not json");
    expect(peopleSelection.get()).toBe("");
    fakeStorage(true);
    peopleSelection.reset();
    peopleSelection.set([{ connectionId: 3, remoteId: "x" }]);
    expect(peopleSelection.get()).toBe("3:x");
  });
});

describe("arrival", () => {
  it("seeds a page whose URL names no one with the people remembered", () => {
    expect(arrival("", "1:gb", true)).toEqual({ show: "1:gb", act: "seed" });
  });
  it("keeps the URL's people when it names some, remembering them when they differ (a link, Back)", () => {
    expect(arrival("1:gb", "1:gb", true)).toEqual({ show: "1:gb", act: null });
    expect(arrival("2:lv", "1:gb", true)).toEqual({ show: "2:lv", act: "remember" });
    expect(arrival("2:lv", "", true)).toEqual({ show: "2:lv", act: "remember" });
  });
  it("shows my own issues when no one is named nor remembered, and always without the permission", () => {
    expect(arrival("", "", true)).toEqual({ show: "", act: null });
    expect(arrival("1:gb", "1:gb", false)).toEqual({ show: "", act: null });
    expect(arrival("", "1:gb", false)).toEqual({ show: "", act: null });
  });
});
