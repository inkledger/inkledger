// A git host over HTTPS for the tests: git's own http-backend behind a certificate made on the spot and
// thrown away, wanting a user and a secret on every request. What it is asked is kept, and it can be told
// to refuse, to send elsewhere, or to say back what it was sent.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { join } from "node:path";

export const SIM_HOST = "git.example.test";

/** An authority of its own and a certificate for `name`, in PEM. */
export function certificateFor(dir: string, name: string): { ca: string; key: string; cert: string } {
  mkdirSync(dir, { recursive: true });
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  const fresh = ["-newkey", "rsa:2048", "-nodes"];
  // openssl's own settings may add extensions of theirs (macOS and Linux differ): only these.
  writeFileSync(join(dir, "conf"), `[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ca\n[dn]\nCN=Throwaway authority\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n[leaf]\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${name}\n`);
  openssl("req", "-x509", ...fresh, "-config", "conf", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2");
  openssl("req", ...fresh, "-config", "conf", "-subj", `/CN=${name}`, "-keyout", "leaf.key", "-out", "leaf.csr");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", "7", "-days", "2", "-extfile", "conf", "-extensions", "leaf", "-out", "leaf.pem");
  const read = (f: string) => readFileSync(join(dir, f), "utf8");
  return { ca: read("ca.pem"), key: read("leaf.key"), cert: read("leaf.pem") };
}

export type HttpsSim = {
  port: number;
  url: (path: string) => string;
  /** Who may read, and what else it does */
  now: { user: string; secret: string; /** Every answer sends there */ moved: string | null; /** Refuses, saying back the credential it was sent */ echo: boolean; status: number | null };
  /** Each request: its path, and the credential it came with (null: none) */
  seen: { path: string; credential: string | null }[];
  /** Told at each request, before the answer */
  onRequest: (() => void) | null;
  close: () => Promise<void>;
};

/** Serves the bare or plain repositories under `root`. */
export async function startHttpsSim(o: { root: string; key: string; cert: string; user: string; secret: string }): Promise<HttpsSim> {
  const backend = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend");
  const sim: Omit<HttpsSim, "port" | "url" | "close"> = { now: { user: o.user, secret: o.secret, moved: null, echo: false, status: null }, seen: [], onRequest: null };
  const server: Server = createServer({ key: o.key, cert: o.cert }, (req, res) => {
    const at = new URL(req.url ?? "/", "https://x");
    const auth = req.headers.authorization ?? "";
    const credential = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString("utf8") : null;
    sim.seen.push({ path: at.pathname, credential });
    sim.onRequest?.();
    const { user, secret, moved, echo, status } = sim.now;
    if (moved !== null) return void res.writeHead(302, { location: moved + req.url }).end();
    if (credential === null) return void res.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end();
    if (echo) return void res.writeHead(403, { "content-type": "text/plain" }).end(`refused: ${credential} ${auth}\n`);
    if (status !== null) return void res.writeHead(status).end();
    if (credential !== `${user}:${secret}`) return void res.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end();
    const child = spawn(backend, [], {
      env: {
        PATH: process.env.PATH, GIT_PROJECT_ROOT: o.root, GIT_HTTP_EXPORT_ALL: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        PATH_INFO: at.pathname, QUERY_STRING: at.search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers["content-type"] ?? "",
        ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] } : {}),
        ...(typeof req.headers["git-protocol"] === "string" ? { GIT_PROTOCOL: req.headers["git-protocol"] } : {}),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    req.pipe(child.stdin);
    child.stdin.on("error", () => undefined);
    let head = Buffer.alloc(0);
    const first = (b: Buffer) => {
      head = Buffer.concat([head, b]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      child.stdout.off("data", first);
      const headers = head.subarray(0, end).toString("latin1").split("\r\n").map((l) => /^([^:]+): *(.*)$/.exec(l)).filter((m) => m !== null);
      const said = headers.find((m) => m[1].toLowerCase() === "status");
      res.writeHead(said ? parseInt(said[2], 10) : 200, Object.fromEntries(headers.filter((m) => m !== said).map((m) => [m[1], m[2]])));
      res.write(head.subarray(end + 4));
      child.stdout.pipe(res);
    };
    child.stdout.on("data", first);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return Object.assign(sim, {
    port,
    url: (path: string) => `https://${SIM_HOST}:${port}/${path}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  });
}
