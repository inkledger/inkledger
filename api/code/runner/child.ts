// A program whose output is an answer (docs/work/reference-code.md): git on the archive, ripgrep on the
// files. Read as it comes, stopped as soon as it is more than an answer may be or nobody waits for it, and
// over only when the program is: its place in the queue is free only then.
import type { ChildProcess } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { MB, MEMORY_MB, wasCut } from "./machine";
import { ReadingStopped } from "./readings";

export const ANSWER_MAX = MEMORY_MB.answer * MB;
/** Stopped before its end: how big all of it is isn't known. */
export const tooBig = (): ReadingStopped => new ReadingStopped("tooBig", `> ${MEMORY_MB.answer} MB`);

/** `take` is given each piece of the output, and says whether it wants more. Resolves with how the program ended (null: stopped here). */
export function follow(child: ChildProcess, signal: AbortSignal, take: (piece: Buffer) => boolean, input?: string): Promise<{ code: number | null; said: string; enough: boolean }> {
  return new Promise((resolve, reject) => {
    let said = "";
    let enough = false;
    let failure: Error | null = null;
    const kill = () => void child.kill("SIGKILL");
    const fail = (e: unknown) => {
      failure ??= e instanceof Error ? e : new Error("stopped", { cause: e });
      kill();
      // Never started: there is no end to wait for.
      if (child.pid === undefined) reject(failure);
    };
    const left = () => fail(signal.reason);
    child.on("error", fail);
    child.on("close", (code) => {
      signal.removeEventListener("abort", left);
      if (failure) reject(failure);
      // The runner stops: what it reads is asked again, as what it no longer takes is.
      else if (code !== 0 && !enough && wasCut(child)) reject(new ReadingStopped("busy"));
      else resolve({ code, said, enough });
    });
    signal.addEventListener("abort", left, { once: true });
    if (signal.aborted) left();
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
    child.stdout?.on("data", (piece: Buffer) => {
      if (enough || failure) return;
      try {
        if (take(piece)) return;
        enough = true;
        kill();
      } catch (e) {
        fail(e);
      }
    });
    child.stderr?.on("data", (piece: Buffer) => (said = (said + piece.toString("utf8")).slice(0, 4_000)));
  });
}

/** All of a program's output, no longer than an answer may be. */
export async function whole(child: ChildProcess, signal: AbortSignal): Promise<{ code: number | null; said: string; out: Buffer }> {
  const pieces: Buffer[] = [];
  let bytes = 0;
  const { code, said } = await follow(child, signal, (piece) => {
    bytes += piece.length;
    if (bytes > ANSWER_MAX) throw tooBig();
    pieces.push(piece);
    return true;
  });
  return { code, said, out: Buffer.concat(pieces) };
}

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
const windows = new TextDecoder("windows-1252");

/** A file's text: UTF-8, else the Windows encoding older sources are in. */
export function decode(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return windows.decode(bytes);
  }
}

/** Text whose lines may each be in another encoding (a change shows a file before and after it was converted). */
export function decodeLines(bytes: Buffer): string {
  if (isUtf8(bytes)) return utf8.decode(bytes);
  const out: string[] = [];
  for (let from = 0; from < bytes.length; ) {
    const end = bytes.indexOf(10, from);
    const line = bytes.subarray(from, end < 0 ? bytes.length : end + 1);
    out.push((isUtf8(line) ? utf8 : windows).decode(line));
    from += line.length;
  }
  return out.join("");
}
