// A checked-out copy put in one encoding (docs/work/reference-code.md): older sources are in the
// Windows one, and a search for a word with an accent would pass them by. Only the files people read
// now: the history keeps its contents, and its hashes, as they are. A file already in UTF-8 and one
// that isn't text stay as they are; the lines stay the same ones.
import { isUtf8 } from "node:buffer";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { setImmediate as breathe } from "node:timers/promises";
import { decode } from "./child";

/** Past this a file stays as it is: each is held whole while it is converted. */
const FILE_MAX = 100 * 1024 * 1024;
const BIG = 4 * 1024 * 1024;
const AT_ONCE = 8;
const PIECE = 1024 * 1024;

/** Text as the reading tools tell it: no NUL near its start. */
const isText = (bytes: Uint8Array): boolean => !bytes.subarray(0, 8_192).includes(0);

/** In that encoding a byte is a character: any piece can be read by itself. */
async function* pieces(bytes: Buffer): AsyncGenerator<string> {
  const windows = new TextDecoder("windows-1252");
  for (let at = 0; at < bytes.length; at += PIECE) {
    yield windows.decode(bytes.subarray(at, at + PIECE));
    await breathe();
  }
}

async function convert(file: string): Promise<boolean> {
  const bytes = await readFile(file);
  if (!isText(bytes) || isUtf8(bytes)) return false;
  await writeFile(file, bytes.length > PIECE ? pieces(bytes) : decode(bytes));
  return true;
}

/** The files of a copy that were not in UTF-8, kept apart: what is read of the copy doesn't tell. */
export const keepList = (file: string, changed: readonly string[]): Promise<void> => writeFile(file, changed.join("\0"));
/** Undefined for a copy that has none. */
export const listOf = (file: string): Promise<ReadonlySet<string> | undefined> => readFile(file, "utf8").then((t) => new Set(t ? t.split("\0") : []), () => undefined);

/** Every text file of `dir` in UTF-8; the ones that were not, by their paths in it. Reading them all once also leaves them in the disk's cache for the first search. */
export async function toUtf8(dir: string): Promise<string[]> {
  const files: string[] = [];
  const folders = [dir];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop())
    for (const e of await readdir(folder, { withFileTypes: true })) {
      if (e.isDirectory()) folders.push(join(folder, e.name));
      else if (e.isFile()) files.push(join(folder, e.name));
    }
  const big: string[] = [];
  const changed: string[] = [];
  const put = async (file: string) => {
    if (await convert(file)) changed.push(relative(dir, file).split(sep).join("/"));
  };
  let at = 0;
  const work = async () => {
    while (at < files.length) {
      const file = files[at++];
      const { size } = await stat(file);
      if (size > BIG) {
        if (size <= FILE_MAX) big.push(file);
      } else await put(file);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  // The big ones one at a time: each is held whole.
  for (const file of big) await put(file);
  return changed;
}
