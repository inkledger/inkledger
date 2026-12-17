// Production's processes (INKLEDGER_ROLE all here; web and worker mount the same app) never read the
// canary's switch: off, they serve as ever.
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

describe("a production process", () => {
  it("the canary switched off changes nothing here", async () => {
    await (await import("../queries/connection")).resetDbForTests();
    const cookie = await adminCookie();
    const { setServerSetting } = await import("../lib/serverSettings");
    await setServerSetting("canary.enabled", false);
    const app = (await import("../boot")).default;
    const res = await app.request("/api/trpc/auth.me", { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ikl-canary-off")).toBeNull();
    expect((await app.request("/api/events")).status).toBe(401);
  });
});
