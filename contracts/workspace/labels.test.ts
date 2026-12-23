import { afterEach, describe, expect, it } from "vitest";
import { setLocaleSource, type Locale } from "../i18n";
import { CATALOG_V1 } from "./catalogV1";
import { anchorLabel, areaLabel, controlLabel } from "./labels";

// One set of catalogue names for the page and the FlowMap picture: a rule for them (a placeholder
// left out, the tracker's word) is written once.
describe("catalogue names", () => {
  afterEach(() => setLocaleSource(() => undefined));
  for (const locale of ["en", "it"] as const satisfies readonly Locale[]) {
    it(`names every area, control and block in ${locale}, with no raw placeholder or id`, () => {
      setLocaleSource(() => locale);
      const names = [
        ...CATALOG_V1.areas.map(area => areaLabel(area.id)),
        ...CATALOG_V1.controls.map(control => controlLabel(control.id)),
        ...CATALOG_V1.anchors.map(anchor => anchorLabel(anchor.id)),
      ];
      expect(names.filter(name => /\{\w+\}|\(\)|settings\.categories/.test(name) || !name.trim())).toEqual([]);
    });
  }

  it("names a per-issue control by what it does and a block by the tracker given", () => {
    expect(controlLabel("board.card.start")).toBe("Start timer");
    expect(controlLabel("no.such.control")).toBe("no.such.control");
    const tracked = CATALOG_V1.anchors.find(anchor => anchorLabel(anchor.id).includes("tracker"));
    if (tracked) expect(anchorLabel(tracked.id, { provider: "Jira" })).toContain("Jira");
  });
});
