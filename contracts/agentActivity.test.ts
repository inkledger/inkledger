import { describe, expect, it } from "vitest";
import { classifyAgentSample, clipTo, emptyBuckets, headline, uncovered, unionSeconds, sumSeconds } from "./agentActivity";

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
