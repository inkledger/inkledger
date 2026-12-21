import { describe, expect, it } from "vitest";
import { INVALID_REASONS, type InvalidSlot } from "@contracts/desk";
import { en } from "@contracts/i18n/en";
import { it as italian } from "@contracts/i18n/it";
import { invalidReasonKey } from "./invalidText";

const slot = (reason: string): InvalidSlot => ({ invalid: true, id: "1", reason, raw: {} });
const text = (tree: unknown, key: string): unknown => key.split(".").reduce<unknown>((node, part) => (typeof node === "object" && node !== null ? (node as Record<string, unknown>)[part] : undefined), tree);

describe("the words for an invalid pane", () => {
  it.each(INVALID_REASONS)("%s has its own text in every language", reason => {
    const key = invalidReasonKey(slot(reason));
    expect(key).toBe(`pages.desk.invalid.reason.${reason}`);
    expect(typeof text(en, key)).toBe("string");
    expect(typeof text(italian, key)).toBe("string");
  });

  it("reads a reason from a later version as the general one", () => {
    expect(invalidReasonKey(slot("from-the-future"))).toBe("pages.desk.invalid.reason.shape");
  });
});
