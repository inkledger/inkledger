import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fromJiraWiki } from "../../../api/providers/core/richtext/wiki";
import { RichText } from "./RichText";

// Only the tracker's own site is allowed (as with a fresh Jira connection and no domains added).
vi.mock("@/hooks/useAllowedLinks", () => ({
  useAllowedLinks: () => ({ isAllowed: (url: string) => new URL(url).hostname === "tracker.example.com", allow: async (h: string) => h }),
}));

// Three links in one paragraph, Jira Server wiki markup (invented sample).
const wiki = "Vedi [ticket|https://tracker.example.com/browse/ABC-1], [spec|https://docs.example.org/spec] e [log|https://ci.example.net/build/42].";
const URLS = ["https://tracker.example.com/browse/ABC-1", "https://docs.example.org/spec", "https://ci.example.net/build/42"];

describe("a description copied with its links", () => {
  it("the tree keeps all three links", () => {
    const p = fromJiraWiki(wiki).blocks[0];
    expect(p.t === "p" ? p.c.filter((x) => x.t === "link").map((x) => (x.t === "link" ? x.url : "")) : []).toEqual(URLS);
  });

  it("the drawn text carries every address for a copy: a link, or a button that asks first and says where it leads", () => {
    const html = renderToStaticMarkup(createElement(RichText, { doc: fromJiraWiki(wiki), images: new Map() }));
    const anchors = [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1]);
    const asking = [...html.matchAll(/<button [^>]*data-href="([^"]+)"/g)].map((m) => m[1]);
    // The lock stays: a domain not allowed is never drawn as a link that opens.
    expect(anchors).toEqual([URLS[0]]);
    expect(asking).toEqual(URLS.slice(1));
  });
});
