// The code the page loads first, from `pnpm build`'s index.html: the entry script and the chunks it
// preloads, and its stylesheets when asked. A tag's attributes may come in any order.
import { readFileSync } from "node:fs";
import path from "node:path";

const assetsOf = (html, tag, attr, value) =>
  [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>`, "g"))]
    .map((m) => m[0])
    .filter((t) => new RegExp(`\\b${attr}="${value}"`).test(t))
    .flatMap((t) => /\b(?:src|href)="\/assets\/([^"]+)"/.exec(t)?.[1] ?? []);

/** The entry chunk and the files of the first load (in `dir`/assets), in the page's order. */
export function firstLoad(dir, { css }) {
  const html = readFileSync(path.join(dir, "index.html"), "utf8");
  const entry = assetsOf(html, "script", "type", "module")[0];
  if (!entry) throw new Error(`no entry script in ${path.join(dir, "index.html")} (run \`pnpm build\` first)`);
  const files = [entry, ...assetsOf(html, "link", "rel", "modulepreload"), ...(css ? assetsOf(html, "link", "rel", "stylesheet") : [])];
  return { entry, files };
}
