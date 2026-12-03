import { describe, expect, it } from "vitest";
import { copiedSelection, type CopyNode } from "./richCopy";

// Plain objects shaped like the DOM nodes a selection's cloned contents give (no DOM in these tests).
const text = (v: string): CopyNode => ({ nodeType: 3, nodeName: "#text", textContent: v, childNodes: [] });
const el = (tag: string, attrs: Record<string, string>, ...kids: CopyNode[]): CopyNode => ({
  nodeType: 1,
  nodeName: tag.toUpperCase(),
  textContent: null,
  childNodes: kids,
  getAttribute: (name) => attrs[name] ?? null,
});
const icon = el("svg", { "aria-hidden": "true" });
/** A link that asks before opening, as ExternalLink draws it. */
const locked = (url: string, label: string) => el("button", { type: "button", "data-href": url }, icon, el("span", {}, text(label)));
const BASE = "https://app.example.com/issues/ABC-1";

describe("copying a selection of a tracker's text", () => {
  it("every link keeps its address, allowed or asking first", () => {
    const p = el("p", {}, text("See "), el("a", { href: "https://tracker.example.com/browse/ABC-1" }, text("ticket")), text(", "), locked("https://docs.example.org/spec", "spec"), text(" and "), locked("https://ci.example.net/build/42", "https://ci.example.net/build/42"), text("."));
    const c = copiedSelection([p], BASE);
    expect(c.html).toBe(
      '<p>See <a href="https://tracker.example.com/browse/ABC-1">ticket</a>, <a href="https://docs.example.org/spec">spec</a> and <a href="https://ci.example.net/build/42">https://ci.example.net/build/42</a>.</p>',
    );
    expect(c.text).toBe("See ticket (https://tracker.example.com/browse/ABC-1), spec (https://docs.example.org/spec) and https://ci.example.net/build/42.");
  });

  it("part of one label: still a link to where it leads", () => {
    const c = copiedSelection([text("pe")], BASE, locked("https://docs.example.org/spec", "spec"));
    expect(c).toEqual({ html: '<a href="https://docs.example.org/spec">pe</a>', text: "pe (https://docs.example.org/spec)" });
  });

  it("in-app links absolute, other schemes as text, markup escaped, blocks kept", () => {
    const c = copiedSelection(
      [el("p", {}, el("a", { href: "/issues/ABC-2" }, text("next"))), el("ul", {}, el("li", {}, el("div", {}, el("p", {}, el("strong", {}, text("a<b"))))), el("li", {}, el("div", {}, el("p", {}, el("a", { href: "javascript:alert(1)" }, text("x"))))))],
      BASE,
    );
    expect(c.html).toBe('<p><a href="https://app.example.com/issues/ABC-2">next</a></p><ul><li><p><strong>a&lt;b</strong></p></li><li><p>x</p></li></ul>');
    expect(c.text).toBe("next (https://app.example.com/issues/ABC-2)\n\na<b\n\nx");
  });
});
