import { describe, expect, it } from "vitest";
import { personName } from "./personName";

// One way to name a person in Settings › AI and its keys, written once.
describe("personName", () => {
  it("is the display name, else the username, else nothing", () => {
    expect(personName({ displayName: "Mario Rossi", username: "mrossi" })).toBe("Mario Rossi");
    expect(personName({ displayName: "", username: "mrossi" })).toBe("mrossi");
    expect(personName({ displayName: null, username: null })).toBe("");
  });
});
