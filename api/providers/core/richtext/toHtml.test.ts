// The Markdown writers built on toHtml.ts: one text through each, as each service gets it.
import { describe, expect, it } from "vitest";
import { toAsanaHtml } from "../../asana/adapter";
import { toBasecampHtml } from "../../basecamp/adapter";
import { toClickUpText } from "../../clickup/adapter";
import { toMondayHtml } from "../../monday/adapter";
import { toWrikeHtml } from "../../wrike/adapter";
import { htmlParagraphs, inlineHtml, linesToHtml, markdownWarnings } from "./toHtml";

const MIXED = "mixed **all** _the_ `things` [x](https://x.y) ![i](https://i.j/k.png)\n\n# head\n> q\n- l\n1. n\n```\nc\n```\n| t |";

describe("Markdown out as each service's HTML", () => {
  it("keeps each service's tags and block layout", () => {
    expect(toAsanaHtml(MIXED).html).toBe(
      '<body>mixed <strong>all</strong> <em>the</em> <code>things</code> <a href="https://x.y">x</a> <a href="https://i.j/k.png">i</a>\n\nhead\nq<ul><li>l</li></ul><ol><li>n</li></ol>c\n| t |</body>',
    );
    expect(toWrikeHtml(MIXED).html).toBe(
      'mixed <b>all</b> <i>the</i> <code>things</code> <a href="https://x.y">x</a> <a href="https://i.j/k.png">i</a><br /><br />head<br />q<ul><li>l</li></ul><ol><li>n</li></ol>c<br />| t |',
    );
    expect(toBasecampHtml(MIXED).html).toBe(
      '<div>mixed <strong>all</strong> <em>the</em> things <a href="https://x.y">x</a> <a href="https://i.j/k.png">i</a></div><h1>head</h1><blockquote><div>q</div></blockquote><ul><li>l</li></ul><ol><li>n</li></ol><pre>c</pre><div>| t |</div>',
    );
    expect(toMondayHtml(MIXED).html).toBe('<p>mixed <strong>all</strong> <em>the</em> things <a href="https://x.y">x</a> <a href="https://i.j/k.png">i</a></p><p>head</p><p>q</p><ul><li>l</li></ul><ol><li>n</li></ol><p>c</p><p>| t |</p>');
    expect(toAsanaHtml(MIXED).warnings.map((w) => w.feature)).toEqual(["image", "heading", "quote", "codeBlock", "table"]);
  });

  it("writes monday's updates with the shared inline marks, strike as typed, blank lines dropped", () => {
    expect(toMondayHtml("a **b** *c* `d` ~~e~~ [f](https://g.h/?a=1&b=2)\r\n\n* x **y**\n+ z\n\n```\n\n<p>\n```").html).toBe(
      '<p>a <strong>b</strong> <em>c</em> d ~~e~~ <a href="https://g.h/?a=1&amp;b=2">f</a></p><ul><li>x <strong>y</strong></li><li>z</li></ul><p></p><p>&lt;p&gt;</p>',
    );
    expect(toMondayHtml(MIXED).warnings.map((w) => w.feature)).toEqual(["image", "code", "heading", "quote", "codeBlock", "table"]);
  });

  it("writes ClickUp's plain text, each loss said once in the order met", () => {
    const { text, warnings } = toClickUpText(MIXED);
    expect(text).toBe("mixed all the things x (https://x.y) i (https://i.j/k.png)\n\nhead\n> q\n- l\n1. n\nc\n| t |");
    expect(warnings.map((w) => w.feature)).toEqual(["image", "link", "strong", "emphasis", "code", "heading", "quote", "list", "codeBlock", "table"]);
    expect(warnings[0]).toEqual({ code: "approximated", feature: "image", serverDetail: "markdown image sent to ClickUp as plain text" });
  });

  it("writes lines as a service's blocks: lists apart, fenced lines as text", () => {
    const lost: string[] = [];
    const o = { inline: (t: string) => `i(${t})`, block: (h: string) => `[${h}]`, approximate: (f: string) => void lost.push(f) };
    expect(linesToHtml("# a\n\n- b\n1. c\n~~~\n- <d>\n~~~", o)).toEqual(["[i(a)]", "[i()]", "<ul><li>i(b)</li></ul>", "<ol><li>i(c)</li></ol>", "[- &lt;d&gt;]"]);
    expect(linesToHtml("a\n \nb", { ...o, skipBlank: true })).toEqual(["[i(a)]", "[i(b)]"]);
    expect(lost).toEqual(["heading", "codeBlock", "codeBlock"]);
  });

  it("says an image once and keeps it as a link where images are noted (Basecamp)", () => {
    expect(toBasecampHtml("![alt](https://img.example/a.png) ![m](mailto:x@y.z) ![](http://x.y/z.png)")).toEqual({
      html: '<div><a href="https://img.example/a.png">alt</a> !<a href="mailto:x@y.z">m</a> <a href="http://x.y/z.png">http://x.y/z.png</a></div>',
      warnings: [{ code: "approximated", feature: "image" }],
    });
  });

  it("names what plain text loses, of all features or some", () => {
    expect(markdownWarnings(MIXED, "Jira as plain text").map((w) => w.feature)).toEqual(["strong", "code", "codeBlock", "link", "heading", "list", "quote", "table", "image"]);
    expect(markdownWarnings(MIXED, "Notion as text", ["codeBlock", "heading", "list", "quote", "table", "image"]).map((w) => w.feature)).toEqual(["codeBlock", "heading", "list", "quote", "table", "image"]);
    expect(markdownWarnings("**b**", "Plane as plain paragraphs")).toEqual([{ code: "approximated", feature: "strong", serverDetail: "markdown strong sent to Plane as plain paragraphs" }]);
  });

  it("writes plain paragraphs, empty ones kept or not", () => {
    expect(htmlParagraphs("one\n\n\n\ntwo\n", "div", true)).toBe("<div>one</div><div>two</div>");
    expect(htmlParagraphs("", "div", true)).toBe("<div></div>");
    expect(htmlParagraphs("", "p", false)).toBe("");
    expect(htmlParagraphs("a & b\nc", "p", false)).toBe("<p>a &amp; b<br>c</p>");
  });

  it("marks never reach inside a link's address: underscores, stars and tildes in a URL stay as written", () => {
    const tags = { strong: "b", em: "i", strike: "s" };
    expect(inlineHtml("[docs](https://x.io/__init__) and **b**", tags)).toBe('<a href="https://x.io/__init__">docs</a> and <b>b</b>');
    expect(inlineHtml("[a](https://x.y/a_b_) [c](https://x.y/**d**) [e](https://x.y/~~f~~)", tags)).toBe('<a href="https://x.y/a_b_">a</a> <a href="https://x.y/**d**">c</a> <a href="https://x.y/~~f~~">e</a>');
    // A link with no label shows its address, as written too; a label's own marks still apply.
    expect(inlineHtml("[](https://x.io/_a_) [**x**](https://a.b/c)", tags)).toBe('<a href="https://x.io/_a_">https://x.io/_a_</a> <a href="https://a.b/c"><b>x</b></a>');
    expect(toBasecampHtml("![p](https://img.example/a_b_.png)").html).toBe('<div><a href="https://img.example/a_b_.png">p</a></div>');
  });
});
