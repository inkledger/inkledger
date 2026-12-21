// Copies of pinned mails (docs/work/ideas/mail-copies.md): sealed per mail, captured, counted, deleted.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import PostalMime from "postal-mime";
import { jiraSignIn } from "../testing/signIn";

process.env.DATABASE_URL = ":memory:";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "203.0.113.10", family: 4 }]) }));
// Jira's /myself for the sign-ins: one account per name, so each is its own user.
vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) =>
  Response.json({ accountId: `acc-${new Headers(init?.headers).get("authorization")}`, displayName: "Mario", avatarUrls: {} }),
);

const { env: envModule } = await import("../lib/env");
const q: typeof import("../queries/connection").q = async (text, ...params) => (await import("../queries/connection")).q(text, ...params);

async function makeUser(name: string) {
  const [{ id: userId }] = await q<{ id: number }>("INSERT INTO users (username, display_name, created_at) VALUES (?, ?, 1) RETURNING id", name, name);
  const { appRouter } = await import("../router");
  const { getDb } = await import("../queries/connection");
  const { users } = await import("@db/schema");
  const { eq } = await import("drizzle-orm");
  const [user] = await getDb().select().from(users).where(eq(users.id, userId));
  const caller = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user, sessionId: null });
  const { sealBytesFor } = await import("../lib/crypto");
  /** A pinned mail with a copy of `bytes` bytes. */
  const copied = async (subject: string, bytes: number) => {
    const [{ id }] = await q<{ id: number }>("INSERT INTO mails (user_id, subject, source, created_at, updated_at) VALUES (?, ?, 'eml', 1, 1) RETURNING id", userId, subject);
    const plain = Buffer.alloc(bytes, 65);
    await q(
      "INSERT INTO mail_copies (mail_id, user_id, mode, sealed, plain_sha256, plain_bytes, source, captured_at) VALUES (?, ?, 'full', ?, 'x', ?, 'eml', 1)",
      id, userId, sealBytesFor(plain, `mailcopy:${userId}:${id}`), bytes,
    );
    return id;
  };
  return { userId, caller, copied };
}

describe("mail copies", () => {
  beforeAll(async () => {
    await (await import("../queries/connection")).resetDbForTests();
  });

  it("every copy can be deleted at once", async () => {
    const a = await makeUser("c1");
    const b = await makeUser("c2");
    await a.copied("One", 1000);
    await a.copied("Two", 2500);
    const theirs = await b.copied("Theirs", 400);
    expect(await a.caller.mails.copyUsage()).toEqual({ available: true, count: 2, bytes: 3500 });
    expect(await a.caller.mails.deleteAllCopies()).toEqual({ count: 2 });
    expect(await a.caller.mails.copyUsage()).toEqual({ available: true, count: 0, bytes: 0 });
    // The mails stay pinned; only their copies go. Someone else's are untouched.
    expect((await q<{ n: number }>("SELECT count(*)::int AS n FROM mails WHERE user_id = ?", a.userId))[0].n).toBe(2);
    expect(await b.caller.mails.copyUsage()).toEqual({ available: true, count: 1, bytes: 400 });
    expect((await q("SELECT 1 FROM mail_copies WHERE mail_id = ?", theirs)).length).toBe(1);
    // A mail removed takes its copy with it.
    await q("DELETE FROM mails WHERE id = ?", theirs);
    expect(await b.caller.mails.copyUsage()).toEqual({ available: true, count: 0, bytes: 0 });
  });

});

/** A user signed in to the app (a session cookie) and to the simulated mailbox. */
async function signedIn(name: string) {
  const resHeaders = new Headers();
  await jiraSignIn({ req: new Request("http://localhost/"), resHeaders }, { siteUrl: "https://copies.atlassian.net", deployment: "cloud", authType: "basic", username: `${name}@x.it`, secret: "t" });
  const cookie = (resHeaders.get("set-cookie") ?? "").split(";")[0];
  const { userFromRequest } = await import("../context");
  const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie } }));
  const { appRouter } = await import("../router");
  const caller = appRouter.createCaller({ req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId });
  const { startMailLogin, pollMailLogin } = await import("./microsoft");
  const flow = await startMailLogin(ctx.user!.id);
  expect((await pollMailLogin(ctx.user!.id, flow.flowId)).state).toBe("authorized");
  return { userId: ctx.user!.id, caller, cookie };
}

const SIM = { subject: "Release 2.3 sign-off", internetMessageId: "<sim-3@example.com>" };
const pin = (caller: Awaited<ReturnType<typeof signedIn>>["caller"]) =>
  caller.mails.pinTo({ mail: { source: "graph", subject: SIM.subject, internetMessageId: SIM.internetMessageId }, to: { todo: {} } });

async function plainOf(userId: number, mailId: number): Promise<Buffer> {
  const [row] = await q<{ sealed: Buffer }>("SELECT sealed FROM mail_copies WHERE mail_id = ?", mailId);
  const { openBytesFor } = await import("../lib/crypto");
  return openBytesFor(Buffer.from(row.sealed), `mailcopy:${userId}:${mailId}`);
}

describe("mail copies: sizes", () => {
  it("copies adding up past 2 GiB are still counted", async () => {
    const a = await makeUser("big1");
    const ids = [await a.copied("Big", 10), await a.copied("Bigger", 10)];
    await q("UPDATE mail_copies SET plain_bytes = 2000000000 WHERE mail_id IN (?, ?)", ids[0], ids[1]);
    expect(await a.caller.mails.copyUsage()).toEqual({ available: true, count: 2, bytes: 4_000_000_000 });
    await q("DELETE FROM mails WHERE id IN (?, ?)", ids[0], ids[1]);
  });
});

describe("mail copies: capture", () => {
  const env = envModule;
  const saved = { sim: env.mailSimulator, max: env.mailCopyMaxMb };
  beforeAll(() => {
    env.mailSimulator = true;
  });
  afterEach(async () => {
    env.mailCopyMaxMb = saved.max;
    (await import("./simulator")).simulateContentFailure(false);
  });

  it("copies are refused while off", async () => {
    const u = await signedIn("off1");
    const { mail } = await pin(u.caller);
    // Off by default: a pin keeps no copy, and a file can't be made one.
    expect((await u.caller.mails.copyInfo({ id: mail.id })).copy).toBeNull();
    const app = (await import("../boot")).default;
    const res = await app.request(`/api/mail/${mail.id}/copy`, { method: "POST", body: "From: a@b.c\r\n\r\nhi", headers: { cookie: u.cookie, "Content-Type": "message/rfc822" } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Copies of your mails are off: turn them on in Settings → Outlook." });
    expect((await q("SELECT 1 FROM mail_copies WHERE mail_id = ?", mail.id)).length).toBe(0);
  });

  it("body mode keeps no attachment content", async () => {
    const u = await signedIn("body1");
    await u.caller.settings.update({ mailCopies: "body", mailCopiesConsent: true });
    const { mail } = await pin(u.caller);
    const plain = await plainOf(u.userId, mail.id);
    const { mailCopyBodySchema } = await import("@contracts/mail");
    const body = mailCopyBodySchema.parse(JSON.parse(plain.toString("utf8")));
    expect(body.headers).toMatchObject({ subject: SIM.subject, to: ["Mario Rossi <mario.rossi@example.com>"], cc: ["Team <team@example.com>"] });
    expect(body.text).toContain("Hello Mario");
    expect(body.html).toContain("<b>Release 2.3 sign-off</b>");
    expect(body.attachments).toEqual([{ name: "notes.bin", type: "application/octet-stream", size: 1024 }]);
    const { SIM_ATTACHMENT } = await import("./simulator");
    expect(plain.includes(SIM_ATTACHMENT.subarray(0, 64))).toBe(false);
    expect(plain.includes(SIM_ATTACHMENT.toString("base64").slice(0, 64))).toBe(false);
    expect(await u.caller.mails.copyInfo({ id: mail.id })).toMatchObject({
      copy: { mode: "body", attachments: [{ index: 0, name: "notes.bin", type: "application/octet-stream", size: 1024 }] },
      copyError: null,
    });
  });

  it("full mode keeps the EML", async () => {
    const u = await signedIn("full1");
    await u.caller.settings.update({ mailCopies: "full", mailCopiesConsent: true });
    const { mail } = await pin(u.caller);
    const { simulatedEml } = await import("./simulator");
    const expected = simulatedEml({ subject: SIM.subject, from: { emailAddress: { name: "Anna Bianchi", address: "anna@example.com" } }, internetMessageId: SIM.internetMessageId, receivedDateTime: "2026-10-27T15:30:00Z" });
    expect((await plainOf(u.userId, mail.id)).equals(expected)).toBe(true);
    const info = await u.caller.mails.copyInfo({ id: mail.id });
    expect(info.copy).toMatchObject({ mode: "full", bytes: expected.length, attachments: [{ index: 0, name: "notes.bin", size: 1024 }] });
    // The same mail pinned again: the same copy, not a second one.
    await pin(u.caller);
    expect((await q("SELECT count(*)::int AS n FROM mail_copies WHERE mail_id = ?", mail.id))[0]).toEqual({ n: 1 });
  });

  it("a full copy is parsed once for its view and its attachments, each read still recorded", async () => {
    const u = await signedIn("parse1");
    await u.caller.settings.update({ mailCopies: "full", mailCopiesConsent: true });
    const { mail } = await pin(u.caller);
    const parse = vi.spyOn(PostalMime, "parse");
    try {
      const app = (await import("../boot")).default;
      for (const path of ["view", "attachment/0", "view", "attachment/0"]) expect((await app.request(`/api/mail/${mail.id}/${path}`, { headers: { cookie: u.cookie } })).status).toBe(200);
      expect(parse).toHaveBeenCalledTimes(1);
      expect((await q("SELECT count(*)::int AS n FROM mail_copy_reads WHERE mail_id = ?", mail.id))[0]).toEqual({ n: 4 });
      // Deleted, nothing of it stays: the same copy made again (parsed to be kept) is parsed again to be read.
      await u.caller.mails.deleteCopy({ id: mail.id });
      await pin(u.caller);
      expect(parse).toHaveBeenCalledTimes(2);
      expect((await app.request(`/api/mail/${mail.id}/view`, { headers: { cookie: u.cookie } })).status).toBe(200);
      expect(parse).toHaveBeenCalledTimes(3);
    } finally {
      parse.mockRestore();
    }
  });

  it("another user's copy is not found", async () => {
    const a = await signedIn("own-a");
    const b = await signedIn("own-b");
    await a.caller.settings.update({ mailCopies: "full", mailCopiesConsent: true });
    await b.caller.settings.update({ mailCopies: "full", mailCopiesConsent: true });
    const { mail } = await pin(a.caller);
    for (const call of [() => b.caller.mails.copyInfo({ id: mail.id }), () => b.caller.mails.deleteCopy({ id: mail.id }), () => b.caller.mails.retryCopy({ id: mail.id })])
      await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
    const app = (await import("../boot")).default;
    const res = await app.request(`/api/mail/${mail.id}/copy`, { method: "POST", body: "From: x@y.z\r\n\r\nmine now", headers: { cookie: b.cookie, "Content-Type": "message/rfc822" } });
    expect(res.status).toBe(404);
    expect((await a.caller.mails.copyInfo({ id: mail.id })).copy?.mode).toBe("full");
    // Its owner can delete it; the pin stays.
    expect(await a.caller.mails.deleteCopy({ id: mail.id })).toEqual({ ok: true });
    expect((await a.caller.mails.copyInfo({ id: mail.id })).copy).toBeNull();
  });

  it("a failed copy never fails the pin", async () => {
    const u = await signedIn("fail1");
    await u.caller.settings.update({ mailCopies: "body", mailCopiesConsent: true });
    (await import("./simulator")).simulateContentFailure(true);
    const { mail } = await pin(u.caller);
    expect(mail.id).toBeGreaterThan(0);
    const failed = await u.caller.mails.copyInfo({ id: mail.id });
    expect(failed.copy).toBeNull();
    expect(failed.copyError).toBe("Outlook didn't give the mail's content: try again.");
    (await import("./simulator")).simulateContentFailure(false);
    const retried = await u.caller.mails.retryCopy({ id: mail.id });
    expect(retried).toMatchObject({ copy: { mode: "body" }, copyError: null });
  });

  it("a kept copy is replaced only by the same message, by its sender and date", async () => {
    const u = await signedIn("same1");
    await u.caller.settings.update({ mailCopies: "full", mailCopiesConsent: true });
    const { mail } = await pin(u.caller);
    const kept = await plainOf(u.userId, mail.id);
    const app = (await import("../boot")).default;
    const send = (body: string) => app.request(`/api/mail/${mail.id}/copy`, { method: "POST", body, headers: { cookie: u.cookie, "Content-Type": "message/rfc822" } });
    const { from, date } = await PostalMime.parse(kept);
    const eml = (address: string, at: string, text: string) => `From: ${address}\r\nDate: ${at}\r\nMessage-ID: ${SIM.internetMessageId}\r\nSubject: ${SIM.subject}\r\n\r\n${text}`;
    for (const other of [eml("other@example.com", date!, "x"), eml(from!.address!, "Mon, 05 Jan 2026 10:00:00 +0000", "x"), "From: a@b.c\r\n\r\nx"]) {
      const res = await send(other);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "This is another message: the copy already kept stays as it is." });
    }
    expect((await plainOf(u.userId, mail.id)).equals(kept)).toBe(true);
    // Nothing was lost: no error on the mail.
    expect((await u.caller.mails.copyInfo({ id: mail.id })).copyError).toBeNull();
    // The same message, another rendering of it (or another mode): replaced, whichever way the kept one is held.
    expect((await send(eml(from!.address!.toUpperCase(), date!, "again"))).status).toBe(200);
    expect((await plainOf(u.userId, mail.id)).toString()).toContain("again");
    await u.caller.settings.update({ mailCopies: "body" });
    expect((await send(eml(from!.address!, date!, "body"))).status).toBe(200);
    expect((await send(eml(`Anna <${from!.address!}>`, date!, "body again"))).status).toBe(200);
    expect((await send(eml("other@example.com", date!, "x"))).status).toBe(409);
  });

  it("a copy over the limit is refused", async () => {
    const u = await signedIn("big1");
    await u.caller.settings.update({ mailCopies: "full", mailCopiesConsent: true });
    const { mail } = await pin(u.caller);
    await u.caller.mails.deleteCopy({ id: mail.id });
    env.mailCopyMaxMb = 0.001; // about 1 KB
    const app = (await import("../boot")).default;
    const res = await app.request(`/api/mail/${mail.id}/copy`, { method: "POST", body: `From: a@b.c\r\nSubject: big\r\n\r\n${"x".repeat(5000)}`, headers: { cookie: u.cookie, "Content-Type": "message/rfc822" } });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "This mail is too big to keep a copy of (limit 0.001 MB)." });
    expect((await u.caller.mails.copyInfo({ id: mail.id })).copy).toBeNull();
    // Small enough: kept, from the file.
    env.mailCopyMaxMb = 30;
    const ok = await app.request(`/api/mail/${mail.id}/copy`, { method: "POST", body: "From: a@b.c\r\nSubject: small\r\n\r\nhi", headers: { cookie: u.cookie, "Content-Type": "message/rfc822" } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ mode: "full" });
  });

  it("the view is sandboxed", async () => {
    const u = await signedIn("view1");
    await u.caller.settings.update({ mailCopies: "full", mailCopiesConsent: true });
    const { mail } = await pin(u.caller);
    const app = (await import("../boot")).default;
    const res = await app.request(`/api/mail/${mail.id}/view`, { headers: { cookie: u.cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.text()).toContain("<b>Release 2.3 sign-off</b>");
    // The EML and its attachment, in full mode: as they were, always downloads.
    const eml = await app.request(`/api/mail/${mail.id}/eml`, { headers: { cookie: u.cookie } });
    expect(eml.headers.get("content-type")).toBe("message/rfc822");
    expect(eml.headers.get("content-disposition")).toMatch(/^attachment; filename="Release 2\.3 sign-off\.eml"/);
    const { simulatedEml, SIM_ATTACHMENT } = await import("./simulator");
    const fixture = simulatedEml({ subject: SIM.subject, from: { emailAddress: { name: "Anna Bianchi", address: "anna@example.com" } }, internetMessageId: SIM.internetMessageId, receivedDateTime: "2026-10-27T15:30:00Z" });
    expect(Buffer.from(await eml.arrayBuffer()).equals(fixture)).toBe(true);
    const att = await app.request(`/api/mail/${mail.id}/attachment/0`, { headers: { cookie: u.cookie } });
    expect(att.headers.get("content-disposition")).toMatch(/^attachment; filename="notes\.bin"/);
    expect(att.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(Buffer.from(await att.arrayBuffer()).equals(SIM_ATTACHMENT)).toBe(true);
    expect((await app.request(`/api/mail/${mail.id}/attachment/1`, { headers: { cookie: u.cookie } })).status).toBe(404);
    // Without a session, or someone else's: nothing, and not a word on whether it exists.
    expect((await app.request(`/api/mail/${mail.id}/view`)).status).toBe(401);
    const other = await signedIn("view2");
    for (const path of ["view", "eml", "attachment/0"]) expect((await app.request(`/api/mail/${mail.id}/${path}`, { headers: { cookie: other.cookie } })).status).toBe(404);
    // Body mode keeps no EML nor attachments to give.
    await u.caller.settings.update({ mailCopies: "body" });
    await u.caller.mails.deleteCopy({ id: mail.id });
    await u.caller.mails.retryCopy({ id: mail.id });
    const bodyOnly = await app.request(`/api/mail/${mail.id}/eml`, { headers: { cookie: u.cookie } });
    expect(bodyOnly.status).toBe(404);
    expect(await bodyOnly.json()).toEqual({ error: "Only the text of this mail was kept, not the file nor its attachments." });
    expect(await (await app.request(`/api/mail/${mail.id}/view`, { headers: { cookie: u.cookie } })).text()).toContain("<b>Release 2.3 sign-off</b>");
  });

  it("reads are audited and purged after a year", async () => {
    const u = await signedIn("audit1");
    await u.caller.settings.update({ mailCopies: "full", mailCopiesConsent: true });
    const { mail } = await pin(u.caller);
    const app = (await import("../boot")).default;
    for (const path of ["view", "eml", "attachment/0"]) await app.request(`/api/mail/${mail.id}/${path}`, { headers: { cookie: u.cookie } });
    const reads = await q<{ via: string }>("SELECT via FROM mail_copy_reads WHERE mail_id = ? ORDER BY id", mail.id);
    expect(reads.map((r) => r.via)).toEqual(["view", "eml", "attachment"]);
    // A year and a day later they go; younger ones stay.
    const { purgeMailCopyReads } = await import("./copies");
    const DAY = 86_400_000;
    expect(await purgeMailCopyReads(Date.now() + 364 * DAY)).toBe(0);
    expect(await purgeMailCopyReads(Date.now() + 366 * DAY)).toBeGreaterThanOrEqual(3);
    expect((await q("SELECT 1 FROM mail_copy_reads WHERE mail_id = ?", mail.id)).length).toBe(0);
  });

  it("SSR never carries a mail copy", async () => {
    const u = await signedIn("ssr1");
    await u.caller.settings.update({ mailCopies: "body", mailCopiesConsent: true });
    // A mail with its copy, on a TODO due today: the dashboard's own data reaches it.
    const today = new Date();
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const { mail } = await u.caller.mails.pinTo({ mail: { source: "graph", subject: SIM.subject, internetMessageId: SIM.internetMessageId }, to: { todo: { dueOn: day } } });
    expect((await u.caller.mails.copyInfo({ id: mail.id })).copy?.mode).toBe("body");
    const { createServerSideHelpers } = await import("@trpc/react-query/server");
    const superjson = (await import("superjson")).default;
    const { appRouter } = await import("../router");
    const { prefetchSSR } = await import("../ssrQueries");
    const { userFromRequest } = await import("../context");
    const ctx = await userFromRequest(new Request("http://localhost/", { headers: { cookie: u.cookie } }));
    const helpers = createServerSideHelpers({ router: appRouter, ctx: { req: new Request("http://localhost/"), resHeaders: new Headers(), user: ctx.user, sessionId: ctx.sessionId }, transformer: superjson });
    await prefetchSSR(helpers, new URL("http://localhost/"), false);
    const state = JSON.stringify(helpers.dehydrate());
    expect(state).toContain(SIM.subject);
    expect(state).not.toContain("Hello Mario");
    expect(state).not.toContain("tracker.example.net");
    expect(state).not.toMatch(/sealed|mail_copies/);
  });

  it("orphan copies go after seven days", async () => {
    const u = await signedIn("orphan1");
    await u.caller.settings.update({ mailCopies: "body", mailCopiesConsent: true });
    const { mail, todoId } = await pin(u.caller);
    const other = await u.caller.mails.pinTo({ mail: { source: "graph", subject: "Budget 2027", internetMessageId: "<sim-2@example.com>" }, to: { todo: {} } });
    const { purgeOrphanMailCopies } = await import("./copies");
    const DAY = 86_400_000;
    const now = Date.now();
    // Both pinned: nothing marked, nothing gone.
    expect(await purgeOrphanMailCopies(now)).toBe(0);
    // One unpinned (its TODO deleted): marked by the next purge, kept for seven days.
    await q("DELETE FROM todos WHERE id = ?", todoId);
    expect(await purgeOrphanMailCopies(now)).toBe(0);
    expect(await purgeOrphanMailCopies(now + 6 * DAY)).toBe(0);
    // Pinned again meanwhile: the mark goes, the clock starts over when it's unpinned again.
    const again = await u.caller.mails.pinTo({ mail: { id: mail.id }, to: { todo: {} } });
    expect(await purgeOrphanMailCopies(now + 7 * DAY)).toBe(0);
    await q("DELETE FROM todos WHERE id = ?", again.todoId);
    expect(await purgeOrphanMailCopies(now + 8 * DAY)).toBe(0);
    expect(await purgeOrphanMailCopies(now + 15 * DAY + 1)).toBe(1);
    expect((await u.caller.mails.copyInfo({ id: mail.id })).copy).toBeNull();
    // The one still pinned keeps its copy.
    expect((await u.caller.mails.copyInfo({ id: other.mail.id })).copy?.mode).toBe("body");
  });
});

