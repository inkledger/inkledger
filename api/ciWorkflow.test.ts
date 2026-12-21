// .github/workflows/ci.yml and scripts/ci-local.mjs: what runs when, and what the two share.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const ci = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
const ciLocal = readFileSync(path.join(root, "scripts/ci-local.mjs"), "utf8");

/** Each job's block of ci.yml, by its name. */
const jobs = new Map(
  ci
    .slice(ci.indexOf("\njobs:\n"))
    .split(/\n(?=  [a-z][\w-]*:\n)/)
    .slice(1)
    .map((block) => [block.slice(2, block.indexOf(":")), block] as const),
);
/** The build steps of a job (each docker/build-push-action step's lines). */
const builds = (job: string) => (jobs.get(job) ?? "").split(/\n(?=      - )/).filter((s) => s.includes("docker/build-push-action"));

describe("the CI workflow", () => {
  it("the weekly schedule runs the advisory check alone, apart from the pushes' runs", () => {
    expect(ci).toMatch(/schedule:/);
    for (const job of ["check", "native"]) expect(jobs.get(job), job).toMatch(/\n    if: github\.event_name != 'schedule'\n/);
    expect(jobs.get("audit")).not.toMatch(/\n    if:/);
    expect(ci).not.toMatch(/group: ci-\$\{\{ github\.ref \}\}\n/);
  });

  it("the AI runner's image stage is written to the build cache, not only read", () => {
    const runner = [...builds("docker"), ...builds("image")].filter((s) => /target: runner/.test(s));
    expect(runner).toHaveLength(2);
    for (const step of runner) {
      expect(step).toMatch(/cache-to: type=gha,scope=runner,mode=max/);
      expect(step).toMatch(/type=gha,scope=runner\n/);
    }
  });
});
