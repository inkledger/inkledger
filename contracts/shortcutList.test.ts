import { describe, expect, it } from "vitest";
import { shortcutGroups, shortcutsByPlatform } from "./shortcutList";
import { shortcuts } from "../src/lib/shortcuts";
import { APPLE } from "../src/lib/dom";

describe("keyboard shortcut list", () => {
  it("the site page lists what the \"?\" dialog shows (same source), for this platform and the other", () => {
    const dialog = shortcuts();
    expect(dialog.length).toBeGreaterThan(0);
    const site = shortcutsByPlatform();
    expect(site.map(g => g.group)).toEqual(dialog.map(g => g.group));
    // The dialog writes the keys of the platform it runs on.
    const here = APPLE ? "mac" : "other";
    expect(site.map(g => g.items.map(i => ({ keys: i[here], label: i.label })))).toEqual(dialog.map(g => g.items));
    expect(site.map(g => g.items.map(i => ({ keys: i.mac, label: i.label })))).toEqual(shortcutGroups({ apple: true }).map(g => g.items));
    expect(site.map(g => g.items.map(i => ({ keys: i.other, label: i.label })))).toEqual(shortcutGroups({ apple: false }).map(g => g.items));
  });

  it("writes the platform's own keys where they differ", () => {
    const all = shortcutsByPlatform().flatMap(g => g.items);
    expect(all.some(i => i.mac.join() !== i.other.join())).toBe(true);
    expect(all.some(i => i.mac.join() === "t" && i.other.join() === "t")).toBe(true);
  });
});
