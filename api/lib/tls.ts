import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createSecureContext } from "node:tls";

const WARN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const RENEW = "run `pnpm https cert` on the Docker host, then `docker restart inkledger`";
/** A certificate a proxy in front serves (CERT_WATCH_FILE): renewed where it comes from, then nginx reloaded. */
const RENEW_PROXY = "install the renewed certificate in the folder nginx reads it from, then reload nginx (docs/self-hosting.md, Behind nginx)";

/** What TLS_DIR holds: a usable certificate, or why this server stays on plain HTTP. */
export type TlsLoad =
  | { on: true; cert: string; key: string; warning: string | null }
  | { on: false; reason: string };

function errorCode(e: unknown): unknown {
  return e instanceof Error && "code" in e ? e.code : undefined;
}

/** A certificate that ended, or will soon: a browser refuses the first and nothing warns of the second. */
function expiryWarning(validTo: Date, now: Date, renew = RENEW): string | null {
  const days = Math.ceil((validTo.getTime() - now.getTime()) / DAY_MS);
  if (days <= 0) return `the HTTPS certificate expired on ${validTo.toISOString().slice(0, 10)}: ${renew}`;
  if (days <= WARN_DAYS) return `the HTTPS certificate expires in ${days} days: ${renew}`;
  return null;
}

/** When the certificate in `dir` ends, or null when there is none to read (HTTPS off). */
export function certificateEnd(dir: string): Date | null {
  return certificateFileEnd(path.join(dir, "server.crt"));
}

/** When the certificate in `file` (PEM) ends, or null when it can't be read. */
export function certificateFileEnd(file: string): Date | null {
  try {
    return new Date(new X509Certificate(readFileSync(file, "utf8")).validTo);
  } catch {
    return null;
  }
}

/** The warning for a certificate a proxy serves (CERT_WATCH_FILE) near or past its end, else null. */
export function watchedCertificateWarning(validTo: Date, now: Date = new Date()): string | null {
  return expiryWarning(validTo, now, RENEW_PROXY);
}

/** Days left before a certificate ends, the warning threshold: alerts use the same one. */
export const CERT_WARN_DAYS = WARN_DAYS;

/**
 * Reads server.crt and server.key from `dir`. Never throws: HTTPS is an extra,
 * a bad certificate must not take the plain HTTP server down with it.
 */
export function loadTls(dir: string, now: Date = new Date()): TlsLoad {
  const read = (name: string) => readFileSync(path.join(dir, name), "utf8");
  let cert: string;
  let key: string;
  try {
    cert = read("server.crt");
    key = read("server.key");
  } catch (e) {
    return {
      on: false,
      reason:
        errorCode(e) === "ENOENT"
          ? `no certificate in ${dir}: ${RENEW}`
          : `cannot read the certificate in ${dir} (${String(errorCode(e))}): the key must be readable by the server's user`,
    };
  }
  try {
    createSecureContext({ cert, key });
    const validTo = new Date(new X509Certificate(cert).validTo);
    return { on: true, cert, key, warning: expiryWarning(validTo, now) };
  } catch (e) {
    return { on: false, reason: `the certificate in ${dir} is not usable (${e instanceof Error ? e.message : String(e)}): ${RENEW}` };
  }
}
