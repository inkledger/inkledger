import { describe, expect, it } from "vitest";
import { afterAdding } from "./draft";

const card = (patchId: string) => ({ patch: { patchId }, reason: patchId });

describe("a suggestion added to the draft", () => {
  // The card stayed with its button on: a second press added the same change again.
  it("leaves the list once added", () => {
    expect(afterAdding([card("a"), card("b")], card("a"), true)).toEqual([card("b")]);
  });

  it("stays to add again when the draft refused it", () => {
    expect(afterAdding([card("a"), card("b")], card("a"), false)).toEqual([card("a"), card("b")]);
  });
});
