// What a repository has at a commit that its copy here doesn't (docs/work/reference-code.md): folders that
// are other repositories (submodules), symbolic links, files left out by the rules, contents kept by Git LFS.
// Every answer says it, an empty one first of all: "nothing found" never passes for "there is nothing".
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Remote } from "../tools";
import { remoteOf } from "../tools";
import { eachField } from "./archive";
import { follow } from "./child";
import type { Missing, Submodule } from "./found";
import type { Place } from "./library";
import { rgLines } from "./ripgrep";

/** Commits looked at lately. */
const KEPT = 20;
const LFS = "^version https://git-lfs\\.github\\.com/spec/v1";

const clean = (path: string): string => path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");

/** Where a submodule's address leads, read against its own repository's when it is relative (../common.git). */
export function submoduleRemote(url: string, own: Remote | null): Remote | null {
  if (/^\.\.?\//.test(url)) {
    if (!own) return null;
    const parts = own.path.split("/");
    for (const step of url.split("/")) {
      if (step === "..") {
        if (parts.pop() === undefined) return null;
      } else if (step !== "." && step !== "") parts.push(step);
    }
    return { host: own.host, path: clean(parts.join("/")) };
  }
  const scp = /^(?:[^@\s/]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(url);
  return scp ? { host: scp[1].toLowerCase(), path: clean(scp[2]) } : remoteOf(url);
}

/** The addresses .gitmodules gives, by folder. */
export function modulesOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const section of text.split(/^\s*\[submodule\b.*$/m).slice(1)) {
    const value = (name: string) => new RegExp(`^\\s*${name}\\s*=\\s*(.*?)\\s*$`, "m").exec(section)?.[1].replace(/^"(.*)"$/, "$1");
    const [path, url] = [value("path"), value("url")];
    if (path && url) out.set(path, url);
  }
  return out;
}

async function look(place: Place): Promise<Missing> {
  const commit = place.at.readCommit;
  const modules: { path: string; commit: string }[] = [];
  const links: { path: string; hash: string }[] = [];
  const attributes: string[] = [];
  let denied = 0;
  await eachField(place.git.started(place.archive, ["--no-replace-objects", "ls-tree", "-r", "-z", commit]), "listing a commit", (field) => {
    const [head, mode, hash] = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(field) ?? [];
    if (head === undefined) return;
    const path = field.slice(head.length);
    if (mode === "160000") modules.push({ path, commit: hash });
    else if (place.denied(path.split("/"))) denied++;
    else if (mode === "120000") links.push({ path, hash });
    else if (path === ".gitattributes" || path.endsWith("/.gitattributes")) attributes.push(path);
  });
  const text = (path: string) => readFile(join(place.files, path), "utf8").catch(() => "");
  const addresses = modules.length ? modulesOf(await text(".gitmodules")) : new Map<string, string>();
  const submodules = modules.map((m): Submodule => ({ ...m, remote: submoduleRemote(addresses.get(m.path) ?? "", place.source.remote ?? null) }));
  const pointers: string[] = [];
  const never = new AbortController().signal;
  if ((await Promise.all(attributes.map(text))).some((t) => /\bfilter=lfs\b/.test(t)))
    await rgLines(place.files, ["--files-with-matches", "--null", "--max-filesize=1K", `--regexp=${LFS}`, "--", "./"], never, "\0", (p) => void pointers.push(p.toString("utf8").replace(/^\.\//, "")));
  return { submodules, links: await targets(place, links), denied, pointers: pointers.sort() };
}

/** What each link says it leads to: its content. */
async function targets(place: Place, links: readonly { path: string; hash: string }[]): Promise<Missing["links"]> {
  if (links.length === 0) return [];
  const child = place.git.started(place.archive, ["cat-file", "--batch"]);
  const pieces: Buffer[] = [];
  await follow(child, new AbortController().signal, (p) => pieces.push(p) > 0, links.map((l) => `${l.hash}\n`).join(""));
  const out = Buffer.concat(pieces);
  let at = 0;
  return links.map(({ path }) => {
    const end = out.indexOf(10, at);
    const size = Number(/ blob (\d+)$/.exec(out.toString("latin1", at, end))?.[1] ?? 0);
    const to = out.toString("utf8", end + 1, end + 1 + size);
    at = end + size + 2;
    return { path, to };
  });
}

/** Looked for once for each commit and rules: neither changes. */
export function createMissing(): (place: Place) => Promise<Missing> {
  const known = new Map<string, Promise<Missing>>();
  return (place) => {
    const there = known.get(place.files);
    if (there) return there;
    const found = look(place);
    known.set(place.files, found);
    found.catch(() => known.delete(place.files));
    for (const key of known.keys()) {
      if (known.size <= KEPT) break;
      known.delete(key);
    }
    return found;
  };
}

const under = (folder: string) => (path: string) => folder === "" || path === folder || path.startsWith(`${folder}/`);
/** Of all that is missing, what a search of `folder` would have gone through. */
export const missingIn = (m: Missing, folder: string): Missing => {
  const inside = under(folder);
  return { ...m, submodules: m.submodules.filter((s) => inside(s.path)), links: m.links.filter((l) => inside(l.path)), pointers: m.pointers.filter(inside) };
};
/** The submodule a path is, or is in. */
export const submoduleAt = (m: Missing, path: string): Submodule | null => m.submodules.find((s) => under(s.path)(path)) ?? null;
/** The link a path is, or goes through. */
export const linkAt = (m: Missing, path: string): Missing["links"][number] | null => m.links.find((l) => under(l.path)(path)) ?? null;
