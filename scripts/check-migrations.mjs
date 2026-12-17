#!/usr/bin/env node
// Migrations are history: once on main (or the release branch) a migration is never edited, and a
// new one is always later than every one there (drizzle applies only migrations newer than the last
// one applied: an older one would be skipped for good). New ones are listed with their verdict,
// compatible with the version before or breaking (api/queries/migrationCompat.ts). Part of pnpm lint.
//   node scripts/check-migrations.mjs                  against origin/main and the branch's upstream
//   node scripts/check-migrations.mjs --base <ref>...  against these instead (also CHECK_MIGRATIONS_BASES=a,b)
// A base this checkout doesn't have is skipped with a note, except on CI (CI set), where it fails:
// the workflow fetches it and names it in CHECK_MIGRATIONS_BASES.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyAll, manifestProblems, readMigrations } from "../api/queries/migrationCompat.ts";

const ROOT = join(fileURLToPath(import.meta.url), "../..");
const DRIZZLE = join(ROOT, "drizzle");

const git = (...args) => {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
};

const argv = process.argv.slice(2);
const given = argv.flatMap((a, i) => (argv[i - 1] === "--base" ? [a] : []));
const fromEnv = (process.env.CHECK_MIGRATIONS_BASES ?? "").split(",").map((b) => b.trim()).filter(Boolean);
const upstream = git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")?.trim();
const bases = given.length ? given : fromEnv.length ? fromEnv : [...new Set(["origin/main", ...(upstream ? [upstream] : [])])];

const problems = [];
const notes = [];
const rawJournal = JSON.parse(readFileSync(join(DRIZZLE, "meta", "_journal.json"), "utf8")).entries;
// In the journal's own order, each later than the one before.
rawJournal.forEach((e, i) => {
  if (i > 0 && e.when <= rawJournal[i - 1].when) problems.push(e.tag + ": its when is not later than " + rawJournal[i - 1].tag + "'s");
});
let local = [];
try {
  local = readMigrations(DRIZZLE);
} catch (e) {
  problems.push(e instanceof Error ? e.message : String(e));
}
const tags = local.map((m) => m.tag);
const manifestFile = join(DRIZZLE, "compat.json");
const manifest = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")) : { version: 1, overrides: {} };
const manifestIssues = manifestProblems(manifest, tags);
problems.push(...manifestIssues);
const verdicts = new Map((manifestIssues.length ? [] : classifyAll(local, manifest)).map((m) => [m.tag, m]));

const fresh = new Set(tags);
let compared = 0;
for (const base of bases) {
  if (git("rev-parse", "--verify", "--quiet", base + "^{commit}") === null) {
    notes.push(base + ": not in this checkout, skipped");
    continue;
  }
  compared++;
  const journal = git("show", base + ":drizzle/meta/_journal.json");
  if (journal === null) continue;
  const theirs = JSON.parse(journal).entries;
  const newest = theirs.reduce((max, e) => Math.max(max, e.when), 0);
  const byWhen = new Map(local.map((m) => [m.when, m]));
  for (const e of theirs) {
    fresh.delete(e.tag);
    const mine = local.find((m) => m.tag === e.tag);
    const sameWhen = byWhen.get(e.when);
    if (!mine) {
      if (sameWhen) problems.push(sameWhen.tag + ": takes the place (when) of " + e.tag + " on " + base);
      else notes.push(e.tag + " is on " + base + " but not here (rebase)");
      continue;
    }
    if (mine.when !== e.when) problems.push(e.tag + ": its when differs from " + base + "'s");
    const sql = git("show", base + ":drizzle/" + e.tag + ".sql");
    if (sql !== null && sql !== mine.sql) problems.push(e.tag + ": edited, but it is on " + base + " (a migration that shipped is never edited: put the change in a new one)");
  }
  for (const m of local) {
    if (!theirs.some((e) => e.tag === m.tag) && m.when <= newest) problems.push(m.tag + ": older than the newest migration on " + base + " (run pnpm db:generate again after the rebase)");
  }
}

// On CI a check against nothing would pass whatever changed.
if (process.env.CI && compared === 0) problems.push("no base to compare with (" + (bases.join(", ") || "none") + "): fetch one and name it in CHECK_MIGRATIONS_BASES");

// Against nothing, every migration would read as new: list only what a base says is.
if (compared === 0) fresh.clear();
for (const tag of fresh) {
  const v = verdicts.get(tag);
  if (v) console.log("new migration " + tag + ": " + v.compat + (v.reasons.length ? "\n  " + v.reasons.join("\n  ") : ""));
}
for (const n of notes) console.log("note: " + n);
if (problems.length > 0) {
  console.error("Migrations:\n  " + problems.join("\n  "));
  process.exit(1);
}
console.log("Migrations: " + local.length + " checked against " + (bases.join(", ") || "nothing"));
