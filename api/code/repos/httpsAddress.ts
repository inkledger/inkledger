// A repository's HTTPS address (docs/work/reference-code.md): https://host[:port]/path, nothing else. No
// user or token in it (they are kept apart, sealed), no query, no "..": what is stored can be shown. Its
// host is checked as an SSH one is (sshAddress.ts assertSafeSshHost).
import { isIP } from "node:net";
import { linkCredential } from "@contracts/code";
import { isValidHost } from "./sshAddress";

export type HttpsAddress = { host: string; port: number; url: string };

/** credential: the address holds a user or a token (never said back). */
export class HttpsAddressError extends Error {
  readonly problem: "format" | "credential";
  constructor(problem: "format" | "credential") {
    super(`https address refused: ${problem}`);
    this.problem = problem;
  }
}

const PATH = /^[A-Za-z0-9._~/-]{1,300}$/;

/** The address parsed and written back in one form: the port only when it isn't 443, no slash at the end. */
export function parseHttpsAddress(raw: string): HttpsAddress {
  const s = raw.trim();
  if (linkCredential(s)) throw new HttpsAddressError("credential");
  const m = /^https:\/\/(\[[0-9A-Fa-f:.]+\]|[^:/@?#[\]\s]+)(?::(\d{1,5}))?\/([^\s?#@]+)$/i.exec(s);
  if (!m) throw new HttpsAddressError("format");
  const host = m[1].replace(/^\[|\]$/g, "").toLowerCase();
  const port = m[2] === undefined ? 443 : Number(m[2]);
  const path = m[3].replace(/\/+$/, "");
  if (!isValidHost(host) || port < 1 || port > 65_535 || !PATH.test(path) || path.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg.startsWith("-"))) throw new HttpsAddressError("format");
  return { host, port, url: `https://${isIP(host) === 6 ? `[${host}]` : host}${port === 443 ? "" : `:${port}`}/${path}` };
}
