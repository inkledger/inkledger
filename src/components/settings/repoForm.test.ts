import { describe, expect, it } from "vitest";
import { addressFor, addressMove, asksAgain, emptyAccess, fieldOf, keyOf, readAddress, refusedField } from "./repoForm";

describe("the access as the server takes it", () => {
  it("a key made here, pasted, or another repository's", () => {
    expect(keyOf(emptyAccess("ssh"))).toEqual({ kind: "generate" });
    expect(keyOf({ ...emptyAccess("ssh"), source: "paste" })).toBeNull();
    expect(keyOf({ ...emptyAccess("ssh"), source: "paste", privateKey: "k" })).toEqual({ kind: "paste", privateKey: "k" });
    expect(keyOf({ ...emptyAccess("ssh"), source: "same" })).toBeNull();
    expect(keyOf({ ...emptyAccess("ssh"), source: "same", sameAs: 4 })).toEqual({ kind: "same", repositoryId: 4 });
  });

  it("a token with or without its user; a password always with one, never trimmed", () => {
    expect(keyOf({ ...emptyAccess("token"), secret: " " })).toBeNull();
    expect(keyOf({ ...emptyAccess("token"), secret: "t" })).toEqual({ kind: "token", user: null, secret: "t" });
    expect(keyOf({ ...emptyAccess("token"), user: " bot ", secret: "t" })).toEqual({ kind: "token", user: "bot", secret: "t" });
    expect(keyOf({ ...emptyAccess("password"), secret: "p" })).toBeNull();
    expect(keyOf({ ...emptyAccess("password"), user: "me", secret: " p " })).toEqual({ kind: "password", user: "me", secret: " p " });
  });
});

describe("the token or the password there is", () => {
  const kept = { accessKind: "token" as const };
  const still = { kind: "token" as const, move: "same" as const, ca: { mode: "keep" as const }, asked: false };
  it("is asked again before saving for another host, or another certificate authority", () => {
    expect(asksAgain(kept, still)).toBe(false);
    expect(asksAgain(kept, { ...still, move: "project" })).toBe(false);
    expect(asksAgain(kept, { ...still, move: "host" })).toBe(true);
    expect(asksAgain(kept, { ...still, ca: { mode: "paste", text: " " } })).toBe(false);
    expect(asksAgain(kept, { ...still, ca: { mode: "paste", text: "-----BEGIN CERTIFICATE-----" } })).toBe(true);
    expect(asksAgain(kept, { ...still, ca: { mode: "public" } })).toBe(true);
    expect(asksAgain(kept, { ...still, asked: true })).toBe(true);
  });
  it("isn't, for a new repository, another kind of access, or a deploy key", () => {
    expect(asksAgain(undefined, { ...still, move: "host" })).toBe(false);
    expect(asksAgain(kept, { ...still, kind: "password", move: "host" })).toBe(false);
    expect(asksAgain({ accessKind: "ssh" }, { ...still, kind: "ssh", move: "host" })).toBe(false);
  });
});

describe("the address", () => {
  it("a page of the browser is read as the address of the access chosen", () => {
    expect(readAddress("https://git.example.test/group/sub/shop/-/tree/main", "ssh")).toEqual({ kind: "link", url: "git@git.example.test:group/sub/shop.git", branch: "main", branches: [], name: "shop" });
    expect(readAddress("https://git.example.test/group/sub/shop/-/tree/main", "token")).toMatchObject({ url: "https://git.example.test/group/sub/shop.git" });
  });

  it("a branch that can be more than one is asked", () => {
    expect(readAddress("https://github.com/acme/shop/tree/feature/a", "ssh")).toMatchObject({ branch: null, branches: ["feature", "feature/a"] });
  });

  it("a link with a user or a token is a secret, and nothing of it comes back", () => {
    const found = readAddress("https://me:hunter2@git.example.test/group/shop.git", "token");
    expect(found).toEqual({ kind: "secret" });
    expect(readAddress("git@git.example.test:group/shop.git", "ssh")).toBeNull();
  });

  it("the same place written in two ways has not moved", () => {
    const kept = "ssh://git@git.example.test:22/team/shop.git";
    expect(addressMove(kept, "git@git.example.test:team/shop.git")).toBe("same");
    expect(addressMove(kept, "git@git.example.test:team/other.git")).toBe("project");
    expect(addressMove(kept, "git@other.example.test:team/shop.git")).toBe("host");
    expect(addressMove(kept, "ssh://git@git.example.test:2222/team/shop.git")).toBe("host");
    expect(addressMove(kept, "https://git.example.test/team/shop.git")).toBe("host");
    expect(addressMove("https://git.example.test/a/b.git", "https://git.example.test:443/a/b.git/")).toBe("same");
  });

  it("changing the kind of access rewrites it, and leaves alone what it can't read", () => {
    expect(addressFor("ssh://git@git.example.test:2222/team/shop.git", "token")).toBe("https://git.example.test/team/shop.git");
    expect(addressFor("https://git.example.test/team/shop.git", "ssh")).toBe("git@git.example.test:team/shop.git");
    expect(addressFor("git@git.example.test:team/shop.git", "ssh")).toBe("git@git.example.test:team/shop.git");
    expect(addressFor("shop", "token")).toBe("shop");
  });
});

describe("a refusal goes beside its field", () => {
  it("by problem, and by the field a refused call named", () => {
    expect(fieldOf("linkBranch")).toBe("branch");
    expect(fieldOf("certificate")).toBe("ca");
    expect(fieldOf("sharedKey")).toBeNull();
    expect(refusedField({ data: { fields: { "key.secret": "no" } } })).toBe("secret");
    expect(refusedField({ data: { fields: { branch: "no" } } })).toBe("branch");
    expect(refusedField({ data: {} })).toBeNull();
  });
});
