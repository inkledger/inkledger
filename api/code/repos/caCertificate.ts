// The certificate authority of an internal git host (docs/work/reference-code.md): one or more
// certificates in PEM and nothing else, never a private key. For its repository it takes the place of
// the public authorities (runner/https.ts).
import { X509Certificate } from "node:crypto";
import type { RepoCertificate } from "@contracts/code";

const BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g;

/** The certificates pasted, written back in one form; null: not certificates, or something else beside them. */
export function parseCa(text: string): string | null {
  const blocks = text.match(BLOCK) ?? [];
  if (blocks.length === 0 || blocks.length > 20 || text.replace(BLOCK, "").trim() !== "") return null;
  try {
    return blocks.map((b) => new X509Certificate(b).toString().trim() + "\n").join("");
  } catch {
    return null;
  }
}

/** Whose they are and until when, to be shown. */
export function certificatesOf(pem: string | null): RepoCertificate[] {
  return (pem?.match(BLOCK) ?? []).flatMap((b) => {
    try {
      const c = new X509Certificate(b);
      return [{ subject: (c.subject ?? "").split("\n").join(", "), expiresAt: Date.parse(c.validTo) }];
    } catch {
      return [];
    }
  });
}
