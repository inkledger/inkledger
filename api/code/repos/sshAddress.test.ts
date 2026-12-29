import { describe, expect, it } from "vitest";
import { assertSafeSshHost, parseSshAddress, SshAddressError } from "./sshAddress";

const problem = async (f: () => unknown) => {
  try {
    await f();
  } catch (e) {
    return e instanceof SshAddressError ? e.problem : "other";
  }
  return null;
};

describe("an SSH address", () => {
  it("both forms, written back as ssh:// with its port", () => {
    expect(parseSshAddress("git@github.com:acme/shop.git")).toEqual({ user: "git", host: "github.com", port: 22, path: "acme/shop.git", url: "ssh://git@github.com:22/acme/shop.git" });
    expect(parseSshAddress(" ssh://git@Git.Example.it:2222/team/backend ").url).toBe("ssh://git@git.example.it:2222/team/backend");
    expect(parseSshAddress("ssh://git@[fd00::5]/x.git").url).toBe("ssh://git@[fd00::5]:22/x.git");
    expect(parseSshAddress("git@10.0.0.7:/srv/git/app.git").path).toBe("srv/git/app.git");
  });

  it("refused: other protocols, options, traversal, spaces, bad ports, no user", async () => {
    for (const bad of [
      "https://github.com/acme/shop.git",
      "git://github.com/acme/shop.git",
      "file:///etc/passwd",
      "-oProxyCommand=sh git@x:y",
      "git@-oProxyCommand=sh:y",
      "ssh://git@host/../etc",
      "git@host:repo/-u.git",
      "ssh://git@host:0/x",
      "ssh://git@host:70000/x",
      "github.com:acme/shop.git",
      "git@host:a b",
      "ssh://git@host/x;rm",
      "ext::sh -c touch% /tmp/pwned",
      "",
    ])
      expect(await problem(() => parseSshAddress(bad)), bad).toBe("format");
  });
});

describe("an SSH host", () => {
  const resolve = (table: Record<string, string[]>) => async (h: string) => {
    if (!(h in table)) throw new Error("ENOTFOUND");
    return table[h];
  };
  const db = "postgres://inkledger:x@db-host.internal:5432/inkledger";
  const dns = resolve({ "git.example.it": ["10.1.2.3"], "db-host.internal": ["10.9.9.9"], "sneaky.example.it": ["10.9.9.9"], "meta.example.it": ["169.254.169.254"], "github.com": ["140.82.121.4"] });

  it("a company's git server on a private network, a public one: allowed", async () => {
    expect(await assertSafeSshHost("git.example.it", { databaseUrl: db, resolve: dns })).toEqual(["10.1.2.3"]);
    expect(await assertSafeSshHost("github.com", { databaseUrl: db, resolve: dns })).toEqual(["140.82.121.4"]);
  });

  it("refused: loopback, metadata, the server's neighbours, its database (by name or address); a name that doesn't resolve said apart", async () => {
    for (const h of ["127.0.0.1", "::1", "localhost", "db", "inkledger", "169.254.169.254", "meta.example.it", "db-host.internal", "sneaky.example.it", "0.0.0.0", "224.0.0.1"])
      expect(await problem(() => assertSafeSshHost(h, { databaseUrl: db, resolve: dns })), h).toBe("host");
    expect(await problem(() => assertSafeSshHost("nowhere.example.it", { databaseUrl: db, resolve: dns }))).toBe("unresolved");
  });
});
