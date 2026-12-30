// The runner's HTTP side as the server sees it (api/code/runner/app.ts is tested on its own), for tests
// of the server's repositories: it keeps what it was asked and the token it was asked with, and makes at
// once a copy of every repository it is handed, but those whose name in `trouble` says otherwise. And
// the repositories themselves, seeded as an administrator left them.
import { createServer } from "node:http";
import { withApp } from "../harness.mjs";

export const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0dXk3v5nq7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhL";
export const FINGERPRINT = "SHA256:q0Xv3n7Yx2c1fKXo8n1mYw6yQv3o9dD0kQwqhLq0dXk";
export const COMMIT = "9f2c4e1b7a3d5f60812c9e4b7d1a3f5e6c8b0d2a";
/** The branch's last commit in every copy. */
export const COMMITTED = "2026-12-29T09:00:00.000Z";
/** The build's own (api/code/runner/protocol.ts RUNNER_PROTOCOL). */
const PROTOCOL = 4;
const GB = 1024 ** 3;

/**
 * `idle`: it answers for its health and makes no copy, so those seeded stay as they are. `read(ask)`: what
 * /code/read answers (none: there is no such reading).
 */
export async function codeRunner({ token = "r".repeat(40), protocol = PROTOCOL, idle = false, read = null } = {}) {
  const asked = [];
  const copies = new Map();
  /** What a look finds, by repository URL: { error, otherTip, ready } over the usual copy. */
  const trouble = new Map();
  const state = () => ({ repos: [...copies.values()], usedBytes: 2 * GB, maxBytes: 20 * GB, full: false, freeBytes: 50 * GB, reserveBytes: GB });
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : null;
      asked.push({ path: req.url, auth: req.headers.authorization, body: json });
      const send = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "unauthorized" });
      if (req.url === "/health") return send(200, { ok: true, protocol, running: 0, capacity: 2 });
      if (read && req.url === "/code/read") return send(200, read(json));
      if (read && req.url === "/code/leave") return send(200, { ok: true });
      if (idle) return send(404, { error: "not found" });
      if (req.url === "/hostkeys") return send(200, { keys: [{ key: HOST_KEY, fingerprint: FINGERPRINT }] });
      if (req.url === "/test") return send(200, { ok: true, commit: COMMIT });
      if (req.url === "/code/state") return send(200, state());
      if (req.url === "/code/sync") {
        const kept = new Set(json.keep.map(k => k.id));
        for (const id of copies.keys()) if (!kept.has(id)) copies.delete(id);
        for (const r of json.repos) {
          const ready = { commit: COMMIT, branch: r.branch ?? "main", committedAt: COMMITTED };
          copies.set(r.id, { id: r.id, folder: `repo-${r.id}`, print: r.print, busy: false, ready, checkedAt: Date.now(), error: null, otherTip: null, ...trouble.get(r.url) });
        }
        return send(200, state());
      }
      return send(404, { error: "not found" });
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, token, asked, trouble, env: { PROVIDERS_READ_ONLY: "1", AI_RUNNER_URL: url, AI_RUNNER_TOKEN: token }, close: () => new Promise(resolve => server.close(resolve)) };
}

/** withApp with a runner of its own (`runner`: how codeRunner makes it), handed to `body` too and stopped after. */
export async function withRunner({ runner: made, env, ...opts }, body) {
  const runner = await codeRunner(made);
  try {
    await withApp({ ...opts, env: { ...env, ...runner.env } }, app => body({ ...app, runner }));
  } finally {
    await runner.close();
  }
}

/**
 * A repository as an administrator left it: over ssh or with a token as its address says, open to these
 * roles (by key) and teams (by id), its copy at `commit` (null: none yet). Its key or token opens nothing.
 */
export async function seedRepo(db, { name, url = `ssh://git@git.example.com/acme/${name}.git`, roles = [], teams = [], commit = null }) {
  const at = new URL(url);
  const ssh = at.protocol === "ssh:";
  const [{ id }] = await db.q(
    "INSERT INTO ai_repositories (name, url, host, port, access_kind, public_key, key_fingerprint, sealed_private_key, deny_globs, readers_url, ready_commit, ready_branch, ready_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, '', '[]', ?, ?, ?, ?, 1, 1) RETURNING id",
    name, url, at.hostname, Number(at.port || (ssh ? 22 : 443)), ssh ? "ssh" : "token", ssh ? HOST_KEY : "", ssh ? FINGERPRINT : "", url, commit, commit && "main", commit && Date.parse(COMMITTED),
  );
  for (const key of roles) await db.q("INSERT INTO code_repository_access (repository_id, role_id) SELECT ?, id FROM roles WHERE key = ?", id, key);
  for (const team of teams) await db.q("INSERT INTO code_repository_access (repository_id, team_id) VALUES (?, ?)", id, team);
  return id;
}
