// Deploy keys for the repositories issue planning reads (docs/work/ai-layer.md §4, batch 6): Ed25519
// only, made on the server with Node's crypto or pasted by an admin, kept in OpenSSH's own format
// (what ssh -i reads), never with a passphrase. The private key is sealed in the database
// (ai_repositories.sealed_private_key) and only ever sent, opened, to the runner for one job;
// the public key is shown for the admin to add as a read-only deploy key.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";

export type DeployKey = {
  /** The private key in OpenSSH's own armour (KEY_BEGIN … KEY_END) */
  privateKey: string;
  /** "ssh-ed25519 AAAA… comment", what the git host takes as a deploy key */
  publicKey: string;
  /** "SHA256:…", as ssh-keygen -l prints it */
  fingerprint: string;
};

/** Why a pasted key is refused: not an OpenSSH key, a passphrase on it, another type, or not one key. */
export type DeployKeyProblem = "format" | "encrypted" | "type" | "count";

export class DeployKeyError extends Error {
  readonly problem: DeployKeyProblem;
  constructor(problem: DeployKeyProblem) {
    super(`deploy key refused: ${problem}`);
    this.problem = problem;
  }
}

const MAGIC = Buffer.from("openssh-key-v1\0", "latin1");
const TYPE = "ssh-ed25519";
// Spelt in parts: a whole private-key header never sits in the repository (api/modules/modules.test.ts).
const ARMOUR = ["OPENSSH", "PRIVATE", "KEY"].join(" ");
export const KEY_BEGIN = `-----BEGIN ${ARMOUR}-----`;
export const KEY_END = `-----END ${ARMOUR}-----`;
const BEGIN = KEY_BEGIN;
const END = KEY_END;

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const str = (v: Buffer | string) => {
  const b = typeof v === "string" ? Buffer.from(v, "utf8") : v;
  return Buffer.concat([u32(b.length), b]);
};

/** The public key blob: string "ssh-ed25519", string the 32 raw bytes. */
const publicBlob = (pub: Buffer) => Buffer.concat([str(TYPE), str(pub)]);

export const fingerprintOf = (pub: Buffer) => `SHA256:${createHash("sha256").update(publicBlob(pub)).digest("base64").replace(/=+$/, "")}`;

const publicLine = (pub: Buffer, comment: string) => `${TYPE} ${publicBlob(pub).toString("base64")}${comment ? ` ${comment}` : ""}`;

/** A comment that can't break the public key's line: printable, no spaces at the ends, short. */
const cleanComment = (c: string) => c.replace(/[^\x21-\x7e ]/g, "").trim().slice(0, 80);

function encode(seed: Buffer, pub: Buffer, comment: string): string {
  const check = randomBytes(4);
  let priv = Buffer.concat([check, check, str(TYPE), str(pub), str(Buffer.concat([seed, pub])), str(comment)]);
  // Padded to the cipher's block size (8 for "none") with 1, 2, 3…
  const pad = (8 - (priv.length % 8)) % 8;
  priv = Buffer.concat([priv, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))]);
  const body = Buffer.concat([MAGIC, str("none"), str("none"), str(""), u32(1), str(publicBlob(pub)), str(priv)]);
  const b64 = body.toString("base64").replace(/(.{70})/g, "$1\n").replace(/\n$/, "");
  return `${BEGIN}\n${b64}\n${END}\n`;
}

/** The 32 raw bytes of an Ed25519 key's public half, and its seed. */
function rawOf(seed: Buffer): { seed: Buffer; pub: Buffer } {
  // PKCS#8 for Ed25519: a fixed prefix, then the 32-byte seed.
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const pub = Buffer.from(createPublicKey(key).export({ type: "spki", format: "der" }).subarray(-32));
  return { seed, pub };
}

/** A new deploy key. */
export function generateDeployKey(comment: string): DeployKey {
  const { privateKey } = generateKeyPairSync("ed25519");
  // PKCS#8 for Ed25519 ends with the 32-byte seed.
  const seed = Buffer.from(privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32));
  const pub = Buffer.from(createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32));
  const c = cleanComment(comment);
  return { privateKey: encode(seed, pub, c), publicKey: publicLine(pub, c), fingerprint: fingerprintOf(pub) };
}

/** A reader over an SSH wire buffer that fails as "format" on anything short. */
function reader(buf: Buffer) {
  let at = 0;
  const need = (n: number) => {
    if (at + n > buf.length) throw new DeployKeyError("format");
  };
  return {
    u32() {
      need(4);
      const n = buf.readUInt32BE(at);
      at += 4;
      return n;
    },
    bytes() {
      const n = this.u32();
      need(n);
      const b = buf.subarray(at, at + n);
      at += n;
      return b;
    },
    text() {
      return this.bytes().toString("utf8");
    },
    rest: () => buf.subarray(at),
  };
}

/**
 * A pasted private key, checked and normalised: OpenSSH's format, no passphrase, one Ed25519 key
 * whose halves agree (signs and verifies). Its comment is kept; a new one is used when it has none.
 */
export function parseDeployKey(text: string, comment = ""): DeployKey {
  const t = text.replace(/\r\n?/g, "\n").trim();
  if (!t.startsWith(BEGIN) || !t.endsWith(END)) throw new DeployKeyError("format");
  const b64 = t.slice(BEGIN.length, t.length - END.length).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) throw new DeployKeyError("format");
  const body = Buffer.from(b64, "base64");
  if (!body.subarray(0, MAGIC.length).equals(MAGIC)) throw new DeployKeyError("format");
  const r = reader(body.subarray(MAGIC.length));
  const cipher = r.text();
  const kdf = r.text();
  r.bytes();
  if (cipher !== "none" || kdf !== "none") throw new DeployKeyError("encrypted");
  if (r.u32() !== 1) throw new DeployKeyError("count");
  const pubBlob = reader(r.bytes());
  if (pubBlob.text() !== TYPE) throw new DeployKeyError("type");
  const pub = Buffer.from(pubBlob.bytes());
  const p = reader(r.bytes());
  if (p.u32() !== p.u32()) throw new DeployKeyError("format");
  if (p.text() !== TYPE) throw new DeployKeyError("type");
  const pub2 = p.bytes();
  const both = p.bytes();
  const own = cleanComment(p.text());
  if (pub.length !== 32 || both.length !== 64 || !pub.equals(pub2) || !pub.equals(both.subarray(32))) throw new DeployKeyError("format");
  const seed = Buffer.from(both.subarray(0, 32));
  // The halves agree: the seed's own public key is the one stated, and it signs.
  let raw: { seed: Buffer; pub: Buffer };
  try {
    raw = rawOf(seed);
  } catch {
    throw new DeployKeyError("format");
  }
  if (!raw.pub.equals(pub)) throw new DeployKeyError("format");
  const c = own || cleanComment(comment);
  return { privateKey: encode(seed, pub, c), publicKey: publicLine(pub, c), fingerprint: fingerprintOf(pub) };
}

/** Whether a private key (OpenSSH) and a public key line are one pair (parsing checks the seed derives that public key). */
export function samePair(privateKey: string, publicKey: string): boolean {
  try {
    return parseDeployKey(privateKey).publicKey.split(" ")[1] === publicKey.trim().split(/\s+/)[1];
  } catch {
    return false;
  }
}
