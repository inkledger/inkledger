// Issue keys of the services that number issues inside a repository:
// owner/repo#12, as GitHub, Gitea and Forgejo write a reference.
import { ProviderError } from "./errors";

const REPO_KEY = /^([A-Za-z0-9][\w.-]{0,99})\/([\w.-]{1,100})#(\d{1,9})$/;

/** The key helpers of one service (`service`: its name in an error). */
export function ownerRepoKey(service: string) {
  const parts = (key: string) => {
    const m = REPO_KEY.exec(key);
    if (!m) throw new ProviderError("invalid", `Not a ${service} issue key: ${key}`);
    return { owner: m[1], repo: m[2], number: Number(m[3]) };
  };
  return {
    /** The key as it is kept, or null when the text is none. */
    normalizeKey: (raw: string): string | null => (REPO_KEY.test(raw.trim()) ? raw.trim() : null),
    parts,
    /** Where the issue is under the API root. */
    issuePath: (key: string): string => {
      const p = parts(key);
      return `/repos/${encodeURIComponent(p.owner)}/${encodeURIComponent(p.repo)}/issues/${p.number}`;
    },
  };
}
