import { describe, it, expect } from "vitest";
import {
  contrast,
  deltaE,
  oklchToRgb,
  parseHex,
  rgbToOklch,
  toHex,
  WHITE,
} from "./color";
import {
  DEFAULT_BASE,
  derivePalette,
  hslToRgb,
  MIN_CONTRAST,
  MAX_HUE_DRIFT,
  NEUTRAL_C,
  PASTEL_DECO_C,
  PASTEL_FILL_C,
  THEME_PRESETS,
  CONTRAST_TARGETS,
  STATUS_TOKENS,
  CHART_TONE_TOKENS,
  CHART_TONE_STEP_L,
  CHART_TONE_BAND,
  HIGH_CONTRAST_SERIES,
  type ThemeLook,
} from "./derive";

import { themeCss } from "./apply";
import HIGH_CONTRAST_SNAPSHOT from "./high-contrast.snapshot.json";

const rgbOf = (triplet: string) => {
  const [h, s, l] = triplet.replace(/%/g, "").split(" ").map(Number);
  return hslToRgb(h, s / 100, l / 100);
};

/** Deterministic pseudo-random hex colours. */
function* randomColours(n: number) {
  let seed = 42;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    yield `#${(seed & 0xffffff).toString(16).padStart(6, "0")}`;
  }
}

const EXTREMES = [
  "#000000",
  "#FFFFFF",
  "#808080",
  "#FF0000",
  "#00FF00",
  "#0000FF",
  "#FFFF00",
  "#00FFFF",
  "#FF00FF",
];

describe("colour math", () => {
  it("round-trips hex through OKLCH", () => {
    for (const hex of ["#B5562F", "#1F6F6B", "#4F6B4A", "#123456"]) {
      expect(toHex(oklchToRgb(rgbToOklch(parseHex(hex)!)))).toBe(
        hex.toUpperCase()
      );
    }
  });

  it("computes WCAG contrast", () => {
    expect(contrast(WHITE, { r: 0, g: 0, b: 0 })).toBeCloseTo(21, 5);
    expect(contrast(parseHex("#B5562F")!, WHITE)).toBeGreaterThan(4.5);
  });
});

describe("derivePalette", () => {
  it("guarantees readable primaries and muted text for any base colour", () => {
    for (const hex of [
      ...randomColours(200),
      ...EXTREMES,
      ...THEME_PRESETS.map(p => p.hex),
    ]) {
      const { light, dark } = derivePalette(hex);
      const darkCard = rgbOf(dark["--card"]);
      const ok = MIN_CONTRAST - 0.05;
      const pairs: [string, string, string][] = [
        // ink on pastel fills (buttons, selected states)
        ["light ink", light["--primary-foreground"], light["--primary"]],
        ["dark ink", dark["--primary-foreground"], dark["--primary"]],
        // accented text on cards
        ["light strong", light["--primary-strong"], light["--card"]],
        ["dark strong", dark["--primary-strong"], dark["--card"]],
        // active nav / badges: accented text on its soft fill
        ["light strong on soft", light["--primary-strong"], light["--primary-soft"]],
        ["dark strong on soft", dark["--primary-strong"], dark["--primary-soft"]],
        // muted text on every neutral surface
        ["light muted on canvas", light["--muted-foreground"], light["--canvas"]],
        ["light muted on muted", light["--muted-foreground"], light["--muted"]],
        ["light muted on accent", light["--muted-foreground"], light["--accent"]],
        ["dark muted on accent", dark["--muted-foreground"], dark["--accent"]],
        ["dark muted on muted", dark["--muted-foreground"], dark["--muted"]],
        // primary action (tonal ink) and its label
        ["light action", light["--action-foreground"], light["--action"]],
        ["dark action", dark["--action-foreground"], dark["--action"]],
      ];
      for (const [what, fg, bg] of pairs) {
        expect(
          contrast(rgbOf(fg), rgbOf(bg)),
          `${hex} ${what}`
        ).toBeGreaterThanOrEqual(ok);
      }
      expect(
        contrast(rgbOf(light["--muted-foreground"]), WHITE)
      ).toBeGreaterThanOrEqual(MIN_CONTRAST - 0.05);
      expect(
        contrast(rgbOf(dark["--muted-foreground"]), darkCard)
      ).toBeGreaterThanOrEqual(MIN_CONTRAST - 0.05);
      for (const v of [...Object.values(light), ...Object.values(dark)]) {
        expect(v).toMatch(/^\d+(\.\d)? \d+(\.\d)?% \d+(\.\d)?%$/);
      }
    }
  });

  it("is deterministic and follows the base hue", () => {
    expect(derivePalette("#1F6F6B")).toEqual(derivePalette("#1f6f6b"));
    const teal = rgbToOklch(
      rgbOf(derivePalette("#1F6F6B").light["--primary-strong"])
    ).h;
    expect(Math.abs(teal - rgbToOklch(parseHex("#1F6F6B")!).h)).toBeLessThan(3);
  });

  it("stays pastel: fills and decorations never exceed the chroma caps", () => {
    const chroma = (t: string) => rgbToOklch(rgbOf(t)).c;
    for (const hex of [...randomColours(100), ...EXTREMES]) {
      const { light, dark } = derivePalette(hex);
      for (const vars of [light, dark]) {
        expect(chroma(vars["--primary"]), `${hex} fill`).toBeLessThanOrEqual(
          PASTEL_FILL_C + 0.012
        );
        for (const [k, v] of Object.entries(vars)) {
          if (
            k.startsWith("--cover-") ||
            k.startsWith("--sunset-") ||
            k.startsWith("--chart-") ||
            k.startsWith("--project-")
          ) {
            expect(chroma(v), `${hex} ${k}`).toBeLessThanOrEqual(
              PASTEL_DECO_C + 0.012
            );
          }
        }
      }
    }
  });

  it("stays tone-on-tone: no derived hue drifts away from the base (no pink/lilac)", () => {
    const drift = (a: number, b: number) =>
      Math.abs(((a - b + 540) % 360) - 180);
    for (const hex of [
      ...THEME_PRESETS.map(p => p.hex),
      ...randomColours(60),
    ]) {
      const base = rgbToOklch(parseHex(hex)!);
      if (base.c < 0.04) continue; // near-greys have no meaningful hue
      const { light, dark } = derivePalette(hex);
      for (const vars of [light, dark]) {
        for (const [k, v] of Object.entries(vars)) {
          const col = rgbToOklch(rgbOf(v));
          if (col.c < 0.03) continue; // hue of near-neutral greys is noise
          expect(drift(col.h, base.h), `${hex} ${k}`).toBeLessThanOrEqual(
            MAX_HUE_DRIFT + 4
          );
        }
      }
    }
  });

  it("keeps near-grey bases neutral instead of an olive tint", () => {
    const chroma = (t: string) => rgbToOklch(rgbOf(t)).c;
    // Triplets are rounded to 0.1, which alone adds a little chroma.
    const noise = 0.006;
    const greys = ["#808080", "#000000", "#FFFFFF", "#7F8082", "#2B2B2B"];
    for (const hex of greys) {
      const baseC = rgbToOklch(parseHex(hex)!).c;
      expect(baseC, hex).toBeLessThan(NEUTRAL_C);
      const { light, dark } = derivePalette(hex);
      for (const vars of [light, dark]) {
        for (const [k, v] of Object.entries(vars)) {
          expect(chroma(v), `${hex} ${k}`).toBeLessThanOrEqual(baseC + noise);
        }
      }
    }
  });

  it("still lifts weak but coloured bases to a visible accent", () => {
    // Just above the neutral cutoff: primary keeps a real tint.
    const { light } = derivePalette("#8A7F70");
    expect(rgbToOklch(parseHex("#8A7F70")!).c).toBeGreaterThanOrEqual(
      NEUTRAL_C
    );
    expect(rgbToOklch(rgbOf(light["--primary"])).c).toBeGreaterThan(0.04);
  });

  it("falls back to the default for invalid input", () => {
    expect(derivePalette("nope").light["--primary"]).toBe(
      derivePalette(DEFAULT_BASE).light["--primary"]
    );
  });

  it("emits CSS that outranks the static tokens", () => {
    const css = themeCss("#4F6B4A");
    expect(css.startsWith("html:root{")).toBe(true);
    expect(css).toContain("html.dark{");
    expect(css).toContain("--cover-5-bg:");
    expect(css).toContain('html[data-contrast="high"]:root{');
    expect(css.indexOf('html.dark[data-contrast="high"]{')).toBeGreaterThan(css.indexOf('html[data-contrast="high"]:root{'));
    expect(themeCss("#4F6B4A", "soft")).not.toBe(css);
  });
});

const LOOKS: ThemeLook[] = [
  { variant: "standard", contrast: "normal" },
  { variant: "soft", contrast: "normal" },
  { variant: "standard", contrast: "high" },
  { variant: "soft", contrast: "high" },
];
const lookName = (l: ThemeLook) => `${l.variant}/${l.contrast}`;

describe("contrast matrix: every base colour × scheme × variant × contrast", () => {
  const SURFACES = ["--canvas", "--card", "--popover", "--muted", "--accent"];
  const bases = [...randomColours(200), ...EXTREMES, ...THEME_PRESETS.map(p => p.hex)];
  for (const look of LOOKS.filter(l => !(l.variant === "standard" && l.contrast === "normal"))) {
    it(`${lookName(look)} meets its targets`, () => {
      const target = CONTRAST_TARGETS[look.contrast];
      const failures: string[] = [];
      for (const hex of bases) {
        const pal = derivePalette(hex, look);
        for (const mode of ["light", "dark"] as const) {
          const v = pal[mode];
          const check = (what: string, fg: string, bg: string, min: number) => {
            // The targets carry a margin over AA/AAA; triplets rounded to 0.1 may eat 0.05 of it.
            const ratio = contrast(rgbOf(v[fg]), rgbOf(v[bg]));
            if (ratio < min - 0.05) failures.push(`${hex} ${mode} ${what}: ${fg} on ${bg} ${ratio.toFixed(2)} < ${min}`);
          };
          for (const bg of [...SURFACES, "--primary-soft"]) {
            check("body text", "--foreground", bg, target.text);
            check("accented text", "--primary-strong", bg, target.text);
            check("muted text", "--muted-foreground", bg, target.muted);
            check("focus ring", "--ring", bg, target.ui);
            for (const s of ["danger", "success", "warning", "info"]) check("state text", `--${s}`, bg, target.text);
          }
          for (const s of ["danger", "success", "warning", "info"]) check("state on its fill", `--${s}`, `--${s}-soft`, target.text);
          check("ink on fill", "--primary-foreground", "--primary", target.text);
          check("action label", "--action-foreground", "--action", target.text);
          check("destructive label", "--destructive-foreground", "--destructive", target.text);
          for (const bg of SURFACES) check("field border", "--input", bg, target.ui);
          if (look.contrast === "high") {
            for (const bg of SURFACES) check("hairline", "--border", bg, target.ui);
            for (const d of ["--chart-focus", "--chart-other", "--chart-break", ...[1, 2, 3, 4, 5, 6].map(i => `--project-${i}`)]) {
              for (const bg of ["--card", "--canvas", "--muted"]) check("data mark", d, bg, 3);
            }
          }
          for (const x of Object.values(v)) if (!/^\d+(\.\d)? \d+(\.\d)?% \d+(\.\d)?%$/.test(x)) failures.push(`${hex} ${mode} bad triplet ${x}`);
        }
      }
      expect(failures.slice(0, 20)).toEqual([]);
    });
  }

  it("the cover title reads on every stop of the sunset band, in every look", () => {
    // The sign-in cover, the install header and the brand mark draw --cover-title on the band.
    const failures: string[] = [];
    for (const look of LOOKS) {
      const target = CONTRAST_TARGETS[look.contrast].text;
      for (const hex of bases) {
        const pal = derivePalette(hex, look);
        for (const mode of ["light", "dark"] as const) {
          const v = pal[mode];
          for (const stop of [1, 2, 3, 4, 5].map(i => `--sunset-${i}`)) {
            const ratio = contrast(rgbOf(v["--cover-title"]), rgbOf(v[stop]));
            if (ratio < target - 0.05) failures.push(`${hex} ${lookName(look)} ${mode} ${stop} ${ratio.toFixed(2)} < ${target}`);
          }
        }
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
  });

  it("the covers' ink (banner initials) reads on every cover stop, in every look", () => {
    const failures: string[] = [];
    const stops = [0, 1, 2, 3, 4, 5].flatMap(i => ["a", "b", "c", "bg"].map(s => `--cover-${i}-${s}`));
    for (const look of LOOKS) {
      const target = CONTRAST_TARGETS[look.contrast].text;
      for (const hex of bases) {
        const pal = derivePalette(hex, look);
        for (const mode of ["light", "dark"] as const) {
          const v = pal[mode];
          for (const stop of stops) {
            const ratio = contrast(rgbOf(v["--cover-ink"]), rgbOf(v[stop]));
            if (ratio < target - 0.05) failures.push(`${hex} ${lookName(look)} ${mode} ${stop} ${ratio.toFixed(2)} < ${target}`);
          }
        }
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
  });

  it("the high-contrast looks stay exactly as approved (default base)", () => {
    // light-high and dark-high were signed off as they are: any change to a derived token,
    // added or dropped, fails here. Regenerate the snapshot only on an explicit new sign-off.
    const hc = derivePalette(DEFAULT_BASE, { variant: "standard", contrast: "high" });
    expect({ light: hc.light, dark: hc.dark }).toEqual(HIGH_CONTRAST_SNAPSHOT);
  });

  it("high contrast promises AAA, soft never falls under AA", () => {
    // With the 0.05 the matrix allows for rounding, each target still lands on or over the promise.
    expect(CONTRAST_TARGETS.high.text - 0.05).toBeGreaterThanOrEqual(7);
    expect(CONTRAST_TARGETS.high.muted - 0.05).toBeGreaterThanOrEqual(7);
    expect(CONTRAST_TARGETS.high.ui - 0.05).toBeGreaterThanOrEqual(3);
    expect(CONTRAST_TARGETS.normal.text - 0.05).toBeGreaterThanOrEqual(4.5);
    expect(CONTRAST_TARGETS.normal.ui - 0.05).toBeGreaterThanOrEqual(3);
  });

  it("every look stays tone-on-tone and pastel (state colours keep their own hues)", () => {
    const drift = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
    const chroma = (t: string) => rgbToOklch(rgbOf(t)).c;
    const status = new Set<string>(STATUS_TOKENS);
    for (const hex of [...THEME_PRESETS.map(p => p.hex), ...randomColours(40)]) {
      const base = rgbToOklch(parseHex(hex)!);
      for (const look of LOOKS) {
        const pal = derivePalette(hex, look);
        for (const vars of [pal.light, pal.dark]) {
          expect(chroma(vars["--primary"]), `${hex} ${lookName(look)} fill`).toBeLessThanOrEqual(PASTEL_FILL_C + 0.012);
          if (base.c < 0.04) continue;
          for (const [k, v] of Object.entries(vars)) {
            if (status.has(k)) continue;
            const col = rgbToOklch(rgbOf(v));
            if (col.c < 0.03) continue;
            expect(drift(col.h, base.h), `${hex} ${lookName(look)} ${k}`).toBeLessThanOrEqual(MAX_HUE_DRIFT + 4);
          }
        }
      }
    }
  });

  it("soft surfaces are parchment in light and warm umber charcoal in dark", () => {
    const { light, dark } = derivePalette("#808080", { variant: "soft", contrast: "normal" });
    const card = (t: string) => rgbToOklch(rgbOf(t));
    expect(card(light["--card"]).h).toBeGreaterThan(60);
    expect(card(light["--card"]).h).toBeLessThan(100);
    expect(card(dark["--card"]).h).toBeGreaterThan(35);
    expect(card(dark["--card"]).h).toBeLessThan(75);
  });

  it("dark soft is warm, quiet and calmer than standard dark, whatever the base", () => {
    // Never a blue ground: the umber leans at most 12° towards the base, so a blue base still lands warm.
    for (const hex of [DEFAULT_BASE, "#2F6DB5", "#1E9C9C", "#7B3FB5", "#3FA34D", "#808080", ...THEME_PRESETS.map(p => p.hex)]) {
      const std = derivePalette(hex).dark;
      const soft = derivePalette(hex, { variant: "soft", contrast: "normal" }).dark;
      for (const s of ["--canvas", "--card", "--popover", "--muted", "--accent"]) {
        const o = rgbToOklch(rgbOf(soft[s]));
        expect(o.h, `${hex} ${s} hue`).toBeGreaterThan(30);
        expect(o.h, `${hex} ${s} hue`).toBeLessThan(80);
        expect(o.c, `${hex} ${s} chroma`).toBeLessThan(0.02);
      }
      const ratio = (v: typeof std) => contrast(rgbOf(v["--foreground"]), rgbOf(v["--card"]));
      expect(ratio(soft), `${hex} glare`).toBeLessThan(ratio(std));
    }
  });
});

describe("chart tones: chart-focus and four lightness steps of it (every base × look × scheme)", () => {
  const bases = [...THEME_PRESETS.map(p => p.hex), ...EXTREMES, ...randomColours(40)];
  const CVDS = ["protan", "deutan", "tritan"] as const;
  const TONES = ["--chart-focus", ...CHART_TONE_TOKENS];
  const drift = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
  /**
   * OKLab ×100. A monochrome scale is told apart by lightness alone, so any two tones (any two may touch:
   * a type with no hours that day leaves its neighbours side by side) must clear the colour-blind floor,
   * 6, which one lightness step (0.08) gives. The old normal-vision floor (10, for series one or two
   * slots apart) was there to ask more of hue differences than of lightness; in one hue normal vision
   * sees the same distance as a dichromat, so the one floor stands for both.
   */
  const MIN_DE = 6;
  for (const look of LOOKS) {
    it(`${lookName(look)}: one hue and chroma, any two a lightness step apart, clear of Other, inside the band`, () => {
      const failures: string[] = [];
      for (const hex of bases) {
        const pal = derivePalette(hex, look);
        for (const mode of ["light", "dark"] as const) {
          const v = pal[mode];
          const at = (what: string) => `${hex} ${mode} ${what}`;
          const cols = TONES.map(k => rgbOf(v[k]));
          const ok = cols.map(c => rgbToOklch(c));
          const [focus] = ok;
          ok.slice(1).forEach((o, i) => {
            const name = CHART_TONE_TOKENS[i];
            if (focus.c > 0.02 && drift(o.h, focus.h) > 6) failures.push(at(`${name} hue ${o.h.toFixed(1)} vs ${focus.h.toFixed(1)}`));
            if (o.c > focus.c + 0.01) failures.push(at(`${name} chroma ${o.c.toFixed(3)} above chart-focus`));
            if (o.l < CHART_TONE_BAND[0] - 0.006 || o.l > CHART_TONE_BAND[1] + 0.006) failures.push(at(`${name} L ${o.l.toFixed(3)}`));
          });
          for (let i = 0; i < cols.length; i++) {
            for (let j = i + 1; j < cols.length; j++) {
              const dl = Math.abs(ok[i].l - ok[j].l);
              if (dl < CHART_TONE_STEP_L - 0.005) failures.push(at(`${TONES[i]}/${TONES[j]} ΔL ${dl.toFixed(3)}`));
              for (const cvd of [...CVDS, undefined]) {
                const d = deltaE(cols[i], cols[j], cvd);
                if (d < MIN_DE) failures.push(at(`${cvd ?? "normal"} ${TONES[i]}/${TONES[j]} ΔE ${d.toFixed(1)}`));
              }
            }
          }
          // Other (chart-other) never passes for a tone after chart-focus.
          const other = rgbOf(v["--chart-other"]);
          cols.slice(1).forEach((col, i) => {
            const cvd = Math.min(...CVDS.map(x => deltaE(other, col, x)));
            const normal = deltaE(other, col);
            if (cvd < MIN_DE || normal < 10) failures.push(at(`chart-other vs ${CHART_TONE_TOKENS[i]} ΔE ${cvd.toFixed(1)}/${normal.toFixed(1)}`));
          });
        }
      }
      expect(failures.slice(0, 20)).toEqual([]);
    });
  }

  it("in light, chart-focus is the palest and the tones step deeper (pastel first)", () => {
    const ls = TONES.map(k => rgbToOklch(rgbOf(derivePalette(DEFAULT_BASE).light[k])).l);
    expect(Math.max(...ls)).toBe(ls[0]);
  });
  // High contrast promises 3:1 for data bars (CONTRAST_TARGETS.high.ui): every tone it uses (chart-focus and the
  // first HIGH_CONTRAST_SERIES - 1 tones; the series past them are Other there), not only chart-focus.
  const USED_IN_HIGH = CHART_TONE_TOKENS.slice(0, HIGH_CONTRAST_SERIES - 1);
  const TONE_GROUNDS = ["--card", "--canvas", "--muted"];
  for (const look of LOOKS.filter(l => l.contrast === "high")) {
    it(`${lookName(look)}: every tone in use stands out of the card, the canvas and the muted ground`, () => {
      const target = CONTRAST_TARGETS.high.ui;
      const failures: string[] = [];
      const lowest: Record<string, number> = {};
      for (const hex of bases) {
        const pal = derivePalette(hex, look);
        for (const mode of ["light", "dark"] as const) {
          const v = pal[mode];
          for (const tone of USED_IN_HIGH) {
            for (const ground of TONE_GROUNDS) {
              const ratio = contrast(rgbOf(v[tone]), rgbOf(v[ground]));
              const key = `${mode} ${hex === DEFAULT_BASE ? "default" : "any"}`;
              lowest[key] = Math.min(lowest[key] ?? Infinity, ratio);
              if (hex === DEFAULT_BASE) lowest[`${mode} default ${tone}`] = Math.min(lowest[`${mode} default ${tone}`] ?? Infinity, ratio);
              if (ratio < target - 0.05) failures.push(`${hex} ${mode} ${tone} on ${ground} ${ratio.toFixed(2)} < ${target}`);
            }
          }
        }
      }
      console.log(`chart tone contrast, ${lookName(look)}:`, Object.entries(lowest).map(([k, r]) => `${k} ${r.toFixed(2)}`).join(" | "));
      expect(failures.slice(0, 20)).toEqual([]);
    });
  }

  it("the normal looks' tones are untouched by the high-contrast solve", () => {
    // FNV-1a of every normal look's tones for the presets: a change here is a change of colours users see.
    let hash = 0x811c9dc5;
    for (const look of LOOKS.filter(l => l.contrast === "normal"))
      for (const { hex } of THEME_PRESETS)
        for (const mode of ["light", "dark"] as const)
          for (const ch of TONES.map(k => derivePalette(hex, look)[mode][k]).join(";") + "|")
            hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    expect(hash.toString(16)).toBe("a82d9655");
  });
});

describe("static fallback tokens", () => {
  it("the browser bar and the PWA splash use the default canvas (light and dark)", async () => {
    const { readFileSync } = await import("node:fs");
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
    const p = derivePalette(DEFAULT_BASE);
    const light = toHex(rgbOf(p.light["--canvas"]));
    const dark = toHex(rgbOf(p.dark["--canvas"]));
    const html = read("../../../index.html");
    expect(html).toContain(`<meta name="theme-color" content="${light}" media="(prefers-color-scheme: light)" />`);
    expect(html).toContain(`<meta name="theme-color" content="${dark}" media="(prefers-color-scheme: dark)" />`);
    const manifest = JSON.parse(read("../../../public/manifest.webmanifest")) as { background_color: string; theme_color: string };
    expect([manifest.background_color, manifest.theme_color]).toEqual([light, light]);
  });

  it("index.css defaults equal the derived default palette (no flash on first load)", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(
      new URL("../../index.css", import.meta.url),
      "utf8"
    );
    const block = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      return css.slice(start, css.indexOf("\n  }\n", start));
    };
    const p = derivePalette(DEFAULT_BASE);
    const hc = derivePalette(DEFAULT_BASE, { variant: "standard", contrast: "high" });
    for (const [sel, vars] of [
      [":root", p.light],
      [".dark", p.dark],
      [':root[data-contrast="high"]', hc.light],
      ['.dark[data-contrast="high"]', hc.dark],
    ] as const) {
      const text = block(sel);
      for (const [k, v] of Object.entries(vars)) {
        expect(text, `${sel} ${k}`).toContain(`${k}: ${v};`);
      }
    }
  });
  it("the focus ring stands out at 3:1 on cards, the canvas and popovers, in every preset and extreme, light and dark", () => {
    const surfaces = ["--card", "--canvas", "--popover", "--background"];
    for (const base of [...THEME_PRESETS.map(p => p.hex), ...EXTREMES, DEFAULT_BASE]) {
      const pal = derivePalette(base);
      for (const mode of ["light", "dark"] as const) {
        const ring = rgbOf(pal[mode]["--ring"]);
        for (const sfc of surfaces) {
          if (!pal[mode][sfc]) continue;
          const bg = rgbOf(pal[mode][sfc]);
          expect(contrast(ring, bg), `${base} ${mode} ring on ${sfc}`).toBeGreaterThanOrEqual(3);
          // The ring at 40% (what the app used): mixed into the surface, it fell under 3:1.
          const mixed = { r: ring.r * 0.4 + bg.r * 0.6, g: ring.g * 0.4 + bg.g * 0.6, b: ring.b * 0.4 + bg.b * 0.6 };
          if (base === DEFAULT_BASE && mode === "light" && sfc === "--card") expect(contrast(mixed, bg)).toBeLessThan(3);
        }
      }
    }
  });
});
