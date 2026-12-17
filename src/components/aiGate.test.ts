// Every control that calls a model draws only for an account whose AI policy has it
// (docs/work/ai-layer.md §2); the helpers that call none (copy for a model, paste back) stay for all.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { perFeature, type AiFeature, type AiStatus } from "@contracts/ai";
import type { Permission } from "@contracts/accounts";
import { fakeTrpc, fakeWindow, type FakeQuery } from "@/lib/testing/fakeTrpc";

const queries: Record<string, FakeQuery> = {};
let allowed: AiFeature[] = [];
let permissions: Permission[] = [];
let aiOn: boolean | undefined = true;
vi.mock("@/lib/trpc", () => ({ trpc: fakeTrpc(queries) }));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: 1, permissions, ai: { enabled: aiOn, features: perFeature(f => allowed.includes(f)) } } }) }));
vi.mock("@/lib/workspace/context", () => ({ useWorkspace: () => ({ scope: { kind: "user" }, workspace: { placements: [] } }) }));
vi.stubGlobal("window", fakeWindow());

const { NoteDiary } = await import("./notes/NoteDiary");
const { MarkdownToolbar } = await import("./notes/MarkdownToolbar");
const { DeskChat } = await import("./desk/DeskChat");
const { default: PlannerPanel } = await import("./settings/sections/PlannerPanel");
const { default: AiSection } = await import("./settings/sections/Ai");

const ready = { payMode: "localModel" as const, provider: "ollama" as const, leavesNetwork: false };
const status = (over: Partial<AiStatus["features"]> = {}): AiStatus => ({ features: { ...perFeature(() => ready), ...over } });
const inRouter = (el: ReturnType<typeof createElement>) => renderToString(createElement(MemoryRouter, { initialEntries: ["/notes/diary"] }, el));
const noop = () => {};

beforeEach(() => {
  for (const k of Object.keys(queries)) delete queries[k];
  queries["ai.status"] = { data: status() };
  allowed = [];
  permissions = [];
  aiOn = true;
});

describe("the diary", () => {
  it("without the summary in the account's policy: no Write a report or timeline, Copy for model still there", () => {
    const html = inRouter(createElement(NoteDiary));
    expect(html).not.toContain("Write a report");
    expect(html).not.toContain("Write a timeline");
    expect(html).toContain("Copy for model");
  });

  it("with it and a model on: both, beside Copy for model", () => {
    allowed = ["summary"];
    const html = inRouter(createElement(NoteDiary));
    expect(html).toContain("Write a report");
    expect(html).toContain("Write a timeline");
    expect(html).toContain("Copy for model");
  });

  it("with it but the model off: today's page, Copy for model only", () => {
    allowed = ["summary"];
    queries["ai.status"] = { data: status({ summary: { refusal: "off" } }) };
    const html = inRouter(createElement(NoteDiary));
    expect(html).not.toContain("Write a report");
    expect(html).toContain("Copy for model");
  });
});

describe("a note's toolbar", () => {
  const toolbar = (tidyByHand: boolean) =>
    renderToString(
      createElement(MarkdownToolbar, { apply: noop, undo: noop, redo: noop, canUndo: false, canRedo: false, preview: false, togglePreview: noop, onSave: noop, saving: false, dirty: false, onTidy: noop, tidyByHand }),
    );

  it("an account without note tidy: no Tidy up with AI, the copy for another model in its place", () => {
    const html = toolbar(true);
    expect(html).not.toContain("Tidy up with AI");
    expect(html).toContain("Tidy up with another model");
  });

  it("an account with it: Tidy up with AI", () => {
    expect(toolbar(false)).toContain("Tidy up with AI");
  });
});

describe("the Desk's chat", () => {
  it("draws nothing for an account whose policy hasn't it", () => {
    expect(renderToString(createElement(DeskChat, { panes: [], focused: null, docked: true, onClose: noop }))).toBe("");
  });
});

describe("the layout planner", () => {
  it("without the planner in the policy: plain suggestions only, no model's refinement nor request in words", () => {
    const html = renderToString(createElement(PlannerPanel, { part: "suggest", draft: null, onPatch: () => Promise.resolve(false), onRestore: noop }));
    expect(html).toContain("Suggest");
    expect(html).not.toContain("Refine with local AI");
    expect(html).not.toContain("Preview with local AI");
  });

  it("with it: both", () => {
    allowed = ["planner"];
    const html = renderToString(createElement(PlannerPanel, { part: "suggest", draft: null, onPatch: () => Promise.resolve(false), onRestore: noop }));
    expect(html).toContain("Refine with local AI");
    expect(html).toContain("Preview with local AI");
  });
});

describe("Settings › AI", () => {
  it("My AI: one plain line per feature, with the next step where it doesn't run", () => {
    permissions = ["useAi"];
    queries["ai.status"] = { data: status({ deskChat: { refusal: "notAllowed" }, planning: { refusal: "notAllowed" }, chatAgent: { refusal: "notAllowed" } }) };
    queries["ai.me.get"] = { data: { autoPlanOptOut: false, localSeenAt: null, localVersion: null, policy: null, policySource: "none", personalKey: null, orgKey: null, usage: { month: "2026-12", runs: 0, byPayer: [] } } };
    const html = renderToString(createElement(AiSection));
    expect(html).toContain("Note tidy — local model");
    expect(html).toContain("Desk chat — not enabled: ask an administrator");
    expect(html).toContain("Issue planning — not enabled: ask an administrator");
    expect(html).toContain("AI in the issue chat — not enabled: ask an administrator");
    expect(html).not.toContain("not available yet");
    // Not an administrator: neither the server's switch nor the policies.
    expect(html).not.toContain("AI on this server");
    expect(html).not.toContain("Policies");
    expect(html).not.toContain("Issue planning scopes");
  });

  it("issue planning in words: run by the simulator, or waiting for the desktop app", () => {
    permissions = ["useAi"];
    queries["ai.me.get"] = { data: { autoPlanOptOut: false, localSeenAt: null, localVersion: null, policy: null, policySource: "none", personalKey: null, orgKey: null, usage: { month: "2026-12", runs: 0, byPayer: [] } } };
    queries["ai.status"] = { data: status({ planning: { payMode: "simulator", provider: "simulator", leavesNetwork: false } }) };
    expect(renderToString(createElement(AiSection))).toContain("Issue planning — simulator (tests)");
    queries["ai.status"] = { data: status({ planning: { payMode: "localClaude", provider: "claudeCode", leavesNetwork: true } }) };
    expect(renderToString(createElement(AiSection))).toContain("Issue planning — with your own Claude Code on this computer (desktop app); the issue and its code are read by Claude (Anthropic)");
    queries["ai.status"] = { data: status({ planning: { refusal: "noDesktop" } }) };
    expect(renderToString(createElement(AiSection))).toContain("Issue planning — needs the desktop app with Claude Code: not seen yet");
  });

  it("an administrator without useAi: the switch and the local model, no My AI", () => {
    permissions = ["manageServer"];
    queries["ai.admin.get"] = {
      data: { enabled: true, providers: { ollama: { enabled: true } }, effective: { ollama: { enabled: true, url: null, model: "m", chatModel: "c", allowPublic: false, refusal: "unset" }, claude: { enabled: false, model: "claude-opus-5-5", effort: "medium" } }, budgets: { runsPerUserDay: null, unitsPerUserMonth: null, unitsPerOrgKeyMonth: null, orgUnitsMonth: null }, orgMonthUnits: 0 },
    };
    const html = renderToString(createElement(AiSection));
    expect(html).toContain("AI on this server");
    expect(html).toContain("Local model (Ollama)");
    expect(html).toContain("No address is set.");
    expect(html).not.toContain("My AI");
    expect(html).toContain("Issue planning scopes");
    expect(html).toContain("Issue planning runs");
    // Batch 5: Claude as a provider (off), the organisation's keys and the budgets.
    expect(html).toContain("Claude (Anthropic)");
    expect(html).toContain("Organisation keys");
    expect(html).toContain("AI budgets");
    expect(html).not.toContain("sk-ant");
  });

  it("My AI with a policy that lets the person pay: their key (only its last four characters), the organisation's key, what they used", () => {
    permissions = ["useAi"];
    allowed = ["tidy"];
    const policy = { modes: ["personal"], features: perFeature(f => (f === "tidy" ? { allowed: true, modes: ["personal"] } : { allowed: false, modes: [] })), planningTrigger: "manual", budgets: null };
    const me = { autoPlanOptOut: false, localSeenAt: null, localVersion: null, policy, policySource: "user", personalKey: null, orgKey: null, usage: { month: "2026-12", runs: 0, byPayer: [] } };
    queries["ai.status"] = { data: status({ tidy: { refusal: "noCredential" } }) };
    queries["ai.me.get"] = { data: me };
    let html = renderToString(createElement(AiSection));
    expect(html).toContain("Your Claude API key");
    expect(html).toContain("Test and save");
    expect(html).toContain("Note tidy — add your own Claude API key below");
    expect(html).toContain("No AI runs this month.");
    queries["ai.status"] = { data: status({ tidy: { payMode: "personal", provider: "claude", leavesNetwork: true } }) };
    queries["ai.me.get"] = {
      data: { ...me, personalKey: { last4: "wxyz", verifiedAt: Date.UTC(2026, 11, 4) }, orgKey: { name: "Team Web", disabled: false }, usage: { month: "2026-12", runs: 3, byPayer: [{ paidBy: "personal", runs: 3, units: 12500 }] } },
    };
    html = renderToString(createElement(AiSection));
    expect(html).toContain("Saved: ending in wxyz");
    expect(html).toContain("Note tidy — Claude with your own API key; what it reads leaves this network");
    expect(html).toContain("organisation key “Team Web”");
    expect(html).toMatch(/This month: 3 runs, 12.500 tokens\./);
    expect(html).toMatch(/Your key: 3 runs, 12.500 tokens/);
  });
});

describe("with the server's AI switch off (auth.me: every feature false)", () => {
  beforeEach(() => {
    aiOn = false;
    allowed = [];
  });

  it("the Desk chat draws nothing and the planner offers plain suggestions only", () => {
    expect(renderToString(createElement(DeskChat, { panes: [], focused: null, docked: true, onClose: noop }))).toBe("");
    const html = renderToString(createElement(PlannerPanel, { part: "suggest", draft: null, onPatch: () => Promise.resolve(false), onRestore: noop }));
    expect(html).not.toContain("Refine with local AI");
  });

  it("the diary keeps Copy for model and the note toolbar its copy-by-hand tidy", () => {
    const diary = inRouter(createElement(NoteDiary));
    expect(diary).not.toContain("Write a report");
    expect(diary).toContain("Copy for model");
    const toolbar = renderToString(
      createElement(MarkdownToolbar, { apply: noop, undo: noop, redo: noop, canUndo: false, canRedo: false, preview: false, togglePreview: noop, onSave: noop, saving: false, dirty: false, onTidy: noop, tidyByHand: true }),
    );
    expect(toolbar).toContain("Tidy up with another model");
  });

  it("Settings › AI: no My AI even for an account with useAi, the switch for who manages the server", () => {
    permissions = ["useAi", "manageServer"];
    queries["ai.admin.get"] = {
      data: { enabled: false, providers: { ollama: { enabled: true } }, effective: { ollama: { enabled: true, url: null, model: "m", chatModel: "c", allowPublic: false, refusal: "unset" }, claude: { enabled: false, model: "claude-opus-5-5", effort: "medium" } }, budgets: { runsPerUserDay: null, unitsPerUserMonth: null, unitsPerOrgKeyMonth: null, orgUnitsMonth: null }, orgMonthUnits: 0 },
    };
    const html = renderToString(createElement(AiSection));
    expect(html).toContain("AI on this server");
    expect(html).not.toContain("My AI");
  });
});
