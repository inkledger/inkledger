// A plan's open questions forwarded into a chat (api/chat/workForward.ts, issue work plan section D): only
// someone who sees the plan forwards them; a member of the chat outside the plan's team answers one
// by replying to the card, and the question is answered, yet the plan itself stays hidden from them
// (NOT_FOUND); a stranger to the chat sees nothing of it; a work card made up by hand is refused.
import { beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = ":memory:";

const { connect, hold, one, person, q, team } = await import("../work/testFixtures");
const { flushAudit } = await import("../lib/audit");

type Who = Awaited<ReturnType<typeof person>>;
let ann: Who, bob: Who, carl: Who, eve: Who;
let thread = 0;
let n = 0;
const nonce = () => `fwd-nonce-${++n}`;

beforeAll(async () => {
  await (await import("../queries/connection")).resetDbForTests();
  ann = await person("Ann");
  bob = await person("Bob");
  carl = await person("Carl");
  eve = await person("Eve");
  // Ann and Bob share a team; Carl is in the chat only; Eve is in neither.
  await team("Core", ann.id, bob.id);
  await team("Elsewhere", carl.id, eve.id);
  for (const who of [ann, bob, carl, eve]) await hold(who.id, await connect(who.id), "APP-1");
  thread = (await one<{ id: number }>("INSERT INTO chat_threads (tracker_type, tracker_base, issue_remote_id, issue_key, created_by, created_at, last_message_at) VALUES ('jira', 'https://tracker.example', 'r-APP-1', 'APP-1', ?, 1, 1) RETURNING id", ann.id)).id;
  for (const who of [ann, carl]) await q("INSERT INTO chat_members (thread_id, user_id, role, joined_at) VALUES (?, ?, ?, 1)", thread, who.id, who === ann ? "owner" : "member");
});

/** A plan of Ann's on APP-1 with these questions asked: its id and the questions' ids. */
async function planWith(...questions: string[]) {
  const plan = await ann.c.work.savePlan({ issueKey: "APP-1", text: `Ann's secret plan ${++n}` });
  const asked = await ann.c.work.update({ id: plan.item.id, questions: { add: questions.map((text) => ({ text })) } });
  return { id: plan.item.id, q: asked.questions.map((x) => x.id) };
}

async function eventsOf(action: string) {
  await flushAudit();
  return q<{ actor_user_id: number; after: string | null }>("SELECT actor_user_id, after FROM audit_events WHERE action = ? ORDER BY id", action);
}

describe("forwarding a plan's open questions to a chat", () => {
  it("a member outside the team answers by reply and the question closes, but the plan stays NOT_FOUND to them", async () => {
    const plan = await planWith("Which export format?", "Who signs off?");
    const card = await ann.c.chat.forwardWork({ threadId: thread, planId: plan.id, questionIds: [plan.q[0]], note: "Can you help?", clientNonce: nonce() });
    expect(card.refs).toEqual([expect.objectContaining({ kind: "work", id: plan.id, questions: [{ id: plan.q[0], text: "Which export format?", state: "open" }] })]);
    expect(JSON.stringify(card)).not.toContain("secret plan");

    // Carl reads the card, not the plan.
    expect(await carl.c.chat.workCard({ messageId: card.id })).toEqual([{ planId: plan.id, canOpen: false, questions: [{ id: plan.q[0], state: "open", answeredByName: null, answeredAt: null }] }]);
    await expect(carl.c.work.item({ id: plan.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Nor may he forward it on: he doesn't see it.
    await expect(carl.c.chat.forwardWork({ threadId: thread, planId: plan.id, note: "", clientNonce: nonce() })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const reply = await carl.c.chat.answerWork({ messageId: card.id, planId: plan.id, questionId: plan.q[0], answer: "CSV", clientNonce: nonce() });
    expect(reply).toMatchObject({ replyTo: { id: card.id, authorId: ann.id }, body: "CSV" });
    // A question the card doesn't hold isn't answered from it.
    await expect(carl.c.chat.answerWork({ messageId: card.id, planId: plan.id, questionId: plan.q[1], answer: "Me", clientNonce: nonce() })).rejects.toMatchObject({ code: "NOT_FOUND" });

    const seen = await ann.c.work.item({ id: plan.id });
    expect(seen.questions.map((x) => [x.answer, x.answeredBy])).toEqual([
      ["CSV", carl.id],
      [null, null],
    ]);
    expect(await carl.c.chat.workCard({ messageId: card.id })).toEqual([{ planId: plan.id, canOpen: false, questions: [{ id: plan.q[0], state: "answered", answeredByName: "Carl", answeredAt: expect.any(Number) }] }]);
    expect((await ann.c.chat.workCard({ messageId: card.id }))[0].canOpen).toBe(true);
    await expect(carl.c.work.item({ id: plan.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Answered already: a second answer from the chat is refused.
    await expect(ann.c.chat.answerWork({ messageId: card.id, planId: plan.id, questionId: plan.q[0], answer: "XML", clientNonce: nonce() })).rejects.toMatchObject({ code: "CONFLICT" });

    expect((await eventsOf("work.question.forward")).map((e): unknown[] => [e.actor_user_id, JSON.parse(e.after ?? "{}")])).toContainEqual([ann.id, expect.objectContaining({ questions: 1, threadId: thread, messageId: card.id })]);
    expect((await eventsOf("work.question.answer")).map((e): unknown[] => [e.actor_user_id, JSON.parse(e.after ?? "{}")])).toContainEqual([carl.id, expect.objectContaining({ via: "chat", questionId: plan.q[0], messageId: reply.id })]);
  });

  it("an answer given in the chat is listed as given there", async () => {
    const plan = await planWith("Which day?");
    const card = await ann.c.chat.forwardWork({ threadId: thread, planId: plan.id, questionIds: [plan.q[0]], note: "", clientNonce: nonce() });
    await carl.c.chat.answerWork({ messageId: card.id, planId: plan.id, questionId: plan.q[0], answer: "Monday", clientNonce: nonce() });
    const listed = await ann.c.work.answers({ planId: plan.id });
    expect(listed.plans[0].questions.map((q) => [q.answer, q.via])).toEqual([["Monday", "chat"]]);
  });

  it("only open questions go, only from someone in the chat", async () => {
    const plan = await planWith("Open one?");
    // Bob sees the plan but isn't in the chat.
    await expect(bob.c.chat.forwardWork({ threadId: thread, planId: plan.id, note: "", clientNonce: nonce() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await ann.c.work.answerQuestion({ id: plan.id, questionId: plan.q[0], answer: "Yes" });
    await expect(ann.c.chat.forwardWork({ threadId: thread, planId: plan.id, note: "", clientNonce: nonce() })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(ann.c.chat.forwardWork({ threadId: thread, planId: plan.id, questionIds: [plan.q[0]], note: "", clientNonce: nonce() })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("a stranger to the chat sees nothing: not the card, not its states, no answer, no plan", async () => {
    const plan = await planWith("Hidden question?");
    const card = await ann.c.chat.forwardWork({ threadId: thread, planId: plan.id, note: "", clientNonce: nonce() });
    await expect(eve.c.chat.message({ messageId: card.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(eve.c.chat.workCard({ messageId: card.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(eve.c.chat.answerWork({ messageId: card.id, planId: plan.id, questionId: plan.q[0], answer: "Mine", clientNonce: nonce() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(eve.c.work.item({ id: plan.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await eve.c.work.answers({ issueKey: "APP-1" })).toMatchObject({ count: 0, plans: [] });
    expect((await ann.c.work.item({ id: plan.id })).questions[0].answer).toBeNull();
  });

  it("a work card made up by hand is refused by chat.send, and nothing is written", async () => {
    const plan = await planWith("Forged?");
    const before = (await q<{ c: number }>("SELECT count(*)::int AS c FROM chat_messages WHERE thread_id = ?", thread))[0].c;
    const forged = { kind: "work" as const, id: plan.id, number: 1, issueKey: "APP-1", topic: "", questions: [{ id: plan.q[0], text: "Forged?", state: "open" as const }] };
    await expect(carl.c.chat.send({ threadId: thread, body: "look", refs: [forged], clientNonce: nonce() })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(carl.c.chat.send({ threadId: thread, body: "Yes", refs: [{ ...forged, answerTo: plan.q[0] }], clientNonce: nonce() })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await q<{ c: number }>("SELECT count(*)::int AS c FROM chat_messages WHERE thread_id = ?", thread))[0].c).toBe(before);
    expect((await ann.c.work.item({ id: plan.id })).questions[0].answer).toBeNull();
  });
});
