// Writes the site's pages as static HTML into site/.gen, for vite.site.config.ts to build into
// dist-pages (with the demo beside it). Run with: tsx site/build.tsx
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { fromMarkdown } from "@contracts/richtextMarkdown";
import type { Block, RichDoc } from "@contracts/richtext";
import { plainText } from "@contracts/richtext";
import { BASE, ORIGIN, REPO, Shell, to, type Page } from "./layout";
import { RichDocView, type Links } from "./richdoc";
import { blogIndex, claude, compare, docsIndex, features, home, shortcutsPage, type DocLink } from "./pages";
import { featurePages } from "./features";

const ROOT = path.resolve(import.meta.dirname, "..");
const GEN = path.join(ROOT, "site/.gen");

/** The only Markdown the site publishes, by its place in the repository: nothing else is read. */
const PUBLISHED: { file: string; path: string; about: string; blog?: boolean }[] = [
  { file: "docs/self-hosting.md", path: "docs/self-hosting/", about: "Install and run inkledger with Docker: configuration, updates, backups, security." },
  { file: "docs/https.md", path: "docs/https/", about: "Serve inkledger over HTTPS on your network." },
  { file: "docs/native.md", path: "docs/native/", about: "The desktop and mobile apps, and linking Claude Code." },
  { file: "api/providers/CATALOG.md", path: "docs/trackers/", about: "Every tracker and time tracker, what inkledger reads and writes on each." },
  { file: "docs/offline-worklog-replay.md", path: "blog/offline-worklog-replay/", about: "Replaying worklogs after a timeout without writing them twice.", blog: true },
];

/** A link in a published file: to another published file on the site, else to the repository on GitHub. */
function linksFrom(file: string): Links {
  return {
    href(url) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("#")) return url;
      const [target = "", hash] = url.split("#");
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));
      const page = PUBLISHED.find((p) => p.file === resolved);
      if (page) return to(page.path) + (hash ? "#" + hash : "");
      return `${REPO}/blob/main/${resolved}${hash ? "#" + hash : ""}`;
    },
  };
}

/** The file's title (its first heading) apart from its body. */
function titled(doc: RichDoc): { title: string; doc: RichDoc } {
  const first = doc.blocks[0];
  if (first?.t !== "h") return { title: "", doc };
  return { title: plainText({ v: 1, blocks: [first] }), doc: { v: 1, blocks: doc.blocks.slice(1) } };
}

const markdownPage = (p: (typeof PUBLISHED)[number]): Page => {
  const { title, doc } = titled(fromMarkdown(readFileSync(path.join(ROOT, p.file), "utf8"), "gfm"));
  return {
    path: p.path,
    title,
    description: p.about,
    body: (
      <article className="site-row narrow">
        <h1>{title}</h1>
        <RichDocView doc={doc} links={linksFrom(p.file)} />
        <p className="more">
          <a href={`${REPO}/blob/main/${p.file}`}>This page on GitHub</a>
        </p>
      </article>
    ),
  };
};

/** The changelog's released versions (what is not released yet stays in the repository). */
function changelog(): Page {
  const doc = fromMarkdown(readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8"), "gfm");
  const blocks: Block[] = [];
  let released = false;
  for (const b of doc.blocks.slice(1)) {
    if (b.t === "h" && b.level === 2) released = !/unreleased/i.test(plainText({ v: 1, blocks: [b] }));
    if (released) blocks.push(b);
  }
  return {
    path: "changelog/",
    title: "Changelog",
    description: "What changed in each inkledger release.",
    body: (
      <article className="site-row narrow">
        <h1>Changelog</h1>
        <RichDocView doc={{ v: 1, blocks }} links={linksFrom("CHANGELOG.md")} />
      </article>
    ),
  };
}

const docs: DocLink[] = PUBLISHED.filter((p) => !p.blog).map((p) => ({ path: p.path, title: titled(fromMarkdown(readFileSync(path.join(ROOT, p.file), "utf8"), "gfm")).title, about: p.about }));
const posts: DocLink[] = PUBLISHED.filter((p) => p.blog).map((p) => ({ path: p.path, title: titled(fromMarkdown(readFileSync(path.join(ROOT, p.file), "utf8"), "gfm")).title, about: p.about }));

const pages: Page[] = [home, features, claude, compare, docsIndex(docs), blogIndex(posts), shortcutsPage(), changelog(), ...PUBLISHED.map(markdownPage)];

pages.push(...featurePages);

rmSync(GEN, { recursive: true, force: true });
for (const page of pages) {
  const dir = path.join(GEN, page.path);
  mkdirSync(dir, { recursive: true });
  const css = path.relative(dir, path.join(ROOT, "site/site.css"));
  const html = "<!doctype html>" + renderToStaticMarkup(<Shell page={page} css={css} current={to(page.path)} />);
  writeFileSync(path.join(dir, "index.html"), html);
}

// The public files: the pictures the pages show, the mark, and the sitemap.
const media = path.join(GEN, "public/media");
mkdirSync(media, { recursive: true });
// Every screenshot (docs/media/SHOTLIST.md) and the social preview.
for (const f of readdirSync(path.join(ROOT, "docs/media")).filter((name) => name.endsWith(".webp") || name === "dashboard.png")) copyFileSync(path.join(ROOT, "docs/media", f), path.join(media, f));
copyFileSync(path.join(ROOT, "docs/brand/logo-light.svg"), path.join(media, "logo.svg"));
copyFileSync(path.join(ROOT, "public/favicon.svg"), path.join(GEN, "public/favicon.svg"));
const urls = pages.map((p) => `  <url><loc>${ORIGIN}${BASE}${p.path}</loc></url>`).join("\n");
writeFileSync(path.join(GEN, "public/sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
console.log(`site: ${pages.length} pages in ${path.relative(ROOT, GEN)}`);
