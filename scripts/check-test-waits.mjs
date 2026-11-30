#!/usr/bin/env node
// No fixed waits in tests: a test waits on what happens (an answer, a stored row, a painted frame, the
// clock it controls), never on time, which a slow CI runner never matches. Counted per file against
// scripts/test-waits-baseline.json, which may only shrink; a file not listed may have none.
//   node scripts/check-test-waits.mjs            the check (pnpm lint)
//   node scripts/check-test-waits.mjs --update   writes the counts as they are now (only after removing waits)
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "../..");
const BASELINE = join(ROOT, "scripts/test-waits-baseline.json");

/**
 * What counts as a fixed wait, by kind of file. In e2e files also the time-shaped waits that dress up as
 * events: polling on a timer (setInterval, waitForFunction's numeric `polling`) and a quiet window, "nothing
 * changed for so long" (now() minus the last change, compared with a span). Frames (requestAnimationFrame,
 * polling: "raf") and answers are what to count instead.
 */
const E2E = [
  /\.waitForTimeout\(/g,
  /["']networkidle["']/g,
  /\bsetTimeout\(/g,
  /\bsleep\(/g,
  /\bsetInterval\(/g,
  /\bpolling:\s*\d/g,
  /\.now\(\)\s*-\s*[A-Za-z_$][\w$.]*\s*>=?/g,
];
const UNIT = [/new Promise\(\(?\s*\w*\s*\)?\s*=>\s*setTimeout\(\s*\w+\s*,\s*\d/g, /\bawait\s+sleep\(\s*\d/g, /\.waitForTimeout\(/g];

function* files(dir) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".") || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else yield path;
  }
}

const counts = {};
const count = (path, patterns) => {
  const text = readFileSync(path, "utf8");
  const n = patterns.reduce((sum, re) => sum + (text.match(re)?.length ?? 0), 0);
  if (n > 0) counts[relative(ROOT, path)] = n;
};
for (const path of files(join(ROOT, "e2e"))) {
  // The harness holds the kit: the one place allowed to poll.
  if (path.endsWith(".mjs") && !path.endsWith("/harness.mjs")) count(path, E2E);
}
for (const dir of ["api", "src", "contracts", "packages", "scripts"]) {
  try {
    for (const path of files(join(ROOT, dir))) if (/\.test\.(ts|tsx|mjs)$/.test(path)) count(path, UNIT);
  } catch {
    // not in this checkout
  }
}

if (process.argv.includes("--update")) {
  writeFileSync(BASELINE, JSON.stringify(Object.fromEntries(Object.entries(counts).sort()), null, 2) + "\n");
  console.log(`test waits baseline: ${Object.values(counts).reduce((a, b) => a + b, 0)} in ${Object.keys(counts).length} files`);
  process.exit(0);
}
const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
const over = Object.entries(counts).filter(([file, n]) => n > (baseline[file] ?? 0));
const fewer = Object.entries(baseline).filter(([file, n]) => (counts[file] ?? 0) < n);
if (over.length > 0) {
  console.error("Fixed waits in tests (wait on an answer, a stored row, a painted frame or page.clock instead; e2e/harness.mjs has the kit):");
  for (const [file, n] of over) console.error(`  ${file}: ${n} (allowed ${baseline[file] ?? 0})`);
  process.exit(1);
}
if (fewer.length > 0) {
  console.error("Fewer fixed waits than the baseline: run node scripts/check-test-waits.mjs --update to lock it in.");
  for (const [file, n] of fewer) console.error(`  ${file}: ${counts[file] ?? 0} (baseline ${n})`);
  process.exit(1);
}
const total = Object.values(counts).reduce((a, b) => a + b, 0);
console.log(`✓ test waits: ${total} left in ${Object.keys(counts).length} files (only fewer from here)`);
