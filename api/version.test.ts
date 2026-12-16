// GET /api/version and /api/health: what a page or an app reads before any sign-in.
import { beforeAll, describe, expect, it } from "vitest";
import { isVersionInfo } from "@contracts/version";

describe("/api/version", () => {
  let app: typeof import("./boot").default;
  let version: string;
  beforeAll(async () => {
    app = (await import("./boot")).default;
    version = (await import("./lib/version")).serverVersion();
  });

  it("answers without a session, never cached", async () => {
    const res = await app.request("http://localhost/api/version");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body: unknown = await res.json();
    expect(isVersionInfo(body)).toBe(true);
    expect(body).toMatchObject({ version });
  });

  it("answers during maintenance too (a restore never locks the apps out)", async () => {
    const m = await import("./lib/maintenance");
    m.enterMaintenance("restore");
    try {
      expect((await app.request("http://localhost/api/version")).status).toBe(200);
    } finally {
      m.leaveMaintenance();
    }
  });

  it("/api/health says the version but not the role", async () => {
    const res = await app.request("http://localhost/api/health");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.version).toBe(version);
    expect(body).not.toHaveProperty("role");
  });
});
