import { describe, expect, it } from "vitest";
import { AGENT_BUCKETS, classifyAgentSample, clipTo, emptyBuckets, GROUP_OF, headline, uncovered, unionSeconds, sumSeconds, type AgentSpan } from "./agentActivity";

describe("a sample's bucket", () => {
  it("follows the rules in order", () => {
    // Idle input: Claude's turn is a wait, else nobody is there.
    expect(classifyAgentSample("claude", 300, "session")).toBe("waiting");
    expect(classifyAgentSample("you", 300, "other")).toBe("idle");
    expect(classifyAgentSample("unknown", 300, "unknown")).toBe("idle");
    // The session's app wins (even when also marked testing: the caller says "session").
    expect(classifyAgentSample("claude", 5, "session")).toBe("following");
    expect(classifyAgentSample("you", 5, "session")).toBe("you");
    expect(classifyAgentSample("unknown", 5, "session")).toBe("unknown");
    expect(classifyAgentSample("claude", 5, "testing")).toBe("testing");
    expect(classifyAgentSample("you", 5, "other")).toBe("elsewhere");
    expect(classifyAgentSample("you", 5, "unknown")).toBe("unknown");
    // Two minutes without input is still reading.
    expect(classifyAgentSample("you", 119, "session")).toBe("you");
    expect(classifyAgentSample("you", 120, "session")).toBe("idle");
  });
});

describe("stretches", () => {
  it("count an instant once across issues, the developer's work first", () => {
    const s = unionSeconds([
      { from: 0, to: 10_000, bucket: "waiting" },
      { from: 5_000, to: 15_000, bucket: "you" },
    ]);
    expect(s.you).toBe(10);
    expect(s.waiting).toBe(5);
    expect(sumSeconds([{ from: 0, to: 10_000, bucket: "waiting" }, { from: 5_000, to: 15_000, bucket: "you" }]).waiting).toBe(10);
  });

  it("cut to windows and around what is covered", () => {
    expect(clipTo(0, 100, [{ from: 10, to: 20 }, { from: 90, to: 200 }, { from: 300, to: 400 }])).toEqual([{ from: 10, to: 20 }, { from: 90, to: 100 }]);
    expect(uncovered(0, 100, [{ from: 50, to: 60 }, { from: 10, to: 20 }])).toEqual([{ from: 0, to: 10 }, { from: 20, to: 50 }, { from: 60, to: 100 }]);
    expect(uncovered(0, 100, [{ from: -5, to: 200 }])).toEqual([]);
  });

  it("make a headline of the user's work and Claude's alone", () => {
    expect(headline(emptyBuckets())).toBeNull();
    expect(headline({ ...emptyBuckets(), you: 30, following: 10, waiting: 60, elsewhere: 500 })).toEqual({ you: 40, claude: 60 });
  });
});

describe("the union of many stretches", () => {
  /** The rule as written (each piece between two edges goes to the first stretch of the highest group over it), quadratic. */
  const byRule = (spans: readonly AgentSpan[]) => {
    const order = ["developer", "claude", "elsewhere", "idle", "unknown"];
    const out = emptyBuckets();
    const edges = [...new Set(spans.flatMap(s => [s.from, s.to]))].sort((a, b) => a - b);
    for (let i = 0; i + 1 < edges.length; i++) {
      let best: AgentSpan["bucket"] | null = null;
      for (const s of spans) if (s.from <= edges[i] && s.to >= edges[i + 1] && (best === null || order.indexOf(GROUP_OF[s.bucket]) < order.indexOf(GROUP_OF[best]))) best = s.bucket;
      if (best) out[best] += (edges[i + 1] - edges[i]) / 1000;
    }
    for (const k of AGENT_BUCKETS) out[k] = Math.round(out[k]);
    return out;
  };
  /** A seeded generator: the same stretches on every run. */
  const random = (seed: number) => () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);

  it("gives what the rule gives, ties and empty stretches included", () => {
    const next = random(7);
    for (let round = 0; round < 200; round++) {
      const spans = Array.from({ length: 1 + Math.floor(next() * 12) }, () => {
        const from = Math.floor(next() * 40) * 1000;
        return { from, to: from + Math.floor(next() * 20 - 2) * 1000, bucket: AGENT_BUCKETS[Math.floor(next() * AGENT_BUCKETS.length)] };
      });
      expect(unionSeconds(spans)).toEqual(byRule(spans));
    }
  });

  // A month of a heavy user's stretches: answered at once, not in a time that grows with their square.
  it("answers for tens of thousands of stretches at once", () => {
    const spans = Array.from({ length: 40_000 }, (_, i) => ({ from: i * 5_000, to: i * 5_000 + 7_500, bucket: AGENT_BUCKETS[i % AGENT_BUCKETS.length] }));
    const started = performance.now();
    const s = unionSeconds(spans);
    expect(performance.now() - started).toBeLessThan(1_000);
    // Overlaps count once: 5 s a stretch, the last one whole (each bucket rounded on its own).
    expect(Math.abs(Object.values(s).reduce((a, b) => a + b, 0) - (40_000 * 5 + 2.5))).toBeLessThan(AGENT_BUCKETS.length);
  });
});
