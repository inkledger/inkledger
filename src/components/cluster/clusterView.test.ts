import { describe, expect, it } from "vitest";
import { busSummary, elapsed, figures, migrationName, migrationNumber, processOrder, type ClusterProcess, type ClusterSnapshot } from "./clusterView";

const proc = (over: Partial<ClusterProcess> = {}): ClusterProcess => ({
  instance: "h:1:a",
  role: "web",
  version: "0.3.2",
  build: "b1",
  commit: null,
  host: "h",
  pid: 1,
  publicUrl: null,
  bus: "up",
  pool: null,
  seenAgoSeconds: 3,
  uptimeSeconds: 60,
  silent: false,
  self: false,
  runsJobs: false,
  ...over,
});

const snapshot = (processes: ClusterProcess[], over: Partial<ClusterSnapshot> = {}): ClusterSnapshot => ({
  processes,
  mixedVersions: false,
  worker: { mode: "single", holder: null, alive: true, beatAgeSeconds: 0 },
  jobs: {
    planning: { queued: 0, running: 0 },
    backup: { schedule: "off", lastOkAt: null, lastErrorAt: null, nextAt: null },
    sync: { lastOkAt: null, running: 0, failing: 0, passAgeSeconds: null },
  },
  database: { head: { tag: "0084_server_processes", compat: "compatible" }, recent: [], pending: [], unknown: [], pool: null },
  canary: null,
  ...over,
});

describe("the Cluster page's figures", () => {
  it("one process: its version, the jobs running, the schema's number, up to date", () => {
    expect(figures(snapshot([proc({ role: "all", bus: "local", runsJobs: true })]))).toEqual({ processes: 1, silent: 0, version: { version: "0.3.2" }, jobs: "running", head: "0084", pending: 0 });
  });

  it("mixed versions say no single version; silent processes are counted apart; no live worker, no jobs", () => {
    const f = figures(snapshot([proc({ instance: "a" }), proc({ instance: "b", version: "0.3.1" }), proc({ instance: "c", silent: true })], { mixedVersions: true, worker: { mode: "lease", holder: "gone", alive: false, beatAgeSeconds: 400 } }));
    expect(f).toMatchObject({ processes: 2, silent: 1, version: "mixed", jobs: "none" });
  });

  it("no production process tells its version (one older than 0.3.2, a canary beside it): unknown, not mixed; its worker's lease still says the jobs run", () => {
    const f = figures(snapshot([proc({ instance: "canary", role: "canary", version: "0.3.3" })], { worker: { mode: "lease", holder: "old-worker", alive: true, beatAgeSeconds: 5 } }));
    expect(f).toMatchObject({ version: "unknown", jobs: "running" });
  });
});

describe("live events", () => {
  it("one process is in process; a cluster all listening, or how many are not; silent ones don't count", () => {
    expect(busSummary([proc({ bus: "local" })])).toEqual({ kind: "local" });
    expect(busSummary([proc(), proc()])).toEqual({ kind: "up" });
    expect(busSummary([proc(), proc({ bus: "down" }), proc({ bus: "down", silent: true })])).toEqual({ kind: "down", count: 1 });
  });
});

describe("the processes' order", () => {
  it("the job runner first, then production, then the canary, then silent ones", () => {
    const order = processOrder([proc({ instance: "silent", silent: true }), proc({ instance: "canary", role: "canary" }), proc({ instance: "web", host: "b" }), proc({ instance: "worker", role: "worker", runsJobs: true })]);
    expect(order.map((p) => p.instance)).toEqual(["worker", "web", "canary", "silent"]);
  });
});

describe("words and numbers", () => {
  it("elapsed time is short: seconds, minutes and hours, days", () => {
    expect(elapsed(12)).toBe("12 s");
    expect(elapsed(240)).toBe("4 min");
    expect(elapsed(3 * 3600 + 120)).toBe("3 h 2 min");
    expect(elapsed(5 * 86_400 + 10)).toBe("5 days");
    expect(elapsed(86_400)).toBe("1 day");
  });

  it("a migration's number and name", () => {
    expect(migrationNumber("0084_server_processes")).toBe("0084");
    expect(migrationName("0084_server_processes")).toBe("server processes");
    expect(migrationNumber("odd")).toBe("odd");
  });
});
