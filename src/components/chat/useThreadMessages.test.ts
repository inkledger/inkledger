import { describe, it, expect } from "vitest";
import type { ChatMessageView } from "@contracts/chat";
import { patchOne } from "./useThreadMessages";

/** One message read again after a change (useThreadMessages refreshOne): its copy, and the answers that quote it. */
const msg = (id: number, over: Partial<ChatMessageView> = {}): ChatMessageView => ({
  id,
  threadId: 1,
  authorId: 2,
  kind: "text",
  body: "line " + id,
  doc: null,
  system: null,
  refs: [],
  files: [],
  replyTo: null,
  ai: null,
  reactions: [],
  jiraCommentId: null,
  clientNonce: null,
  createdAt: id,
  editedAt: null,
  deleted: false,
  ...over,
});

describe("patchOne", () => {
  it("swaps in the new copy and words the answers to it as the server does", () => {
    const answer = msg(3, { replyTo: { id: 1, authorId: 2, preview: "line 1", deleted: false, ai: false } });
    const list = [msg(1), msg(2), answer];
    const edited = msg(1, { body: "**now** this", editedAt: 9 });
    const out = patchOne(list, edited);
    expect(out[0]).toBe(edited);
    expect(out[1]).toBe(list[1]);
    expect(out[2].replyTo).toEqual({ id: 1, authorId: 2, preview: "now this", deleted: false, ai: false });
    const removed = patchOne(out, msg(1, { body: "", deleted: true }));
    expect(removed[2].replyTo).toEqual({ id: 1, authorId: 2, preview: "", deleted: true, ai: false });
  });

  it("leaves the list as it is when the message is neither loaded nor answered here", () => {
    const list = [msg(1), msg(2)];
    expect(patchOne(list, msg(7, { body: "elsewhere" }))).toBe(list);
  });
});
