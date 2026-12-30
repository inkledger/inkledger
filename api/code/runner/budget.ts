// What an answer takes in memory while it is made (docs/work/reference-code.md): counted as each piece of
// it is built or kept, not once it is whole. A short command can ask for the same text a thousand times
// over, and the runner would be gone before the end.
import { ANSWER_MAX, tooBig } from "./child";

/** What a file, a commit or an author takes beside its text, and what a line does (chars). */
export const EACH = 100;
export const LINE_COST = 40;

/** Called with what each piece takes (chars), before it is kept; past the limit the answer is over. */
export type Spend = (chars: number) => void;
export function budget(max = ANSWER_MAX): Spend {
  let left = max;
  return (chars) => {
    left -= chars;
    if (left < 0) throw tooBig();
  };
}

/** Texts in one, counted before they are put together. */
export function joined(texts: readonly string[], separator: string): string {
  const spend = budget();
  for (const t of texts) spend(t.length + separator.length);
  return texts.join(separator);
}
