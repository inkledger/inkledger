// ripgrep over the files of a copy (docs/work/reference-code.md): no shell, no config, its options written
// here; what was asked only ever goes in as a value. Every file is gone through, hidden, ignored and binary
// ones too: what it would pass over by itself would be missing from the answer without a word.
import { spawn } from "node:child_process";
import { follow } from "./child";
import { ToolError } from "./found";
import { CORES, givesWay } from "./machine";

const ALWAYS = ["--no-config", "--no-messages", "--hidden", "--no-ignore", "--no-follow", "--binary", `--threads=${Math.min(CORES, 8)}`];

/** Its output in pieces, split on `separator`. Exit 1 is "nothing found". */
export async function rgLines(dir: string, args: readonly string[], signal: AbortSignal, separator: "\n" | "\0", take: (piece: Buffer) => void, input?: string): Promise<void> {
  const child = givesWay(spawn("rg", [...ALWAYS, ...args], { cwd: dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] }));
  const cut = separator.charCodeAt(0);
  let rest: Buffer[] = [];
  const { code, said } = await follow(child, signal, (chunk) => {
    let from = 0;
    for (let end = chunk.indexOf(cut); end >= 0; end = chunk.indexOf(cut, from)) {
      const piece = chunk.subarray(from, end);
      from = end + 1;
      const all = rest.length ? Buffer.concat([...rest, piece]) : piece;
      rest = [];
      if (all.length) take(all);
    }
    if (from < chunk.length) rest.push(Buffer.from(chunk.subarray(from)));
    return true;
  }, input);
  if (code !== 0 && code !== 1) {
    // Its own words are about the pattern, the glob or the type; the copy's place is never in them.
    throw new ToolError(`the search could not run: ${said.split(dir).join("").trim().slice(0, 1_000) || "ripgrep failed"}`);
  }
  if (rest.length) take(Buffer.concat(rest));
}
