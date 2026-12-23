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
  "scripts/lib/docker-ops.mjs",
  "scripts/lib/migration-compat.mjs",
];

/** @param {string} short */
export const imagesOf = (short) => ({ app: `inkledger:${short}`, proxy: `inkledger-proxy:${short}` });

/**
 * Files that look like settings or keys, never packed (env.example has no values).
 * @param {string[]} files
 */
export const refusedIn = (files) => files.filter((f) => /(^|\/)\.env|\.(env|key|pem|p12|pfx|dump)$/i.test(f));
