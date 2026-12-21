// The Cluster page (cluster.status, cluster.setCanary) and its parts: the process registry, the
// snapshot as one process or a cluster tells it, and the canary's gate.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";

process.env.DATABASE_URL = ":memory:";

type Caller = ReturnType<typeof import("../router").appRouter.createCaller>;
const conn = await import("../queries/connection");
const q = conn.q;
const registry = await import("./registry");
const { clusterSnapshot, mixedVersions, processCount } = await import("./snapshot");
const canary = await import("./canary");

let n = 0;
async function account(o: { role?: "admin" | "member"; permissions?: string[] } = {}): Promise<{ id: number; c: Caller }> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO users (username, display_name, role, permissions, created_at) VALUES (?, 'A', ?, ?, 1) RETURNING id", `c${++n}`, o.role ?? "member", JSON.stringify(o.permissions ?? []));
  const { appRouter } = await import("../router");
  const { userById } = await import("../queries/accounts");
  const user = await userById(id);
  if (!user) throw new Error("no user");
  return { id, c: appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null, deviceId: `dev-${id}` }) };
}

/** A process as another host would write it, last seen `agoMs` before the database's now. */
async function other(instance: string, o: { role?: string; version?: string; build?: string | null; agoMs?: number; publicUrl?: string | null } = {}) {
  const facts = { ...registry.ownFacts(), instance, role: (o.role ?? "web") as "web", version: o.version ?? registry.ownFacts().version, build: o.build === undefined ? registry.ownFacts().build : o.build, publicUrl: o.publicUrl ?? null };
  await registry.beatProcess(facts);
  if (o.agoMs) await q("UPDATE server_processes SET seen_at = seen_at - ? WHERE instance = ?", o.agoMs, instance);
}

beforeAll(async () => {
  await conn.resetDbForTests();
});
beforeEach(async () => {
  await q("DELETE FROM server_processes");
  await q("DELETE FROM job_leases");
  await q("DELETE FROM server_settings WHERE key = ?", canary.CANARY_KEY);
});

describe("the process registry", () => {
  it("a beat writes the process's row, a second renews it, a clean stop deletes it", async () => {
    await registry.beatProcess();
    await registry.beatProcess();
    const rows = await registry.readProcesses();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ instance: registry.PROCESS_NAME, role: "all", bus: "local", pid: process.pid });
    expect(rows[0].seenAgoMs).toBeLessThan(registry.SILENT_MS);
    await registry.dropProcess();
    expect(await registry.readProcesses()).toEqual([]);
  });

  it("the start and the ages are on the database's clock; the start is kept from the first write", async () => {
    await registry.beatProcess({ ...registry.ownFacts(), instance: "clocked", uptimeMs: 3_600_000, syncBeatAgoMs: 20_000 });
    let [row] = await registry.readProcesses();
    expect(row.uptimeMs).toBeGreaterThanOrEqual(3_600_000);
    expect(row.uptimeMs).toBeLessThan(3_600_000 + 60_000);
    expect(row.syncBeatAgoMs).toBeGreaterThanOrEqual(20_000);
    // A later beat telling another uptime doesn't move the start.
    await registry.beatProcess({ ...registry.ownFacts(), instance: "clocked", uptimeMs: 5, syncBeatAgoMs: null });
    [row] = await registry.readProcesses();
    expect(row.uptimeMs).toBeGreaterThanOrEqual(3_600_000);
    expect(row.syncBeatAgoMs).toBeNull();
  });

  it("a stopped beat leaves no row behind, even with a beat on its way; a new beat writes again", async () => {
    const beat = registry.startProcessBeat();
    await beat.first;
    expect((await registry.readProcesses()).map((r) => r.instance)).toEqual([registry.PROCESS_NAME]);
    const late = registry.beatProcess();
    await beat.stop();
    await late;
    await registry.beatProcess();
    expect(await registry.readProcesses()).toEqual([]);
    const again = registry.startProcessBeat();
    await again.first;
    expect(await registry.readProcesses()).toHaveLength(1);
    await again.stop();
    expect(await registry.readProcesses()).toEqual([]);
  });

  it("rows silent past the purge age go; fresh and recently silent ones stay", async () => {
    await other("fresh");
    await other("quiet", { agoMs: registry.SILENT_MS + 1_000 });
    await other("gone", { agoMs: registry.PURGE_AFTER_MS + 1_000 });
    expect(await registry.purgeSilentProcesses()).toBe(1);
    expect((await registry.readProcesses()).map((r) => r.instance).sort()).toEqual(["fresh", "quiet"]);
  });

  it("production's addresses: never the canary's, the web replicas' before the worker's", async () => {
    await other("canary-1", { role: "canary", publicUrl: "https://ikl.example.com:8443" });
    expect(await registry.productionUrls()).toEqual([]);
    await other("web-1", { role: "web", publicUrl: "https://ikl.example.com" });
    await other("worker-1", { role: "worker", publicUrl: "http://worker.internal" });
    expect(await registry.productionUrls()).toEqual(["https://ikl.example.com", "http://worker.internal"]);
  });
});

describe("the snapshot", () => {
  it("one process (role all): itself, running the jobs, no lease, live events in process, no canary; the read writes nothing", async () => {
    const s = await clusterSnapshot();
    expect(await registry.readProcesses()).toEqual([]);
    expect(s.processes).toHaveLength(1);
    expect(s.processes[0]).toMatchObject({ self: true, role: "all", runsJobs: true, silent: false, bus: "local" });
    expect(s.worker).toMatchObject({ mode: "single", holder: registry.PROCESS_NAME, alive: true });
    expect(s.mixedVersions).toBe(false);
    expect(s.canary).toBeNull();
    expect(s.jobs.planning).toEqual({ queued: 0, running: 0 });
    expect(s.jobs.backup.schedule).toBeTypeOf("string");
    // The schema: the newest migration this build ships is the head, nothing pending.
    expect(s.database.head?.tag).toMatch(/^\d{4}_issues_user_connection_key_index$/);
    expect(s.database.pending).toEqual([]);
    expect(s.database.recent[0]?.tag).toBe(s.database.head?.tag);
  });

  it("a cluster: the lease's holder runs the jobs, a silent replica is flagged, mixed versions are told", async () => {
    // As a cluster tells it: no process of role all (this one answers as a web replica would).
    const self = { ...registry.ownFacts(), role: "web" as const };
    await other("worker-1", { role: "worker" });
    await q("INSERT INTO job_leases (name, holder, until, beat_at) VALUES ('background', 'worker-1', ?, ?)", Date.now() + 60_000, Date.now());
    await other("web-old", { role: "web", version: "0.0.9", agoMs: registry.SILENT_MS + 5_000 });
    let s = await clusterSnapshot({ self });
    expect(s.worker).toMatchObject({ mode: "lease", holder: "worker-1", alive: true });
    expect(s.processes.find((p) => p.instance === "worker-1")?.runsJobs).toBe(true);
    expect(s.processes.find((p) => p.instance === "web-old")?.silent).toBe(true);
    // A silent process on another version isn't production running mixed.
    expect(s.mixedVersions).toBe(false);
    await other("web-2", { role: "web", version: "0.0.9" });
    s = await clusterSnapshot({ self });
    expect(s.mixedVersions).toBe(true);
  });

  it("a canary: listed apart, with production's version beside it, and the switch", async () => {
    await other("canary-1", { role: "canary", version: "9.9.9", build: "b9" });
    const s = await clusterSnapshot();
    expect(s.canary).toMatchObject({ enabled: true, production: { version: s.processes.find((p) => p.self)?.version } });
    expect(s.canary?.processes.map((p) => p.instance)).toEqual(["canary-1"]);
    // A canary on a newer version is not production running mixed.
    expect(s.mixedVersions).toBe(false);
  });

  it("Settings' count: the live processes, the answering one included, and the silent ones", async () => {
    await other("web-2");
    await other("web-old", { agoMs: registry.SILENT_MS + 5_000 });
    expect(await processCount()).toEqual({ live: 2, silent: 1 });
  });

  it("mixedVersions compares version and build of production's live processes only", () => {
    const p = (version: string, build: string | null, o: { role?: string; silent?: boolean } = {}) => ({ role: o.role ?? "web", version, build, silent: o.silent ?? false });
    expect(mixedVersions([p("0.3.2", "a"), p("0.3.2", "a")])).toBe(false);
    expect(mixedVersions([p("0.3.2", "a"), p("0.3.2", "b")])).toBe(true);
    expect(mixedVersions([p("0.3.2", "a"), p("0.3.3", "c", { role: "canary" })])).toBe(false);
    expect(mixedVersions([p("0.3.2", "a"), p("0.3.1", "a", { silent: true })])).toBe(false);
  });
});

describe("cluster.status and cluster.setCanary", () => {
  it("need manageServer: refused to a member, answered to who holds it", async () => {
    const member = await account();
    await expect(member.c.cluster.status()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member.c.cluster.setCanary({ enabled: false })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const ops = await account({ permissions: ["manageServer"] });
    expect((await ops.c.cluster.status()).processes.some((p) => p.self)).toBe(true);
  });

  it("the switch is kept, read back, and audited with who moved it", async () => {
    const owner = await account({ role: "admin" });
    expect(await canary.canaryEnabled()).toBe(true);
    await expect(owner.c.cluster.setCanary({ enabled: false })).resolves.toEqual({ enabled: false });
    expect(await canary.canaryEnabled()).toBe(false);
    const { flushAudit } = await import("../lib/audit");
    await flushAudit();
    const events = await q<{ action: string; actor_user_id: number; after: string }>("SELECT action, actor_user_id, after FROM audit_events WHERE action = 'cluster.setCanary' ORDER BY id DESC LIMIT 1");
    expect(events[0]).toMatchObject({ action: "cluster.setCanary", actor_user_id: owner.id });
    expect(JSON.parse(events[0].after)).toEqual({ enabled: false });
    await owner.c.cluster.setCanary({ enabled: true });
    expect(await canary.canaryEnabled()).toBe(true);
  });
});

describe("the canary's gate", () => {
  const app = (state: { on: boolean; production: string | null }) => {
    const a = new Hono();
    a.use(canary.canaryGate(() => state));
    a.all("*", (c) => c.text("the app"));
    return a;
  };

  it("on: every request goes through", async () => {
    const res = await app({ on: true, production: null }).request("http://localhost/board");
    expect(await res.text()).toBe("the app");
  });

  it("off: a page answers 503 with production's link, the API 503 in JSON, health, readiness and version still answer", async () => {
    const off = app({ on: false, production: "https://ikl.example.com" });
    const page = await off.request("http://localhost/board");
    expect(page.status).toBe(503);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain('href="https://ikl.example.com"');
    expect(html).not.toMatch(/<script|<style|style=/);
    const api = await off.request("http://localhost/api/trpc/auth.me");
    expect(api.status).toBe(503);
    expect(await api.json()).toMatchObject({ production: "https://ikl.example.com" });
    expect(api.headers.get("x-ikl-canary-off")).toBe("1");
    for (const path of canary.CANARY_ALWAYS) expect((await off.request(`http://localhost${path}`)).status, path).toBe(200);
    expect(canary.CANARY_ALWAYS.has("/api/metrics")).toBe(true);
  });

  it("off: the switch alone still passes (to be turned back on), as one POST; batched with another call or read, it doesn't", async () => {
    const off = app({ on: false, production: null });
    expect((await off.request("http://localhost/api/trpc/cluster.setCanary", { method: "POST" })).status).toBe(200);
    expect((await off.request("http://localhost/api/trpc/cluster.setCanary,cluster.status?batch=1", { method: "POST" })).status).toBe(503);
    expect((await off.request("http://localhost/api/trpc/cluster.setCanary")).status).toBe(503);
    expect((await off.request("http://localhost/api/trpc/cluster.status")).status).toBe(503);
  });

  it("off with no production address known: the notice without a link; an address is escaped", async () => {
    const none = await (await app({ on: false, production: null }).request("http://localhost/")).text();
    expect(none).not.toContain("<a ");
    expect(canary.canaryOffPage('https://x.example.com/"><script>')).not.toContain("<script>");
  });

  it("refreshCanary reads the switch and production's address from the database (http or https only)", async () => {
    await other("web-1", { role: "web", publicUrl: "https://ikl.example.com" });
    await canary.setCanaryEnabled(false);
    expect(await canary.refreshCanary()).toEqual({ on: false, production: "https://ikl.example.com" });
    await canary.setCanaryEnabled(true);
    expect((await canary.refreshCanary()).on).toBe(true);
    await q("UPDATE server_processes SET public_url = 'javascript:alert(1)' WHERE instance = 'web-1'");
    expect((await canary.refreshCanary()).production).toBeNull();
  });

  it("reads one at a time, in order: the last asked is what stays", async () => {
    await canary.setCanaryEnabled(false);
    const first = canary.refreshCanary();
    await canary.setCanaryEnabled(true);
    const second = canary.refreshCanary();
    await first;
    expect((await second).on).toBe(true);
    expect(canary.canaryState().on).toBe(true);
  });
});
