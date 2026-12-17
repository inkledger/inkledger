// The canary's switch as the whole server applies it (api/boot.ts with INKLEDGER_ROLE=canary): it
// starts closed until it has read the switch, the switch itself still passes, and a change told by
// another process is read at once, ending the open streams.
import { jiraSignIn } from "../testing/signIn";
import { beforeAll, describe, expect, it, vi } from "vitest";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]),
}));
vi.stubGlobal(
  "fetch",
  vi.fn(async () => new Response(JSON.stringify({ accountId: "acc-1", displayName: "Mario", avatarUrls: {} }), { headers: { "Content-Type": "application/json" } })),
);

/** An admin's session cookie (a Jira login made the account: an admin). */
async function adminCookie(): Promise<string> {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: "https://acme.atlassian.net", deployment: "cloud", authType: "basic", username: "m@x.it", secret: "t" });
  return (resHeaders.get("set-cookie") ?? "").split(";")[0];
}

const closed = vi.hoisted(() => ({ calls: 0, waiting: [] as (() => void)[] }));
vi.mock("../lib/userEvents", async (original) => {
  const real = await original<typeof import("../lib/userEvents")>();
  return {
    ...real,
    closeAllStreams: () => {
      closed.calls++;
      for (const w of closed.waiting.splice(0)) w();
      real.closeAllStreams();
    },
  };
});

describe("a canary process", () => {
  let app: typeof import("../boot").default;
  let canary: typeof import("./canary");
  let cookie = "";

  beforeAll(async () => {
    await (await import("../queries/connection")).resetDbForTests();
    cookie = await adminCookie();
    // Migrated as the owner would; this process then starts as the canary, its switch off.
    (await import("../lib/env")).env.role = "canary";
    const { setServerSetting } = await import("../lib/serverSettings");
    await setServerSetting("canary.enabled", false);
    canary = await import("./canary");
    app = (await import("../boot")).default;
  });

  it("switched off before it started: closed from its first request; health still answers", async () => {
    const events = await app.request("/api/events", { headers: { cookie } });
    expect(events.status).toBe(503);
    expect(events.headers.get("x-ikl-canary-off")).toBe("1");
    expect((await app.request("/board")).status).toBe(503);
    expect((await app.request("/api/health")).status).not.toBe(503);
  });

  it("turned back on through the canary itself: the switch passes, the app opens", async () => {
    const res = await app.request("/api/trpc/cluster.setCanary", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ json: { enabled: true } }) });
    expect(res.status).toBe(200);
    expect((await canary.refreshCanary()).on).toBe(true);
    expect((await app.request("/api/events")).status).toBe(401);
  });

  it("switched off by another process: told, read at once, the open streams end, the app closes", async () => {
    expect(canary.canaryState().on).toBe(true);
    const streamsClosed = new Promise<void>((resolve) => closed.waiting.push(resolve));
    const before = closed.calls;
    await canary.setCanaryEnabled(false);
    await streamsClosed;
    expect(closed.calls).toBe(before + 1);
    expect(canary.canaryState().on).toBe(false);
    expect((await app.request("/api/events", { headers: { cookie } })).status).toBe(503);
  });
});
