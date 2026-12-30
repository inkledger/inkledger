// How much a pattern takes of git's own regex (docs/work/reference-code.md): it writes out every
// repetition before it looks at anything, so ((a{200}){200}){50} is two million pieces and gigabytes of
// memory, for a pattern of a few characters. The count is made here, before git is given it.
//   Not a limit on git's memory instead: there is none that holds on every machine the runner is on, and
// where there is one it counts the packs git maps too. Measured with the runner's git, 2 MB of history in
// lines of up to 200,000 characters: patterns at this limit stay under 150 MB, past it they soon have no end.
import { ToolError } from "./found";

/** Pieces a pattern may be once written out. */
const PIECES_MAX = 1_000;

/** The pieces a pattern is with its repetitions written out, as grep reads it; null: it goes back to what a group found (\1). */
export function piecesIn(pattern: string, extended: boolean): number | null {
  // The groups open now, each with what it adds up to; `last` is what a repetition repeats.
  const open = [0];
  let last = 0;
  const add = (n: number) => {
    last = n;
    open[open.length - 1] += n;
  };
  for (let i = 0; i < pattern.length; i++) {
    let ch = pattern[i];
    let special = extended;
    if (ch === "\\") {
      ch = pattern[++i] ?? "\\";
      if (/[1-9]/.test(ch)) return null;
      special = !extended;
    } else if (ch === "[") {
      // A set is one piece; "]" may come first in it, and a class ([:alpha:]) has its own.
      i += pattern[i + 1] === "^" ? 1 : 0;
      i += pattern[i + 1] === "]" ? 1 : 0;
      for (i++; i < pattern.length && pattern[i] !== "]"; i++) {
        const kind = pattern[i + 1];
        if (pattern[i] !== "[" || (kind !== ":" && kind !== "." && kind !== "=")) continue;
        const end = pattern.indexOf(`${kind}]`, i + 2);
        if (end < 0) break;
        i = end + 1;
      }
      add(1);
      continue;
    }
    if (special && ch === "(") open.push(0);
    else if (special && ch === ")" && open.length > 1) add(open.pop() ?? 0);
    // "a+" is "aa*" there.
    else if (special && ch === "+") times(2);
    else if (special && ch === "{") {
      const close = pattern.indexOf("}", i);
      const [, from, comma, to] = /^(\d*)(,?)(\d*)\\?$/.exec(close < 0 ? "x" : pattern.slice(i + 1, Math.min(close, i + 40))) ?? [];
      if (from === undefined) {
        add(1);
        continue;
      }
      times(Math.max(1, Number(from) + (comma && !to ? 1 : 0), Number(to)));
      i = close;
    } else if (ch !== "*" && !(special && (ch === "?" || ch === "|"))) add(1);
  }
  return open.reduce((n, x) => n + x, 0);

  function times(n: number): void {
    open[open.length - 1] += last * (n - 1);
    last *= n;
  }
}

/** Refuses a pattern nobody would write by hand, and says what to write. */
export function checkPattern(option: string, pattern: string, extended: boolean): void {
  const pieces = piecesIn(pattern, extended);
  if (pieces === null) throw new ToolError(`${option}: \\1 (what a group found, again) isn't used here: write the text itself`);
  if (pieces > PIECES_MAX) throw new ToolError(`${option}: this pattern repeats too much (its repetitions multiply to more than ${PIECES_MAX} pieces): write smaller numbers in { }, or * and + with no repetition inside another`);
}
