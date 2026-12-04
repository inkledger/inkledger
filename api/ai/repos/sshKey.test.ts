import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployKeyError, generateDeployKey, KEY_BEGIN, KEY_END, parseDeployKey, samePair } from "./sshKey";

const hasSshKeygen = (() => {
  try {
    execFileSync("ssh-keygen", ["-?"], { stdio: "ignore" });
    return true;
  } catch (e) {
    // ssh-keygen -? exits 1 after its usage: it is there.
    return (e as { status?: number }).status === 1;
  }
})();

const problem = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e instanceof DeployKeyError ? e.problem : "other";
  }
  return null;
};

describe("deploy keys", () => {
  it("a new key: OpenSSH's format, its public line and fingerprint, one pair", () => {
    const k = generateDeployKey("inkledger repo 1");
    expect(k.privateKey.startsWith(KEY_BEGIN + "\n") && k.privateKey.endsWith("\n" + KEY_END + "\n")).toBe(true);
    expect(k.privateKey.slice(KEY_BEGIN.length, -KEY_END.length - 1)).toMatch(/^\n[A-Za-z0-9+/=\n]+\n$/);
    expect(k.publicKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]+=* inkledger repo 1$/);
    expect(k.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(samePair(k.privateKey, k.publicKey)).toBe(true);
    expect(samePair(k.privateKey, generateDeployKey("x").publicKey)).toBe(false);
  });

  it("pasted back: the same public key and fingerprint (comment kept)", () => {
    const k = generateDeployKey("ci");
    const again = parseDeployKey(k.privateKey.replace(/\n/g, "\r\n"));
    expect(again.publicKey).toBe(k.publicKey);
    expect(again.fingerprint).toBe(k.fingerprint);
  });

  it("refused: not a key, a passphrase, a broken body", () => {
    expect(problem(() => parseDeployKey("hello"))).toBe("format");
    expect(problem(() => parseDeployKey(`${KEY_BEGIN}\n!!!\n${KEY_END}`))).toBe("format");
    const k = generateDeployKey("x");
    const lines = k.privateKey.trim().split("\n");
    const body = Buffer.from(lines.slice(1, -1).join(""), "base64");
    // "none" -> "aes256-ctr" is a passphrase-protected key.
    const enc = Buffer.concat([body.subarray(0, 15), Buffer.from([0, 0, 0, 10]), Buffer.from("aes256-ctr"), body.subarray(15 + 8)]);
    expect(problem(() => parseDeployKey(`${lines[0]}\n${enc.toString("base64")}\n${lines.at(-1)}`))).toBe("encrypted");
    const cut = body.subarray(0, body.length - 40);
    expect(problem(() => parseDeployKey(`${lines[0]}\n${cut.toString("base64")}\n${lines.at(-1)}`))).toBe("format");
  });

  it.skipIf(!hasSshKeygen)("ssh-keygen reads a new key: the same public key and fingerprint, no passphrase asked", () => {
    const dir = mkdtempSync(join(tmpdir(), "ikl-key-"));
    try {
      const k = generateDeployKey("check");
      const file = join(dir, "id");
      writeFileSync(file, k.privateKey, { mode: 0o600 });
      const pub = execFileSync("ssh-keygen", ["-y", "-P", "", "-f", file], { encoding: "utf8" }).trim();
      expect(pub.split(" ").slice(0, 2).join(" ")).toBe(k.publicKey.split(" ").slice(0, 2).join(" "));
      const fp = execFileSync("ssh-keygen", ["-l", "-f", file], { encoding: "utf8" });
      expect(fp).toContain(k.fingerprint);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasSshKeygen)("a key made by ssh-keygen is taken; one with a passphrase is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "ikl-key-"));
    try {
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "made-by-ssh-keygen", "-f", join(dir, "a")]);
      const k = parseDeployKey(readFileSync(join(dir, "a"), "utf8"));
      expect(k.publicKey).toBe(readFileSync(join(dir, "a.pub"), "utf8").trim());
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "secret-phrase", "-f", join(dir, "b")]);
      expect(problem(() => parseDeployKey(readFileSync(join(dir, "b"), "utf8")))).toBe("encrypted");
      execFileSync("ssh-keygen", ["-q", "-t", "rsa", "-b", "2048", "-N", "", "-f", join(dir, "c")]);
      expect(problem(() => parseDeployKey(readFileSync(join(dir, "c"), "utf8")))).toBe("type");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
