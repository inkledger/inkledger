// The docs published on the site, drawn from the same rich-text tree as the app's RichText
// (contracts/richtext.ts) but as static HTML: headings with ids for anchors, links to files the
// site does not publish sent to the repository on GitHub, images by address only.
import type { ReactNode } from "react";
import type { Block, Inline, RichDoc } from "@contracts/richtext";
import { plainText } from "@contracts/richtext";

export interface Links {
  /** A link as written in the Markdown, made into the address the site uses. */
  href(url: string): string;
}

/** GitHub's heading anchors: lower case, punctuation dropped, spaces as dashes. */
export const anchorOf = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");

function inline(xs: Inline[], links: Links): ReactNode[] {
  return xs.map((x, i) => {
    switch (x.t) {
      case "text":
        return x.v;
      case "strong":
        return <strong key={i}>{inline(x.c, links)}</strong>;
      case "em":
        return <em key={i}>{inline(x.c, links)}</em>;
      case "strike":
        return <s key={i}>{inline(x.c, links)}</s>;
      case "code":
        return <code key={i}>{x.v}</code>;
      case "link":
        return (
          <a key={i} href={links.href(x.url)}>
            {inline(x.c, links)}
          </a>
        );
      case "mention":
        return "@" + x.name;
      case "emoji":
        return x.v;
      case "attachment":
        return x.name;
      case "br":
        return <br key={i} />;
    }
  });
}

function block(b: Block, i: number, links: Links): ReactNode {
  switch (b.t) {
    case "p":
      return <p key={i}>{inline(b.c, links)}</p>;
    case "h": {
      const Tag = (["h2", "h2", "h3", "h4", "h5", "h6"] as const)[b.level - 1];
      return (
        <Tag key={i} id={anchorOf(plainText({ v: 1, blocks: [b] }))}>
          {inline(b.c, links)}
        </Tag>
      );
    }
    case "code":
      return (
        <pre key={i}>
          <code>{b.v}</code>
        </pre>
      );
    case "list": {
      const items = b.items.map((it, j) => (
        <li key={j}>
          {it.checked === null ? null : <input type="checkbox" checked={it.checked} disabled readOnly aria-label={it.checked ? "Done" : "To do"} />}
          {it.c.map((c, k) => block(c, k, links))}
        </li>
      ));
      return b.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
    }
    case "quote":
      return <blockquote key={i}>{b.c.map((c, k) => block(c, k, links))}</blockquote>;
    case "table":
      return (
        <div key={i} className="doc-table">
          <table>
            {b.header && b.rows[0] ? (
              <thead>
                <tr>
                  {b.rows[0].map((c, j) => (
                    <th key={j}>{inline(c, links)}</th>
                  ))}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {(b.header ? b.rows.slice(1) : b.rows).map((r, j) => (
                <tr key={j}>
                  {r.map((c, k) => (
                    <td key={k}>{inline(c, links)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "hr":
      return <hr key={i} />;
    case "image":
      return b.url ? <img key={i} src={links.href(b.url)} alt={b.alt ?? ""} loading="lazy" /> : null;
    case "panel":
      return (
        <aside key={i} className="doc-panel">
          {b.c.map((c, k) => block(c, k, links))}
        </aside>
      );
  }
}

export function RichDocView({ doc, links }: { doc: RichDoc; links: Links }) {
  return <div className="doc">{doc.blocks.map((b, i) => block(b, i, links))}</div>;
}
