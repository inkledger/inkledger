// The answer, from what each repository found (docs/work/reference-code.md): one order and one page over
// all of them, paths as this reader names them, and after it what wasn't gone through. A page says that it
// is one and how to go on; an answer with nothing in it says where it looked.
import { CODE_ROOT } from "@contracts/code";
import { folderOf, type CodeCall } from "../tools";
import type { Author, Commit, Found, FoundLine, Missing, Submodule } from "./found";
import { PLACEHOLDER } from "./archive";
import { joined } from "./budget";
import type { About, Unit, UnitResult } from "./readings";
import { MB } from "./machine";
import { byFolder, MANY } from "./totals";

/** Commits of a log that says no number, and how much of what they changed: the rest is a page further (history.ts). */
export const PAGE = 1_000;
export const PAGE_CHARS = 4 * MB;
/** Past this, the end of an answer may never be seen. */
const LONG = 10_000;
/** Of each kind of thing left out, this many are named; then how many more. */
const NAMED = 20;

type Part = { unit: Unit; result: UnitResult };
type Of<K extends Found["kind"]> = { unit: Unit; found: Extract<Found, { kind: K }> };
/** `page`: that it is one, and how to go on; and what it all adds up to. */
type Answer = { body: string; empty: boolean; page: string[] };

const at = (u: Unit) => (rel: string) => `${CODE_ROOT}${u.source.folder}${rel ? `/${rel}` : ""}`;
const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
const some = (list: readonly string[]) => (list.length <= NAMED ? list.join(", ") : `${list.slice(0, NAMED).join(", ")} and ${list.length - NAMED} more`);

/** Which repository a submodule is, told only by those this reader can open. */
function whose(s: Submodule, about: About): string {
  const { remote } = s;
  const known = remote && about.linked.find((l) => l.host.toLowerCase() === remote.host && l.path.toLowerCase() === remote.path.toLowerCase());
  return `a submodule at commit ${s.commit.slice(0, 12)}: ${known ? `it is ${CODE_ROOT}${known.folder}, readable by itself (at its own version)` : "its repository is not assigned here"}`;
}

function leftOut(u: Unit, m: Missing, about: About): string[] {
  const name = at(u);
  return [
    ...(m.submodules.length ? [some(m.submodules.map((s) => `${name(s.path)} (${whose(s, about)})`))] : []),
    ...(m.links.length ? [`symbolic links, not followed: ${some(m.links.map((l) => `${name(l.path)} -> ${l.to}`))}`] : []),
    ...(m.pointers.length ? [`contents kept by Git LFS, only their pointers are here: ${some(m.pointers.map(name))}`] : []),
    ...(m.denied ? [`${many(m.denied, "file")} of ${name("")} never read here, by the rules code_sources shows`] : []),
  ];
}

/** The copies are in one encoding: said when what was looked for is written differently in another. */
function encodings(parts: readonly Of<"files">[]): string[] {
  if (parts.every((p) => p.found.notUtf8 === undefined)) return [];
  const say = "files are searched here as UTF-8, whatever they are in the repository";
  const all = parts.reduce((n, p) => n + p.found.total.files, 0);
  if (all === 0) return [`${say}: an accent is found in any of them, a byte of another encoding isn't`];
  const known = parts.flatMap((p) => p.found.notUtf8 ?? []);
  if (known.length < parts.length) return [say];
  const windows = known.reduce((n, k) => n + k.windows, 0);
  const other = known.reduce((n, k) => n + k.other, 0);
  const there = [[windows, "in Windows-1252 (Latin-1)"], [all - windows - other, "in UTF-8"], [other, "in neither (UTF-16, not text, or over 100 MB)"]] as const;
  return [`${say}. There, of these ${many(all, "file")}: ${there.flatMap(([n, what]) => (n > 0 ? [`${n} ${what}`] : [])).join(", ")}`];
}

/** How to go on, when a page isn't all. */
const pageNote = (what: string, from: number, shown: number, total: number): string[] =>
  shown === 0 && total > 0 ? [`${what}: ${total} in all, none from offset ${from}`] : from + shown < total ? [`${what} ${from + 1}-${from + shown} of ${total}: offset ${from + shown} for the next ones`] : from > 0 ? [`${what} ${from + 1}-${from + shown} of ${total}, the last ones`] : [];

const numbered = (l: FoundLine) => `${l.n}${l.match ? ":" : "-"}${l.text}`;
/** A line as it is shown: itself, or what matched in it, each on a line of its own. */
const shownAs = (l: FoundLine, numbers: boolean): string[] => (l.only?.map((text) => ({ ...l, text })) ?? [l]).map((x) => (numbers ? numbered(x) : x.text));

function contents(call: Extract<CodeCall, { tool: "grep" }>, parts: readonly Of<"files">[]): Answer {
  const { offset, head_limit, "-n": numbers } = call.args;
  const end = head_limit ? offset + head_limit : Number.POSITIVE_INFINITY;
  const [before, after] = [call.args["-B"] ?? call.args["-C"] ?? 0, call.args["-A"] ?? call.args["-C"] ?? 0];
  const out: string[] = [];
  let seen = 0;
  let shown = 0;
  for (const { unit, found } of parts) {
    const base = seen;
    for (const f of found.files) {
      const first = seen;
      seen += f.matches;
      if (seen <= offset || first >= end) continue;
      if (f.binary) {
        shown += f.matches;
        out.push(`${at(unit)(f.path)}\n(not a text file: it has a match, its lines aren't shown)`);
        continue;
      }
      const matches = f.lines.filter((l) => l.match).slice(Math.max(0, offset - first), end - first);
      shown += matches.length;
      const lines = matches.length === f.matches ? f.lines : near(f.lines, matches, before, after);
      const text = lines.flatMap((l, i) => (l.only?.length === 0 ? [] : [`${i > 0 && before + after > 0 && l.n > lines[i - 1].n + 1 ? "--\n" : ""}${shownAs(l, numbers).join("\n")}`]));
      out.push(`${at(unit)(f.path)}\n${text.join("\n")}`);
    }
    seen = base + found.total.lines;
  }
  // Of a page, which files the rest is in: the ones shown may all be alike.
  const where = shown < seen ? byFolder(parts.flatMap(({ unit, found }) => (found.paths ?? found.files.map((f) => f.path)).map(at(unit))), true) : null;
  const total = seen >= MANY ? [`${many(seen, "matching line")} in ${many(parts.reduce((n, p) => n + p.found.total.files, 0), "file")}`] : [];
  return { body: joined(out, "\n\n"), empty: seen === 0, page: [...pageNote("matching lines", offset, shown, seen), ...total, ...(where ? [where] : [])] };
}

/** The lines around the matches of a page. Both lists go up. */
function near(lines: readonly FoundLine[], matches: readonly FoundLine[], before: number, after: number): FoundLine[] {
  const kept = new Set(matches);
  let i = 0;
  return lines.filter((l) => {
    while (i < matches.length - 1 && matches[i].n + after < l.n) i++;
    return kept.has(l) || (!l.match && matches.length > 0 && l.n >= matches[i].n - before && l.n <= matches[i].n + after);
  });
}

function files(call: CodeCall, parts: readonly Of<"files">[]): Answer {
  if (call.tool === "grep" && call.args.output_mode === "content") return contents(call, parts);
  const counted = call.tool === "grep" && call.args.output_mode === "count";
  const [offset, limit] = call.tool === "glob" ? [call.args.offset, call.args.limit] : call.tool === "grep" ? [call.args.offset, call.args.head_limit] : [0, 0];
  const all = parts.flatMap(({ unit, found }) => found.files.map((f) => ({ path: at(unit)(f.path), matches: f.matches })));
  const page = all.slice(offset, limit ? offset + limit : undefined).map((f) => `${f.path}${counted ? `:${f.matches}` : ""}`);
  const lines = parts.reduce((n, p) => n + p.found.total.lines, 0);
  const total = byFolder(all.map((f) => f.path), page.length < all.length);
  return { body: joined(page, "\n"), empty: all.length === 0, page: [...pageNote("files", offset, page.length, all.length), ...(counted && all.length ? [`${many(lines, "matching line")} in ${many(all.length, "file")}`] : []), ...(total ? [total] : [])] };
}

/** Each file in the order it was asked. */
function read(call: Extract<CodeCall, { tool: "read" }>, parts: readonly Part[], about: About): UnitResult {
  const next = new Map<Unit, number>();
  let wrong = 0;
  const texts = call.args.files.flatMap(({ file_path }) => {
    const folder = folderOf(file_path);
    if (folder === null) return [`${CODE_ROOT.slice(0, -1)} (the repositories)\n${parts.map((p) => `${p.unit.source.folder}/`).sort().join("\n")}`];
    const part = parts.find((p) => p.unit.source.folder === folder || p.unit.source.aliases.includes(folder));
    if (!part) return [];
    const { found, text, error } = part.result;
    if (found?.kind !== "read") {
      if (next.has(part.unit)) return [];
      next.set(part.unit, 0);
      if (error) wrong++;
      return [found?.kind === "text" ? found.text(at(part.unit)) : `${at(part.unit)("")}: ${text}`];
    }
    const i = next.get(part.unit) ?? 0;
    next.set(part.unit, i + 1);
    const f = found.files.at(i);
    if (!f) return [];
    if (f.error) wrong++;
    return [`${f.text(at(part.unit))}${f.submodule ? `, ${at(part.unit)(f.submodule.path)} is ${whose(f.submodule, about)}` : ""}`];
  });
  return { text: joined(texts, "\n\n"), error: texts.length > 0 && wrong === texts.length };
}

/** Several histories in one, the latest first, each in its own order; none past the end of one that was cut short. */
function together(parts: readonly Of<"commits">[]): { all: { unit: Unit; commit: Commit }[]; more: boolean } {
  const next = parts.map(() => 0);
  const all: { unit: Unit; commit: Commit }[] = [];
  for (;;) {
    let best = -1;
    let latest = Number.NEGATIVE_INFINITY;
    for (const [i, p] of parts.entries()) {
      const commit = p.found.commits.at(next[i]);
      if (next[i] >= p.found.commits.length || !commit) {
        // What comes next of this one isn't known: it might be the next of all.
        if (p.found.more) return { all, more: true };
      } else if (commit.at > latest) [best, latest] = [i, commit.at];
    }
    if (best < 0) return { all, more: false };
    all.push({ unit: parts[best].unit, commit: parts[best].found.commits[next[best]++] });
  }
}

/** `named`: each says which repository it is of. */
function commits(parts: readonly Of<"commits">[], named: boolean): Answer {
  const { page, reverse, short, oldest } = parts[0].found;
  const { all, more } = together(parts);
  const textsOf = (shown: typeof all) =>
    shown.map(({ unit, commit }) => {
      const name = named ? `${CODE_ROOT}${unit.source.folder}${short ? "  " : "\n"}` : "";
      return `${name}${commit.head}${commit.body ? `${short ? "\n" : "\n\n"}${commit.body}` : ""}`;
    });
  const between = short ? "\n" : "\n\n";
  if (oldest) {
    const first = all.slice(Math.max(0, all.length - oldest.asked)).reverse();
    const of = parts.reduce((n, p) => n + (p.found.oldest?.of ?? 0), 0);
    return { body: joined(textsOf(first), between), empty: of === 0, page: of > 0 ? [`${many(of, "commit")} in all, ${first.length === 1 ? "this is the first" : `these are the first ${first.length}, the oldest at the top`}`] : [] };
  }
  let shown = all.slice(page.skip, page.skip + (page.limit ?? PAGE));
  if (page.limit === null) {
    let chars = 0;
    const end = shown.findIndex(({ commit }) => (chars += commit.head.length + commit.body.length) > PAGE_CHARS);
    if (end >= 0) shown = shown.slice(0, end + 1);
  }
  const next = page.skip + shown.length;
  const rest = more || next < all.length;
  const cut = page.limit === null && rest ? [`commits ${page.skip + 1}-${next}, the latest first${reverse ? " (shown the other way round)" : ""}; there are more: --skip=${next} for the next ones, or -n for as many as you want`] : [];
  const past = shown.length === 0 && page.skip > 0 && all.length > 0 ? [`${many(all.length, "commit")} in all, none after ${page.skip}`] : [];
  const total = !rest && page.skip === 0 && all.length >= MANY ? [`${many(all.length, "commit")} in all`] : [];
  // As git has it, and easily taken for the first ones.
  const latest = page.limit !== null && page.limit > 0 && reverse && rest ? [`these are the latest ${shown.length} the other way round, and there are older ones: the first of all are log --oldest=${page.limit}`] : [];
  return { body: joined(textsOf(reverse ? [...shown].reverse() : shown), between), empty: all.length === 0, page: [...cut, ...latest, ...past, ...total] };
}

function authors(parts: readonly Of<"authors">[]): Answer {
  const { numbered: byNumber, summary, grouped } = parts[0].found.page;
  const by = new Map<string, Author>();
  for (const { found } of parts)
    for (const a of found.authors) {
      const had = by.get(a.name);
      by.set(a.name, had ? { name: a.name, commits: had.commits + a.commits, subjects: [...had.subjects, ...a.subjects] } : a);
    }
  const all = [...by.values()].sort((x, y) => (byNumber ? y.commits - x.commits : 0) || (x.name < y.name ? -1 : 1));
  const body = summary ? joined(all.map((a) => `${String(a.commits).padStart(6)}\t${a.name}`), "\n") : joined(all.flatMap((a, i) => [`${i > 0 ? "\n" : ""}${a.name} (${a.commits}):`, ...a.subjects.map((s) => `      ${s}`)]), "\n");
  return { body, empty: all.length === 0, page: all.length > 1 ? [`${many(all.reduce((n, a) => n + a.commits, 0), "commit")} in all, ${grouped ? many(all.length, "group") : many(all.length, "author")}`] : [] };
}

function counts(parts: readonly Of<"count">[]): Answer {
  const all = parts.reduce((n, p) => n + p.found.commits, 0);
  return { body: parts.length === 1 ? String(all) : [...parts.map(({ unit, found }) => `${String(found.commits).padStart(6)}\t${at(unit)("")}`), `${String(all).padStart(6)}\tin all`].join("\n"), empty: false, page: [] };
}

const ofKind = <K extends Found["kind"]>(kind: K, parts: readonly Part[]): Of<K>[] =>
  parts.flatMap(({ unit, result }) => (result.found?.kind === kind ? [{ unit, found: result.found as Extract<Found, { kind: K }> }] : []));

/** What went wrong in some repositories, said once when it is the same. */
function failures(parts: readonly Part[], every: boolean): string[] {
  const by = new Map<string, string[]>();
  for (const { unit, result } of parts) {
    const text = result.found?.kind === "text" ? result.found.text(at(unit)) : result.text;
    by.set(text, [...(by.get(text) ?? []), at(unit)("")]);
  }
  return [...by].map(([text, who]) => (every && !(by.size === 1 && who.length > 1) ? `${some(who)}: ${text}` : text));
}

export function compose(call: CodeCall, results: readonly Part[], about: About): UnitResult {
  if (results.length === 0) return { text: "None of the repositories could be read now.", error: true };
  if (call.tool === "read") return read(call, results, about);
  const parts = [...results].sort((a, b) => (a.unit.source.folder < b.unit.source.folder ? -1 : 1));
  const wrong = parts.filter((p) => p.result.error);
  const right = parts.filter((p) => !p.result.error);
  if (right.length === 0) return { text: failures(wrong, about.every).join("\n"), error: true };
  const [listed, history, people, counted, said] = [ofKind("files", right), ofKind("commits", right), ofKind("authors", right), ofKind("count", right), ofKind("text", right)];
  const answer: Answer = listed.length ? files(call, listed) : history.length ? commits(history, results.length > 1) : people.length ? authors(people) : counted.length ? counts(counted) : { body: joined(said.map((s) => s.found.text(at(s.unit))), "\n\n"), empty: said.length === 0, page: [] };
  const top = [...answer.page, ...right.flatMap(({ unit, result }) => (result.found?.totals ?? []).map((n) => n(at(unit))))];
  const notes = [
    ...top,
    ...encodings(listed),
    ...right.flatMap(({ unit, result }) => (result.found?.notes ?? []).map((n) => `${right.length > 1 ? `${at(unit)("")}: ` : ""}${n(at(unit))}`)),
    ...(answer.body.includes(PLACEHOLDER) ? [`${PLACEHOLDER}…] stands for a content never read here`] : []),
    ...(wrong.length ? [`not in this answer: ${failures(wrong, true).join("; ")}`] : []),
  ];
  const missing = right.flatMap(({ unit, result }) => (result.found ? leftOut(unit, result.found.missing, about) : []));
  const nothing = answer.empty ? [`Nothing found in ${some(right.map((p) => at(p.unit)("")))}, at the version${right.length > 1 ? "s" : ""} read.`] : [];
  const foot = [...notes, ...missing.map((m) => `not gone through: ${m}`)].map((n) => `[${n}]`);
  // A long answer is kept in a file by the agent, which sees how it begins and searches the rest: that it is a page is said there too.
  const head = answer.body.length > LONG ? top.map((n) => `[${n}]`) : [];
  return { text: [head.join("\n"), answer.body || nothing.join(""), foot.join("\n")].filter(Boolean).join("\n\n"), error: false };
}
