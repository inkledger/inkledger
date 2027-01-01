// The pure parts of scripts/deploy/package.mjs (api/deployPackage.test.ts).

/** What travels beside the images: what install.sh and the update scripts read, nothing else. */
export const PACKAGE_FILES = [
  "deploy/cluster.yml",
  "deploy/behind-proxy.yml",
  "scripts/deploy/install.sh",
  "scripts/deploy/env.example",
  "scripts/docker-update.mjs",
  "scripts/docker-cluster.mjs",
  "scripts/docker-cluster-plan.mjs",
  "scripts/end-access.mjs",
  "scripts/lib/docker-ops.mjs",
  "scripts/lib/end-access.mjs",
  "scripts/lib/migration-compat.mjs",
  "scripts/lib/restore-accounts.mjs",
];

/** @param {string} short */
export const imagesOf = (short) => ({ app: `inkledger:${short}`, proxy: `inkledger-proxy:${short}`, runner: `inkledger-ai-runner:${short}` });

/**
 * Files that look like settings or keys, never packed (env.example has no values).
 * @param {string[]} files
 */
export const refusedIn = (files) => files.filter((f) => /(^|\/)\.env|\.(env|key|pem|p12|pfx|dump)$/i.test(f));

const RELEASES = "https://api.github.com/repos/inkledger/inkledger";

/**
 * Whether `commit` is the published release of `version`: its tag names that commit and its GitHub
 * Release is out. The server then tells the apps to update to it (INKLEDGER_RELEASED), so "no" is
 * only ever GitHub's own answer: when it gives none, this throws rather than guess.
 * @param {{ version: string; commit: string; fetch: (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }> }} o
 * @returns {Promise<{ released: boolean; why: string }>}
 */
export async function releaseOf({ version, commit, fetch }) {
  const tag = `v${version}`;
  /** @param {string} path @param {string} accept @param {number[]} missing */
  const ask = async (path, accept, missing) => {
    let status = 0;
    try {
      const res = await fetch(`${RELEASES}/${path}`, { headers: { accept, "user-agent": "inkledger-package" }, signal: AbortSignal.timeout(15_000) });
      status = res.status;
      if (status === 200) return (await res.text()).trim();
    } catch (e) {
      throw new Error(`package: GitHub could not be asked whether ${tag} is released (${e instanceof Error ? e.message : String(e)}). Try again, or say it: --released yes | no`, { cause: e });
    }
    if (missing.includes(status)) return null;
    throw new Error(`package: GitHub did not say whether ${tag} is released (HTTP ${status}). Try again later, or say it: --released yes | no`);
  };
  // 422: no commit by that name.
  const tagged = await ask(`commits/${tag}`, "application/vnd.github.sha", [404, 422]);
  if (tagged === null) return { released: false, why: `there is no tag ${tag}` };
  if (tagged !== commit) return { released: false, why: `${tag} is another commit` };
  // A draft is not found here: only what is published.
  if ((await ask(`releases/tags/${tag}`, "application/vnd.github+json", [404])) === null) return { released: false, why: `${tag} has no published release yet` };
  return { released: true, why: `${tag} is published` };
}
