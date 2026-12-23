// The backups' outside tools (pg_dump, tar, restic) and the files they write, in one place.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { t } from "@contracts/i18n";

/** An empty file only this server's user can read, from its first byte (a dump, an archive, a key-sealed copy). */
export function privateFile(p: string): void {
  fs.closeSync(fs.openSync(p, "w", 0o600));
  fs.chmodSync(p, 0o600);
}

/**
 * Runs a tool to its end: resolves its output (unless sent to the private file `stdout`),
 * rejects with its error text (cut to 500 characters) when it exits with a code not in `okCodes`.
 */
export function runTool(
  bin: string,
  args: string[],
  opts: { cwd?: string; stdout?: string; okCodes?: number[]; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const out = opts.stdout ? fs.openSync(opts.stdout, "w", 0o600) : null;
    const p = spawn(bin, args, { stdio: ["ignore", out ?? "pipe", "pipe"], env: opts.env ?? process.env, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
    let text = "";
    let err = "";
    p.stdout?.on("data", (d) => (text += String(d)));
    p.stderr?.on("data", (d) => (err += String(d)));
    p.on("error", (e) => {
      if (out !== null) fs.closeSync(out);
      reject(e);
    });
    p.on("close", (code) => {
      if (out !== null) fs.closeSync(out);
      if (code !== null && (opts.okCodes ?? [0]).includes(code)) resolve(text);
      else reject(new Error((err.trim() || t("server.backup.exitedWith", { bin: path.basename(bin), code: code ?? "?" })).slice(0, 500)));
    });
  });
}
