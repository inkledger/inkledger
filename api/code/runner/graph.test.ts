import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { join } from "node:path";

// The server never loads the runner's own code: the Agent SDK (and the Claude Code binary it brings),
// git and the runner's HTTP side stay in the runner's image (api/ai-runner.ts). The server's bundle
// is built here as `pnpm build` builds it and its inputs and imports read.
const ROOT = join(import.meta.dirname, "../../..");

async function graph(entry: string) {
  const out = await build({ entryPoints: [join(ROOT, entry)], bundle: true, platform: "node", format: "esm", packages: "external", write: false, metafile: true, logLevel: "silent", outdir: "/tmp/ikl-graph" });
  const inputs = Object.keys(out.metafile.inputs);
  const external = Object.values(out.metafile.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path));
  return { inputs, external };
}

describe("the server and the runner, apart", () => {
  it("the server's bundle reaches neither the Agent SDK nor the runner's git, agent or HTTP side", { timeout: 60_000 }, async () => {
    const { inputs, external } = await graph("api/boot.ts");
    expect(inputs.filter((i) => /api\/code\/runner\/(git|agent|app)\.ts$|api\/ai-runner\.ts$/.test(i))).toEqual([]);
    expect(external.filter((p) => p.startsWith("@anthropic-ai/claude-agent-sdk"))).toEqual([]);
    // It does reach the runner's client and the protocol both sides share.
    expect(inputs.some((i) => i.endsWith("api/code/runner/client.ts"))).toBe(true);
  });

  it("the runner's bundle reaches no database, credentials or session code", { timeout: 60_000 }, async () => {
    const { inputs, external } = await graph("api/ai-runner.ts");
    expect(inputs.filter((i) => /api\/(queries|routers|lib\/(crypto|secrets|session|env))\b/.test(i))).toEqual([]);
    expect(external.filter((p) => /^(pg|drizzle-orm|@electric-sql)/.test(p))).toEqual([]);
    expect(external).toContain("@anthropic-ai/claude-agent-sdk");
  });
});
