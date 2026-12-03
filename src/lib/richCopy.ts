// What a selection inside a tracker's text puts on the clipboard: HTML and plain text with
// every link's real address. A link to a domain not allowed yet is drawn as a button that
// asks before opening (ExternalLink), so the browser's own copy would drop its address.
import { safeExternalUrl } from "@contracts/links";

/** The part of a DOM node the copy reads: real nodes fit it, and so does a plain object. */
export type CopyNode = {
  nodeType: number;
  nodeName: string;
  textContent: string | null;
  childNodes: ArrayLike<CopyNode>;
  getAttribute?: (name: string) => string | null;
};

type Copied = { html: string; text: string };

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
/** Kept as they are; any other element gives only its content. */
const KEEP = new Set(["p", "strong", "b", "em", "i", "s", "del", "code", "pre", "ul", "ol", "li", "blockquote", "table", "tbody", "thead", "tr", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"]);
const PARAGRAPH = new Set(["p", "pre", "blockquote", "ul", "ol", "table", "div", "h1", "h2", "h3", "h4", "h5", "h6"]);
const LINE = new Set(["li", "tr"]);

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A link's address, absolute on `base`; null when it isn't one to hand on (another scheme). */
function address(raw: string, base: string): string | null {
  try {
    return safeExternalUrl(new URL(raw, base).href)?.href ?? null;
  } catch {
    return null;
  }
}

function walk(nodes: ArrayLike<CopyNode>, base: string): Copied {
  let html = "";
  let text = "";
  for (const n of Array.from(nodes)) {
    const c = one(n, base);
    html += c.html;
    text += c.text;
  }
  return { html, text };
}

function one(n: CopyNode, base: string): Copied {
  if (n.nodeType === TEXT_NODE) {
    const v = n.textContent ?? "";
    return { html: escapeHtml(v), text: v };
  }
  if (n.nodeType !== ELEMENT_NODE) return walk(n.childNodes, base);
  const tag = n.nodeName.toLowerCase();
  const attr = (name: string) => n.getAttribute?.(name) ?? null;
  // Icons and decorations say nothing in the copied text.
  if (tag === "svg" || tag === "img" || attr("aria-hidden") === "true") return { html: "", text: "" };
  if (tag === "br") return { html: "<br>", text: "\n" };
  if (tag === "hr") return { html: "<hr>", text: "\n\n" };
  const inner = walk(n.childNodes, base);
  const raw = tag === "a" ? attr("href") : attr("data-href");
  const url = raw ? address(raw, base) : null;
  if (url) {
    const label = inner.text.trim();
    return {
      html: `<a href="${escapeHtml(url)}">${label ? inner.html : escapeHtml(url)}</a>`,
      text: !label || label === url ? url : `${inner.text} (${url})`,
    };
  }
  const html = KEEP.has(tag) ? `<${tag}>${inner.html}</${tag}>` : inner.html;
  const text = PARAGRAPH.has(tag) ? `${inner.text}\n\n` : LINE.has(tag) ? `${inner.text}\n` : tag === "td" || tag === "th" ? `${inner.text}\t` : inner.text;
  return { html, text };
}

/**
 * The selected nodes (a range's cloned contents) as HTML and plain text, every link with its
 * address: in the HTML as a link, in the text after its label. `link` is the link the whole
 * selection sits inside (part of one label selected), if any.
 */
export function copiedSelection(nodes: ArrayLike<CopyNode>, base: string, link?: CopyNode | null): Copied {
  const copied = link ? one({ nodeType: ELEMENT_NODE, nodeName: link.nodeName, textContent: null, childNodes: nodes, getAttribute: (name) => link.getAttribute?.(name) ?? null }, base) : walk(nodes, base);
  return { html: copied.html, text: copied.text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() };
}
