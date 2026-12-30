import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { linkCredential, readRepoLink } from "@contracts/code";
import { certificateFor } from "../runner/httpsSim";
import { certificatesOf, parseCa } from "./caCertificate";
import { HttpsAddressError, parseHttpsAddress } from "./httpsAddress";

const over = (raw: string, kind: "ssh" | "token" = "token") => readRepoLink(raw, kind);
const one = (url: string, branch: string | null = null) => ({ ok: true, url, branch, branches: [] });

describe("a link copied from the browser", () => {
  it("on a GitLab of one's own is the whole path, at any depth", () => {
    expect(over("https://git.example.test/a/b/c/shop")).toEqual(one("https://git.example.test/a/b/c/shop.git"));
    expect(over("https://git.example.test:8443/a/b/c/shop/-/issues?x=1")).toEqual(one("https://git.example.test:8443/a/b/c/shop.git"));
    expect(over("https://git.example.test/a/b/c/shop", "ssh")).toEqual(one("git@git.example.test:a/b/c/shop.git"));
    expect(over("https://git.example.test/a/b/c/shop.git")).toEqual(one("https://git.example.test/a/b/c/shop.git"));
  });

  it("elsewhere stops where the page begins", () => {
    expect(over("https://github.com/acme/shop/pulls")).toEqual(one("https://github.com/acme/shop.git"));
    expect(over("https://github.com/acme/shop/tree/main")).toEqual(one("https://github.com/acme/shop.git", "main"));
    expect(over("https://hub.example.test/acme/shop/blob/main/app.ts")).toEqual(one("https://hub.example.test/acme/shop.git", "main"));
    expect(over("https://tea.example.test/acme/shop/src/branch/main")).toEqual(one("https://tea.example.test/acme/shop.git", "main"));
    expect(over("https://tea.example.test/acme/shop/src/commit/abc/x.ts")).toEqual(one("https://tea.example.test/acme/shop.git"));
    expect(over("https://dev.example.test/org/proj/_git/shop")).toEqual(one("https://dev.example.test/org/proj/_git/shop"));
  });

  it("a branch with a slash can't be told from a folder: the ones it can be, to be asked", () => {
    expect(over("https://git.example.test/a/b/shop/-/tree/feature/new/api")).toEqual({ ok: true, url: "https://git.example.test/a/b/shop.git", branch: null, branches: ["feature", "feature/new", "feature/new/api"] });
    expect(over("https://git.example.test/a/shop/-/blob/fix/one/app.ts")).toMatchObject({ branch: null, branches: ["fix", "fix/one"] });
  });

  it("with a user or a token in it is refused, without saying it back; what isn't a link is nothing", () => {
    for (const bad of ["https://jo:SENTINEL@git.example.test/a/b", "https://SENTINEL@git.example.test/a/b.git", "https://git.example.test/a/b?private_token=SENTINEL", "https://git.example.test/a/b#access_token=SENTINEL", "ssh://git:SENTINEL@h/x.git"]) expect(over(bad), bad).toEqual({ ok: false, problem: "linkSecret" });
    for (const fine of ["git@h:a/b.git", "ssh://git@h:22/a/b.git", "https://h/a/@me/b"]) expect(linkCredential(fine), fine).toBe(false);
    for (const none of ["git@h:a/b.git", "ftp://h/a/b", "shop", "https://h/only"]) expect(over(none), none).toBeNull();
  });
});

describe("an HTTPS address", () => {
  it("in one form, its port only when it is another", () => {
    expect(parseHttpsAddress(" https://Git.Example.test:443/a/b.git/ ")).toEqual({ host: "git.example.test", port: 443, url: "https://git.example.test/a/b.git" });
    expect(parseHttpsAddress("https://[fd00::5]:8443/a.git")).toEqual({ host: "fd00::5", port: 8443, url: "https://[fd00::5]:8443/a.git" });
  });
  it("refused: no TLS, a user, a query, a way out, an option", () => {
    const problem = (raw: string) => {
      try {
        parseHttpsAddress(raw);
        return null;
      } catch (e) {
        return e instanceof HttpsAddressError ? e.problem : "other";
      }
    };
    for (const bad of ["http://h/a.git", "https://h", "https://h/", "https://h/a?x=1", "https://h/../a", "https://h/a//b", "https://h/-u/a", "https://h:0/a", "https://h:70000/a", "https://-h/a", "https://h/a b", "git@h:a.git"]) expect(problem(bad), bad).toBe("format");
    expect(problem("https://jo:SENTINEL@h/a.git")).toBe("credential");
  });
});

describe("the certificates of an authority", () => {
  it("certificates and nothing else, never a private key; whose and until when", () => {
    const dir = mkdtempSync(join(tmpdir(), "ikl-ca-"));
    try {
      const { ca, cert } = certificateFor(dir, "git.example.test");
      const both = parseCa(`${ca}\r\n${cert}`);
      expect(certificatesOf(both).map((c) => c.expiresAt)).toEqual([ca, cert].map((c) => Date.parse(new X509Certificate(c).validTo)));
      expect(certificatesOf(both)[0].subject).toBe("CN=Throwaway authority");
      expect(parseCa(ca + readFileSync(join(dir, "ca.key"), "utf8"))).toBeNull();
      expect(parseCa(`note\n${ca}`)).toBeNull();
      expect(parseCa("")).toBeNull();
      expect(parseCa(ca.replace(/[A-Za-z]{20}/, "AAAAAAAAAAAAAAAAAAAA"))).toBeNull();
      expect(certificatesOf(null)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
