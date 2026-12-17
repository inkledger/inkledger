import { describe, expect, it } from "vitest";
import { textOfHtml } from "./copies";

/** The regexes textOfHtml replaced: same text out, on any input they finish on. */
const before = (html: string) =>
  html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .slice(0, 200 * 1024);

const corpus = [
  "<p>Hello <b>there</b></p><p>Second&nbsp;line &amp; more</p>",
  "<html><head><style>p{color:red}</style><SCRIPT>alert(1)</SCRIPT></head><body>Hi<br>you<br/>there<BR />end</body></html>",
  "a < b and c > d, <> stays, <<double>>",
  "<style>a<script>b</style>c</script>tail",
  "<script>never closed <b>bold</b> rest",
  "<scripts>x</script> and <stylesheet>y</style> z",
  "text &lt;tag&gt; &amp;amp; entities",
  "<div\nclass='x'\n>multi\nline</div>",
  "no tags at all",
  "",
  "<",
  "trailing <",
  "<a <b>c</b>",
  "İİİab<script>evil()</script>visible",
  "<x<script>s</script>>",
  "<br<script></script>>",
  "<b<br>>",
  '<img alt="<script>">visible</script>',
  "<SCRIPT>a</sCrIpT>b<STYLE>c</STYLE>d",
  "<br   \n/>x</P>y",
  "&amp;nbsp;".repeat(50) + "<p>end</p>",
];

describe("text from a mail with only HTML", () => {
  it("reads as the regexes did", () => {
    for (const html of corpus) expect(textOfHtml(html), JSON.stringify(html)).toBe(before(html));
  });

  it("a hostile mail (unclosed <script, no >) takes linear time, not minutes", () => {
    // Timed against itself, never against a budget in ms (a loaded machine is slower, not quadratic): 16x the input
    // takes about 16x the time when linear (up to ~40x here, as the input outgrows the caches), 256x when quadratic.
    // The bar sits between the two (their geometric mean). Warmed up first, best of three for each size.
    const best = (html: string) =>
      Math.min(
        ...[0, 1, 2].map(() => {
          const t0 = performance.now();
          textOfHtml(html);
          return performance.now() - t0;
        }),
      );
    for (const unit of ["<script", "<style", "<", "<script></style>"]) {
      const of = (bytes: number) => unit.repeat(Math.ceil(bytes / unit.length));
      textOfHtml(of(256 * 1024));
      const small = best(of(256 * 1024));
      const large = best(of(4 * 1024 * 1024));
      expect(large / Math.max(small, 0.5), `${unit}: ${small.toFixed(1)} ms → ${large.toFixed(1)} ms`).toBeLessThan(100);
    }
  });
});
