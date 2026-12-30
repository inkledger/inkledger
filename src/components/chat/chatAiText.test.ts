// The AI's lines in older chats, in words: its events, why a turn failed, and a list's last line
// when the AI wrote it (withheld or not).
import { describe, expect, it, vi } from "vitest";
import { AI_REFUSALS } from "@contracts/ai";
import type { ChatMemberView, ChatThreadView } from "@contracts/chat";

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: null }) }));

const { aiSystemText, failedText } = await import("./chatAiText");
const { lastLine } = await import("./chatText");

const member = (userId: number, name: string): ChatMemberView => ({ userId, name, avatarUrl: null, role: userId === 1 ? "owner" : "member", lastReadId: 0, left: false });
const members = [member(1, "Ann"), member(2, "Bob")];

describe("the AI's events", () => {
  it("say who did what, and whose settings it works with", () => {
    expect(aiSystemText({ authorId: 2, ai: { kind: "joined", host: 1 } }, members, 9)).toBe("Bob brought in the AI: it works with Ann's code and settings");
    expect(aiSystemText({ authorId: 1, ai: { kind: "joined", host: 1 } }, members, 1)).toBe("You brought in the AI: it works with your code and settings");
    expect(aiSystemText({ authorId: 1, ai: { kind: "joined", host: 1 } }, members, 2)).toBe("Ann brought in the AI: it works with their own code and settings");
    expect(aiSystemText({ authorId: 2, ai: { kind: "host", host: 1 } }, members, 1)).toBe("Bob made the AI work with your code and settings");
    expect(aiSystemText({ authorId: 2, ai: { kind: "joined", host: null } }, members, 2)).toBe("You brought in the AI");
    expect(aiSystemText({ authorId: 1, ai: { kind: "host", host: 2 } }, members, 9)).toBe("Ann made the AI work with Bob's code and settings");
    expect(aiSystemText({ authorId: 1, ai: { kind: "left", why: "hostLeft" } }, members, 1)).toBe("The AI left with you");
    expect(aiSystemText({ authorId: 2, ai: { kind: "left", why: "removed" } }, members, 9)).toBe("Bob sent the AI away");
    expect(aiSystemText({ authorId: 1, ai: { kind: "left", why: "hostLeft" } }, members, 9)).toBe("The AI left with Ann");
    expect(aiSystemText({ authorId: 1, ai: null }, members, 9)).toBeNull();
  });

  it("a failed turn says why: the run's error, a refusal about its host, a stop, or general words", () => {
    expect(aiSystemText({ authorId: null, ai: { kind: "failed", problem: "badOutput" } }, members, 9)).toBe("The AI couldn't answer: the model's answer wasn't a usable plan");
    expect(failedText("budget")).toBe("their AI allowance is used up");
    expect(failedText("cancelled")).toBe("it was stopped");
    expect(failedText("something new")).toBe("something went wrong");
  });

  it("a turn refused about its host says why, for every reason the server gave", () => {
    expect(Object.fromEntries(AI_REFUSALS.map(p => [p, failedText(p)]))).toEqual({
      off: "AI is turned off on this server",
      forbidden: "can't use AI features",
      notAllowed: "their AI settings don't include the AI in chats",
      noCredential: "has no way to pay for it set up",
      noProvider: "nothing can run it on this server yet",
      noDesktop: "runs it with their own Claude Code: the desktop app hasn't been seen yet",
      noScope: "issue planning isn't set up for this project",
      optedOut: "turned it off",
      budget: "their AI allowance is used up",
    });
    // Codes that refuse no turn: general words.
    for (const p of ["notMember", "noIssue", "ownKey", "unknown"]) expect(failedText(p)).toBe("something went wrong");
  });
});

describe("a chat's last line in a list", () => {
  const thread = (last: ChatThreadView["last"]) => ({ members, last });
  it("the AI's words are named as the AI; withheld, it only says that it wrote", () => {
    expect(lastLine(thread({ id: 5, authorId: null, preview: "1. Which limit?", at: 1, kind: "text", files: 0, ai: true }), 1)).toBe("AI: 1. Which limit?");
    expect(lastLine(thread({ id: 5, authorId: null, preview: "", at: 1, kind: "text", files: 0, ai: true }), 2)).toBe("AI: The AI wrote a message");
    expect(lastLine(thread({ id: 6, authorId: 2, preview: "Hi", at: 1, kind: "text", files: 0, ai: false }), 1)).toBe("Hi");
  });
});
