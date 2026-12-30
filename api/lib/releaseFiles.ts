// Which files this server's release has so far: each platform's are published when its build is done,
// so an app is told of an update only once its own file is there (contracts/version.ts releaseReadyFor).
// Read from the release's latest.json, which lists them and is written last (scripts/release-publish.mjs).
import { releaseAssets, releaseDownloadBase } from "@contracts/version";
import { serverReleased, serverVersion } from "./version";

/** How long an answer (or a failure) stands before GitHub is asked again. */
export const REFRESH_MS = 10 * 60_000;
const TIMEOUT_MS = 3000;

/** The files latest.json lists; null when it isn't this version's or lists none (a release before 0.3.7). */
function listed(body: unknown, version: string): string[] | null {
  if (typeof body !== "object" || body === null || !("version" in body) || body.version !== version) return null;
  if (!("files" in body) || !Array.isArray(body.files)) return null;
  const files: unknown[] = body.files;
  return files.filter((f): f is string => typeof f === "string");
}

/** Reads the files of `version`'s release: null when there is no telling (GitHub unreachable from here). */
export function releaseFilesReader(version: string, now: () => number = Date.now): () => Promise<string[] | null> {
  const names = releaseAssets(version);
  const apps = Object.values(names).filter(f => f !== names.manifest && f !== names.sums);
  let known: string[] | null = null;
  let askedAt: number | null = null;
  let asking: Promise<void> | null = null;
  const ask = async (): Promise<void> => {
    try {
      const res = await fetch(releaseDownloadBase(version) + names.manifest, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      // Not there: the release is out before its first app.
      if (res.status === 404) known ??= [];
      else if (res.ok) known = listed(await res.json(), version) ?? known;
    } catch {
      // Unreachable, or not JSON: what was known stands.
    }
  };
  return async () => {
    const complete = known !== null && apps.every(f => known?.includes(f));
    if (!complete && !asking && (askedAt === null || now() - askedAt >= REFRESH_MS)) {
      const first = askedAt === null;
      asking = ask().finally(() => {
        askedAt = now();
        asking = null;
      });
      // Later ones refresh behind the answer: /api/version never waits on GitHub again.
      if (first) await asking;
    } else if (asking && askedAt === null) await asking;
    return known;
  };
}

let reader: (() => Promise<string[] | null>) | undefined;

/** This server's release's files; null for a server that isn't a release, without asking anyone. */
export async function releaseFiles(): Promise<string[] | null> {
  if (!serverReleased()) return null;
  reader ??= releaseFilesReader(serverVersion());
  return reader();
}
