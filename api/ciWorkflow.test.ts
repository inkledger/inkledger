// .github/workflows/ci.yml and scripts/ci-local.mjs: what runs when, and what the two share.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const ci = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
const ciLocal = readFileSync(path.join(root, "scripts/ci-local.mjs"), "utf8");

/** Each job's block of ci.yml, by its name. */
const jobs = new Map(
  ci
    .slice(ci.indexOf("\njobs:\n"))
    .split(/\n(?= {2}[a-z][\w-]*:\n)/)
    .slice(1)
    .map((block) => [block.slice(2, block.indexOf(":")), block] as const),
);
/** The build steps of a job (each docker/build-push-action step's lines). */
const builds = (job: string) => (jobs.get(job) ?? "").split(/\n(?= {6}- )/).filter((s) => s.includes("docker/build-push-action"));

describe("the CI workflow", () => {
  it("the weekly schedule runs the advisory check alone, apart from the pushes' runs", () => {
    expect(ci).toMatch(/schedule:/);
    for (const job of ["check", "native"]) expect(jobs.get(job), job).toMatch(/\n {4}if: github\.event_name != 'schedule'\n/);
    expect(jobs.get("audit")).not.toMatch(/\n {4}if:/);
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

  it("every proof on a real Postgres runs in CI and in ci:local, from one list", () => {
    const list = readFileSync(path.join(root, "scripts/races.mjs"), "utf8");
    const proofs = ["api", "scripts"].flatMap((dir) => readdirSync(path.join(root, dir), { recursive: true, encoding: "utf8" }).map((f) => `${dir}/${f.replaceAll(path.sep, "/")}`)).filter((f) => /(Race|raceProof|-race)\.(ts|mjs)$/.test(f));
    expect(proofs).toHaveLength(4);
    for (const proof of proofs) expect(list, proof).toContain(`"${proof}"`);
    expect(jobs.get("check")).toMatch(/\n {6}- run: pnpm test:db && pnpm test:races\n/);
    expect(ciLocal).toContain('["pnpm", ["test:races"]]');
  });

  it("CI's container checks and ci:local's are one script", () => {
    expect(jobs.get("docker")).toMatch(/scripts\/docker-smoke\.sh app /);
    expect(jobs.get("docker")).toMatch(/scripts\/docker-smoke\.sh forecast /);
    expect(ciLocal).toMatch(/scripts\/docker-smoke\.sh app /);
    expect(ciLocal).toMatch(/scripts\/docker-smoke\.sh forecast /);
    expect(jobs.get("docker")).not.toMatch(/pg_isready/);
    expect(ciLocal).not.toMatch(/drizzle\.__drizzle_migrations/);
  });
});
