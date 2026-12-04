// An issue as an agent gets it, pasted by hand (docs/work/ideas/issue-copy.md R-6.1, R-6.10):
// a header, the description, the comments, every attachment as a link through this app.
import { escapeMd, toMarkdown, type Block, type RichDoc } from "./richtext";
import { dayKey, hhmm } from "./time";

/**
 * Text from elsewhere (an issue as copied) as one fenced block inside a prompt: the fence is
 * longer than any run of backticks in it, so no line of it can close the block and pass for
 * the prompt's own words (a heading, an instruction).
 */
export function dataBlock(text: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}markdown\n${text.trimEnd()}\n${fence}`;
}

/** The lives a copied link may be given, in minutes (the server allows 5–1440). */
export const AGENT_LINK_MINUTES = [15, 60, 240, 1440] as const;

export type IssueCopyHeader = { key: string; title: string; url: string; status: string; type: string | null };
export type IssueCopyAttachment = { name: string; url: string };
/** A comment as copied; `created` epoch ms, null when the tracker didn't say. */
export type IssueCopyComment = { author: string; created: number | null; doc: RichDoc };

/** Each comment, oldest first; "unavailable" when the tracker couldn't give them now. */
export type IssueCopyComments = readonly IssueCopyComment[] | "unavailable";

/**
 * The tracker's headings set under the copy's own section at level `parent`: an issue's
 * H1 never stands above the copy's structure (clamped at 6, Markdown's deepest).
 */
function underHeading(doc: RichDoc, parent: number): RichDoc {
  const shift = (b: Block): Block =>
    b.t === "h"
      ? { ...b, level: Math.min(6, b.level + parent) as 1 | 2 | 3 | 4 | 5 | 6 }
      : b.t === "quote" || b.t === "panel"
        ? { ...b, c: b.c.map(shift) }
        : b.t === "list"
          ? { ...b, items: b.items.map((i) => ({ ...i, c: i.c.map(shift) })) }
          : b;
  return { ...doc, blocks: doc.blocks.map(shift) };
}

/**
 * The Markdown copied for an agent; attachments named twice are listed once.
 * `depth` is its title's heading level (deeper when it sits inside another prompt).
 */
export function issueMarkdown(
  issue: IssueCopyHeader,
  doc: RichDoc,
  attachments: readonly IssueCopyAttachment[],
  depth = 1,
  comments: IssueCopyComments = [],
): string {
  const h = (level: number) => "#".repeat(Math.min(6, level));
  const byName = new Map<string, string>();
  for (const a of attachments) if (!byName.has(a.name)) byName.set(a.name, a.url);
  // An attachment copied by name only (no link: a model's prompt) is named, never linked.
  const link = (name: string) => byName.get(name) || null;
  const description = toMarkdown(underHeading(doc, depth + 1), link);
  const facts = [`- Tracker: ${issue.url}`, `- Status: ${issue.status}`, ...(issue.type ? [`- Type: ${issue.type}`] : [])];
  const parts = [`${h(depth)} ${issue.key}: ${escapeMd(issue.title)}`, facts.join("\n"), `${h(depth + 1)} Description`, description || "(no description)"];
  if (comments === "unavailable") parts.push(`${h(depth + 1)} Comments`, "(comments unavailable)");
  else if (comments.length > 0) {
    parts.push(`${h(depth + 1)} Comments`);
    for (const c of comments) {
      const when = c.created !== null ? ` · ${dayKey(new Date(c.created))} ${hhmm(new Date(c.created))}` : "";
      parts.push(`${h(depth + 2)} ${escapeMd(c.author)}${when}`, toMarkdown(underHeading(c.doc, depth + 2), link) || "(empty)");
    }
  }
  if (byName.size > 0) parts.push(`${h(depth + 1)} Attachments`, [...byName].map(([name, url]) => (url ? `- [${escapeMd(name)}](${url})` : `- ${escapeMd(name)}`)).join("\n"));
  return `${parts.join("\n\n")}\n`;
}
