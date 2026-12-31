// A git command as it is asked (docs/work/reference-code.md), split into words: on spaces and quotes only,
// never by a shell. What a shell would do more with (a pipe, a redirection, a second command) is refused
// here, outside quotes. Pure: the server and the runner both load it.
const SHELL = /[|;&<>`\n]|\$\(/;

/** Options whose next word is a text to look for: a path in it is not one of the command's. */
const TEXT_NEXT = new Set(["-S", "-G", "--grep", "--author", "--format", "--pretty"]);
/** What a line is piped into: before one of these a | is a pipe, wherever it is written. */
const PIPED = /^(?:head|tail|wc|sort|uniq|[ef]?grep|rg|cut|awk|sed|xargs|cat|tr|less|more|nl|tee|column|perl|python3?|jq|git|sh|bash)(?![^\s|])/;
/** A | within an option's text (--grep=one|two, --format=%h|%s): nothing here is a shell, so it can only be that text's. */
const inText = (word: string | null, before: string | undefined, rest: string): boolean =>
  word !== null && (/^(?:--[a-z-]+=|-[SG])./.test(word) || (before !== undefined && TEXT_NEXT.has(before))) && !word.endsWith("|") && /^[^\s|&;]/.test(rest) && (word.endsWith("\\") || !PIPED.test(rest));

export type Words = { ok: true; words: string[] } | { ok: false; error: string };

export const ONE_COMMAND = "one git command per call, with no pipe, redirection or second command: filter with git's own options, and put quotes around a text that holds | ; & < > or `";

export function wordsOf(command: string): Words {
  const words: string[] = [];
  let word: string | null = null;
  let bare = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'" || ch === '"') {
      word ??= "";
      let closed = false;
      for (i++; i < command.length; i++) {
        if (command[i] === ch) {
          closed = true;
          break;
        }
        // As in a shell's double quotes: a backslash before a quote or another one gives that one.
        if (ch === '"' && command[i] === "\\" && (command[i + 1] === '"' || command[i + 1] === "\\")) i++;
        word += command[i];
      }
      if (!closed) return { ok: false, error: `a quote (${ch}) is never closed` };
      bare += " ";
    } else if (ch === " " || ch === "\t") {
      if (word !== null) words.push(word);
      word = null;
      bare += " ";
    } else {
      bare += ch === "|" && inText(word, words.at(-1), command.slice(i + 1)) ? " " : ch;
      word = (word ?? "") + ch;
    }
  }
  if (word !== null) words.push(word);
  // --format=%h %ad %s with no quotes: what begins with % is neither a revision nor a path, so it goes on.
  for (let i = 1; i < words.length && words[i] !== "--"; ) {
    if (words[i].startsWith("%") && /^--(?:format|pretty)=/.test(words[i - 1])) words.splice(i - 1, 2, `${words[i - 1]} ${words[i]}`);
    else i++;
  }
  return SHELL.test(bare) ? { ok: false, error: ONE_COMMAND } : { ok: true, words };
}

/** Words as one line that splits into the same ones. */
export const lineOf = (words: readonly string[]): string => words.map((w) => (/^[\w./:=~^,@%+-]+$/.test(w) ? w : w.includes("'") ? `"${w.replace(/["\\]/g, "\\$&")}"` : `'${w}'`)).join(" ");

/** Each word that may name a file, changed by `change`; options and the texts to look for stay as they are. */
export function pathsChanged(words: readonly string[], change: (word: string) => string): string[] {
  let after = false;
  return words.map((w, i) => {
    if (w === "--") after = true;
    if (!after && ((w.startsWith("-") && !w.startsWith("-L")) || (i > 0 && TEXT_NEXT.has(words[i - 1])))) return w;
    return change(w);
  });
}
