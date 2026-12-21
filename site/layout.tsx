// The site's frame: header, footer and the page's head (title, description, social card).
import type { ReactNode } from "react";

export const BASE = process.env.SITE_BASE ?? "/inkledger/";
export const ORIGIN = process.env.SITE_ORIGIN ?? "https://inkledger.github.io";
export const REPO = "https://github.com/inkledger/inkledger";
export const DEMO = BASE + "demo/";
export const CODESPACES = "https://codespaces.new/inkledger/inkledger?quickstart=1";

/** A page of the site under BASE ("" is the home). */
export const to = (path: string) => BASE + path;

export interface Page {
  /** Under BASE, with its trailing slash ("" for the home) */
  path: string;
  title: string;
  description: string;
  body: ReactNode;
}

const NAV = [
  { href: to("features/"), label: "Features" },
  { href: to("claude/"), label: "Claude" },
  { href: to("docs/"), label: "Docs" },
  { href: to("blog/"), label: "Blog" },
  { href: to("changelog/"), label: "Changelog" },
];

export function Shell({ page, css, current }: { page: Page; css: string; current: string }) {
  const url = ORIGIN + BASE + page.path;
  const title = page.path === "" ? page.title : `${page.title} · inkledger`;
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title}</title>
        <meta name="description" content={page.description} />
        <link rel="canonical" href={url} />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="inkledger" />
        <meta property="og:title" content={title} />
        <meta property="og:description" content={page.description} />
        <meta property="og:url" content={url} />
        <meta property="og:image" content={ORIGIN + BASE + "media/dashboard.png"} />
        <meta name="twitter:card" content="summary_large_image" />
        {/* The reader's own light or dark, before the first paint. */}
        <script>{`if (matchMedia("(prefers-color-scheme: dark)").matches) document.documentElement.classList.add("dark")`}</script>
        <link rel="stylesheet" href={css} />
      </head>
      <body className="site">
        <a className="skip" href="#main">
          Skip to content
        </a>
        <header className="site-header">
          <div className="site-row">
            <a className="brand" href={to("")}>
              <img src="/media/logo.svg" alt="" width="28" height="28" />
              <span>inkledger</span>
            </a>
            <nav aria-label="Site">
              {NAV.map((n) => (
                <a key={n.href} href={n.href} aria-current={current === n.href ? "page" : undefined}>
                  {n.label}
                </a>
              ))}
              <a href={REPO}>GitHub</a>
            </nav>
            <a className="button primary small" href={DEMO}>
              Explore the demo
            </a>
          </div>
        </header>
        <main id="main">{page.body}</main>
        <footer className="site-footer">
          <div className="site-row">
            <p>
              inkledger is open source under the <a href={REPO + "/blob/main/LICENSE"}>MIT license</a>. Not affiliated with Atlassian or Anthropic: Jira is a trademark of
              Atlassian, Claude of Anthropic.
            </p>
            <p>
              <a href={to("compare/")}>Compared</a> · <a href={to("shortcuts/")}>Shortcuts</a> · <a href={REPO}>Source</a> · <a href={REPO + "/discussions"}>Discussions</a> · <a href={REPO + "/blob/main/SECURITY.md"}>Security</a>
            </p>
          </div>
        </footer>
      </body>
    </html>
  );
}
