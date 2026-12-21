// The Features page and its pages: every feature has a page, every picture and link of them exists.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BASE, DEMO, to } from "./layout";
import { DETAILS, featurePages } from "./features";
import { FEATURES, features } from "./pages";

const ROOT = path.resolve(import.meta.dirname, "..");
const MEDIA = path.join(ROOT, "docs/media");

/** The pages build.tsx writes besides the features: the other site pages and the published Markdown. */
const OTHER_PAGES = [
  "",
  "features/",
  "claude/",
  "compare/",
  "docs/",
  "blog/",
  "changelog/",
  ...[...readFileSync(path.join(ROOT, "site/build.tsx"), "utf8").matchAll(/^\s*\{ file: "[^"]+", path: "([^"]+)"/gm)].map((m) => m[1] ?? ""),
];

const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1] ?? "");
const images = (html: string) => [...html.matchAll(/<img [^>]*src="([^"]+)"[^>]*>/g)].map((m) => m[0]);

describe("the feature pages", () => {
  it("have one page for every feature, at features/<slug>/, and no page without one", () => {
    expect(new Set(FEATURES.map((f) => f.slug)).size).toBe(FEATURES.length);
    expect(featurePages.map((p) => p.path)).toEqual(FEATURES.map((f) => "features/" + f.slug + "/"));
    expect(Object.keys(DETAILS).sort()).toEqual(FEATURES.map((f) => f.slug).sort());
  });

  it("are linked from the Features page", () => {
    const links = hrefs(renderToStaticMarkup(features.body as never));
    for (const f of FEATURES) expect(links, f.title).toContain(to("features/" + f.slug + "/"));
  });

  it("show 3 to 6 steps, with a title, a description and alt texts", () => {
    for (const f of FEATURES) {
      const d = DETAILS[f.slug];
      expect(d, f.slug).toBeDefined();
      expect(d.steps.length, f.slug).toBeGreaterThanOrEqual(3);
      expect(d.steps.length, f.slug).toBeLessThanOrEqual(6);
      expect(d.purpose.length, f.slug).toBeGreaterThan(0);
      for (const s of d.shots) expect(s.alt.length, s.src).toBeGreaterThan(8);
    }
    for (const p of featurePages) {
      expect(p.title).not.toBe("");
      expect(p.description).not.toBe("");
    }
  });

  it("show only pictures that exist in docs/media", () => {
    for (const p of featurePages) {
      const html = renderToStaticMarkup(p.body as never);
      for (const img of images(html)) {
        expect(img, p.path).toMatch(/alt="[^"]+"/);
        const src = /src="\/media\/([^"]+)"/.exec(img)?.[1];
        expect(src, img).toBeDefined();
        expect(existsSync(path.join(MEDIA, src!)), p.path + " " + src).toBe(true);
      }
    }
  });

  it("link only to pages of the site", () => {
    const known = new Set([...OTHER_PAGES, ...featurePages.map((p) => p.path)].map(to).concat(DEMO));
    for (const p of featurePages) {
      const html = renderToStaticMarkup(p.body as never);
      for (const href of hrefs(html)) {
        if (!href.startsWith(BASE)) continue;
        expect(known.has(href.split("#")[0] ?? ""), p.path + " -> " + href).toBe(true);
      }
    }
  });
});
