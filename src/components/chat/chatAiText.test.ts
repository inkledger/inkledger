// The AI in an issue chat in words (docs/work/ai-layer.md §8b): its events, why a member can't
// host it, why a turn failed, and a list's last line when the AI wrote it (withheld or not).
import { describe, expect, it, vi } from "vitest";
import type { ChatMemberView, ChatThreadView } from "@contracts/chat";

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: null }) }));

const { aiSystemText, failedText, hostProblemText } = await import("./chatAiText");
const { lastLine } = await import("./chatText");

const member = (userId: number, name: string): ChatMemberView => ({ userId, name, avatarUrl: null, role: userId === 1 ? "owner" : "member", lastReadId: 0, left: false });
const members = [member(1, "Ann"), member(2, "Bob")];

describe("the AI's events", () => {
  it("say who did what, and whose settings it works with", () => {
    expect(aiSystemText({ authorId: 2, ai: { kind: "joined", host: 1 } }, members, 9)).toBe("Bob brought in the AI: it works with Ann's code and settings");
    expect(aiSystemText({ authorId: 1, ai: { kind: "joined", host: 1 } }, members, 1)).toBe("You brought in the AI: it works with your code and settings");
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

  it("why a member can't host it, for every reason the server gives, and an unknown one", () => {
    for (const p of ["notMember", "noIssue", "ownKey", "off", "forbidden", "notAllowed", "noCredential", "noProvider", "noDesktop", "noScope", "optedOut", "budget"]) expect(hostProblemText(p)).not.toMatch(/^pages\./);
    expect(hostProblemText("ownKey")).toBe("would pay with their own key: only they can choose themselves");
    expect(hostProblemText("later")).toBe("can't host it now");
    expect(hostProblemText(null)).toBe("can't host it now");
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
