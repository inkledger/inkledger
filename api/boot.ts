// First import: settles the system time zone before any Date is created.
import "./lib/tz";
import { localeMiddleware } from "./lib/i18n";
import { createServer as createHttpsServer } from "node:https";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { compress } from "hono/compress";
import type { HttpBindings } from "@hono/node-server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { appRouter } from "./router";
import { createContext } from "./context";
import { env } from "./lib/env";
import { requestHost } from "./lib/requestHost";
import { closeDb, initDb, pingDb } from "./queries/connection";
import { registerAttachmentRoutes, UPLOAD_MAX_BYTES } from "./attachments";
import { registerIdeaFileRoutes } from "./ideaFiles";
import { registerChatFileRoutes } from "./chat/files";
import { registerAgentFileRoutes } from "./agent/files";
import { AGENT_ATTACHMENT_PATH, AGENT_BASE, refused } from "./agent/http";
import { CHAT_FILE_MAX_BYTES } from "@contracts/chat";
import { IDEA_FILE_MAX_BYTES } from "@contracts/ideaFiles";
import { registerDownloadRoutes } from "./downloads";
import { registerModuleRoutes } from "./modules/routes";
import { registerHookRoutes } from "./hooks";
import { outlookFrames, registerOutlookRoutes } from "./mail/addin";
import { copyUploadMaxBytes, registerCopyRoutes } from "./mail/copies";
import { flushEgress, installEgressLog, stopEgressLog } from "./lib/egress";
import { startBackground, type Stop } from "./roles";
import { registerStoreRoutes } from "./store/routes";
import { registerAuditRoutes } from "./auditExport";
import { registerBackupRoutes } from "./backupDownload";
import { registerUserDataRoutes } from "./gdpr/routes";
import { registerFeedbackRoutes } from "./feedback/routes";
import { registerAgentRoutes } from "./agent/routes";
import { FEEDBACK_SCREENSHOT_MAX_BYTES } from "@contracts/feedback";
import { flushAudit } from "./lib/audit";
import { BUNDLE_MAX_BYTES, MODULES_PATH } from "@contracts/modules";
import { isAllowedHost } from "./lib/security";
import { loadTls } from "./lib/tls";
import { requestLog } from "./lib/requestLog";
import { inMaintenance } from "./lib/maintenance";
import { allowedHostsNow } from "./lib/serverHosts";
import { beginShutdown } from "./lib/shutdown";
import { registerEventRoutes } from "./events";
import { registerDeskChatRoutes } from "./desk/chat";
import { registerDeskCodeRoutes } from "./desk/code";
import { closeAllStreams } from "./lib/userEvents";
import { ollamaRefusal } from "./ai/providers/ollama";
import { ollamaConfig } from "./ai/settings";
import { settleInFlightSyncs } from "./sync/orchestrator";
import { t } from "@contracts/i18n";
import { DEFAULT_ADMIN } from "@contracts/accounts";
import { defaultAdminPending, ensureAdmin } from "./queries/accounts";
import { registerOpsRoutes, timeRequests } from "./ops/routes";
import { registerSsoRoutes } from "./sso/routes";
import { registerScimRoutes } from "./scim/routes";
import { runnerState } from "./code";
import { releaseFiles } from "./lib/releaseFiles";
import { serverVersion, versionInfo } from "./lib/version";
import { staleBuildAnswer } from "./lib/appBuild";
import { startProcessBeat } from "./cluster/registry";
import { canaryGate, refreshCanary, watchCanary } from "./cluster/canary";

// Connect and migrate before answering anything (Postgres; PGlite in tests).
await initDb();
// A new server starts with its admin; its default password must go first.
if (!process.env.VITEST) {
  if (await ensureAdmin()) console.log(`[accounts] made the admin account "${DEFAULT_ADMIN}"`);
  if (await defaultAdminPending()) {
    console.warn(`[accounts] the "${DEFAULT_ADMIN}" account still has its default password: sign in and change it now`);
  }
}

const app = new Hono<{ Bindings: HttpBindings }>();

// Timed first: the answers of the gates below count too.
timeRequests(app);

// A request line in absolute form ("GET https://x/… HTTP/1.1") sets the URL, scheme included,
// which clientIp reads to tell this server's own TLS: only a proxy is sent one.
app.use(async (c, next) => {
  const target = (c.env as HttpBindings | undefined)?.incoming?.url;
  if (target !== undefined && !target.startsWith("/")) return c.text("Bad Request", 400);
  await next();
});

// A rebound DNS name pointing at 127.0.0.1 must not reach the API or the SPA.
app.use(async (c, next) => {
  if (!isAllowedHost(c.req.header("host"), await allowedHostsNow())) {
    return c.text("Misdirected Request", 421);
  }
  await next();
});
// No HSTS: the header pins the whole host, every port, to https, whoever ends
// TLS (this server's own port, or a proxy). Once a browser stored it for localhost,
// the plain-HTTP servers on :47823 / :3000 no longer opened there.
// Outer: the Outlook task pane may be framed by Outlook, which secureHeaders would refuse.
app.use(outlookFrames);
app.use(secureHeaders({ strictTransportSecurity: false }));
app.use(localeMiddleware);
// A canary switched off from the Cluster page serves no app: a link to production instead (api/cluster/canary.ts).
if (env.role === "canary") app.use(canaryGate());
// JSON and populated SSR HTML travel compressed; the event stream never is:
// it would be held back until a buffer filled.
app.use("/api/trpc/*", compress());
app.use("/", compress());
app.use("/login", compress());
// Paths only: a query (tRPC inputs: an invite's token) or a webhook's token never reaches the log.
if (env.isProduction) app.use("/api/*", requestLog());
// JSON RPC stays small; only attachment uploads may carry files.
const smallBody = bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: "Payload Too Large" }, 413) });
// A picture into an idea (contracts/ideaFiles.ts), with room for the multipart around it.
const ideaFileBody = bodyLimit({
  maxSize: IDEA_FILE_MAX_BYTES + 64 * 1024,
  onError: (c) => c.json({ error: t("server.ideas.fileTooLarge", { mb: IDEA_FILE_MAX_BYTES / 1024 / 1024 }) }, 413),
});
// A feedback's screenshot (contracts/feedback.ts), with room for the multipart around it.
const feedbackShotBody = bodyLimit({
  maxSize: FEEDBACK_SCREENSHOT_MAX_BYTES + 64 * 1024,
  onError: (c) => c.json({ error: t("server.feedback.screenshotTooLarge", { mb: 1 }) }, 413),
});
// A file into a chat (contracts/chat.ts), with room for the multipart around it.
const chatFileBody = bodyLimit({
  maxSize: CHAT_FILE_MAX_BYTES + 64 * 1024,
  onError: (c) => c.json({ error: t("server.chat.fileTooLargeAny", { mb: CHAT_FILE_MAX_BYTES / 1024 / 1024 }) }, 413),
});
const uploadBody = bodyLimit({
  maxSize: UPLOAD_MAX_BYTES,
  onError: (c) => c.json({ error: t("server.attachments.tooLarge") }, 413),
});
// An issue's plans and resolutions imported at once (api/work/import.ts: up to 200 of them).
const workImportBody = bodyLimit({ maxSize: 16 * 1024 * 1024, onError: (c) => c.json({ error: t("server.work.importTooLarge", { mb: 16 }) }, 413) });
const moduleBody = bodyLimit({
  maxSize: BUNDLE_MAX_BYTES,
  onError: (c) => c.json({ ok: false, reason: "too-large" }, 413),
});
// A whole mail dropped for its copy: up to MAIL_COPY_MAX_MB (docs/work/ideas/mail-copies.md R-1.4).
const mailCopyBody = (c: Parameters<typeof uploadBody>[0], next: Parameters<typeof uploadBody>[1]) =>
  bodyLimit({ maxSize: copyUploadMaxBytes(), onError: (cc) => cc.json({ error: t("server.mails.copy.tooLarge", { mb: env.mailCopyMaxMb }) }, 413) })(c, next);
app.use((c, next) =>
  c.req.method === "POST" && (/^\/api\/mail\/\d+\/copy$/.test(c.req.path) || c.req.path === "/api/outlook/copy")
    ? mailCopyBody(c, next)
    : c.req.method === "POST" && (/^\/api\/issues\/[^/]+\/attachments$/.test(c.req.path) || c.req.path === AGENT_ATTACHMENT_PATH)
    ? uploadBody(c, next)
    : c.req.method === "POST" && /^\/api\/ideas\/\d+\/files$/.test(c.req.path)
    ? ideaFileBody(c, next)
    : c.req.method === "POST" && /^\/api\/feedback\/\d+\/screenshot$/.test(c.req.path)
    ? feedbackShotBody(c, next)
    : c.req.method === "POST" && /^\/api\/chat\/\d+\/files$/.test(c.req.path)
    ? chatFileBody(c, next)
    : c.req.method === "POST" && c.req.path === `${MODULES_PATH}/upload`
      ? moduleBody(c, next)
      : c.req.method === "POST" && c.req.path === "/api/agent/v1/work/import"
        ? workImportBody(c, next)
        : smallBody(c, next),
);

/** The procedures a tRPC path names, or null for a path that doesn't decode (tRPC would throw on it). */
const procedurePath = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

// A restore replacing the database: no write lands meanwhile (said, not lost). The
// backup's own calls go on (a restore by hand when one failed and left the server closed).
app.use("/api/*", async (c, next) => {
  // Every procedure of a batch must be the backup's: a write batched behind one is refused too.
  const backupOnly = c.req.path.startsWith("/api/trpc/") && (procedurePath(c.req.path.slice("/api/trpc/".length)) ?? "").split(",").every((p) => p.startsWith("backup."));
  if (inMaintenance() && c.req.method !== "GET" && c.req.method !== "HEAD" && !backupOnly) {
    return c.json({ error: t("server.maintenance") }, 503);
  }
  await next();
});

/** The one path a cross-site POST may reach: a SAML identity provider's answer (ACS). */
const SAML_ACS = /^\/api\/sso\/\d+\/acs$/;

// CSRF defence in depth (cookies are SameSite=Lax): state-changing requests
// must come from our own origin when the browser sends one.
app.use("/api/*", async (c, next) => {
  // What the browser says started the request: another site (another port of this host is
  // "same-site") can't send a write, nor open a query (some write), even without an Origin.
  // A webhook or an add-in key is no browser's cookie: nothing to forge there.
  const site = c.req.header("sec-fetch-site");
  const fromElsewhere = site === "cross-site" || site === "same-site";
  const keyed = c.req.path.startsWith("/api/hooks/") || /^Bearer\s/i.test(c.req.header("authorization") ?? "");
  // A SAML identity provider posts its answer from its own site (no cookie is trusted there:
  // the answer must match a request this server keeps, api/sso/saml.ts). This path only.
  if (c.req.method === "POST" && SAML_ACS.test(c.req.path)) return next();
  if (fromElsewhere && !keyed && (c.req.method !== "GET" && c.req.method !== "HEAD" ? true : c.req.path.startsWith("/api/trpc/"))) {
    return c.json({ error: "Forbidden origin" }, 403);
  }
  // Queries too (some write): a browser without Sec-Fetch-Site still says Origin.
  if ((c.req.method !== "GET" && c.req.method !== "HEAD") || c.req.path.startsWith("/api/trpc/")) {
    const origin = c.req.header("origin");
    // Behind a proxy that rewrites Host (Codespaces), the host the browser addressed (TRUST_FORWARDED_HOST).
    const host = requestHost((name) => c.req.header(name), env.trustForwardedHost);
    if (origin && host) {
      // "null" (sandboxed/opaque origins) and garbage fail to parse: refuse.
      let originHost: string | null;
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = null;
      }
      if (originHost !== host) return c.json({ error: "Forbidden origin" }, 403);
    }
  }
  await next();
});

app.onError((err, c) => {
  // An agent's call that failed before its handler, looking its key up: nothing was done yet.
  if (c.req.path.startsWith(`${AGENT_BASE}/`)) return refused(c, err);
  console.error(err);
  return c.json({ error: "Internal Server Error" }, 500);
});

// Readiness, Prometheus metrics, request timing and the global route limits (api/ops).
registerOpsRoutes(app);
app.get("/api/health", async (c) => {
  if (!(await pingDb())) return c.json({ status: "error" }, 503);
  // The AI runner, when one is set up: down only stops people's agents reading the repositories (never the server's health).
  const aiRunner = await runnerState();
  const version = serverVersion();
  return c.json(aiRunner === "off" ? { status: "ok", version } : { status: "ok", version, aiRunner });
});
// Which app versions this server works with: the page's update gate and the desktop app's updater
// read it before any sign-in. Never cached: a deployment changes it under the same URL.
app.get("/api/version", async (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ ...versionInfo(), files: await releaseFiles() });
});
registerAttachmentRoutes(app);
registerDownloadRoutes(app);
registerModuleRoutes(app);
registerStoreRoutes(app);
registerHookRoutes(app);
registerOutlookRoutes(app);
registerCopyRoutes(app);
registerIdeaFileRoutes(app);
registerChatFileRoutes(app);
registerAgentFileRoutes(app);
registerEventRoutes(app);
registerDeskChatRoutes(app);
registerDeskCodeRoutes(app);
registerAuditRoutes(app);
registerBackupRoutes(app);
registerSsoRoutes(app);
// SCIM sits outside /api (its clients expect /scim/v2): its own 404s, maintenance and token check.
registerScimRoutes(app);
registerUserDataRoutes(app);
registerFeedbackRoutes(app);
// A coding agent reading the user's issues with an agent key (no session).
registerAgentRoutes(app);
app.use("/api/trpc/*", async (c) => {
  const stale = staleBuildAnswer(c.req.raw);
  if (stale) return stale;
  if (procedurePath(c.req.path) === null) return c.json({ error: "Bad Request" }, 400);
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req: c.req.raw,
    router: appRouter,
    // c.env is undefined outside the Node server (app.request in tests).
    createContext: (opts) =>
      createContext(opts, (c.env as HttpBindings | undefined)?.incoming?.socket?.remoteAddress),
  });
});
app.all("/api/*", (c) => c.json({ error: "Not Found" }, 404));

export default app;

// Every call the server makes out is counted by host (Settings → Network).
installEgressLog();

// A local model on a public address is refused unless allowed (docs/work/ideas/triage.md R-2.8): said once, at start,
// for the address in effect (Settings › AI over OLLAMA_URL). A database not ready yet says nothing.
void ollamaConfig()
  .then((cfg) => ollamaRefusal({ url: cfg.url, allowPublic: cfg.allowPublic, simulator: env.ollamaSimulator }))
  .then((why) => {
    if (why === "public") console.warn(`[ai] the local model's address is not on this machine or its network: AI features stay off (OLLAMA_ALLOW_PUBLIC=1 allows it)`);
    if (why === "unresolved") console.warn(`[ai] the local model's host doesn't resolve: AI features stay off`);
  })
  .catch(() => undefined);

// The background jobs, where the role runs them (api/roles.ts). In dev the module is re-evaluated
// on reload: one set per process.
const g = globalThis as { __iklStopBackground?: Stop };
void g.__iklStopBackground?.();
const stopBackground = startBackground();
g.__iklStopBackground = stopBackground;

// This process in the Cluster page's registry (api/cluster/registry.ts): its row now and on a beat,
// deleted at a clean stop. A canary reads its switch on each beat too, and at once when it moves.
const gc = globalThis as { __iklStopBeat?: () => Promise<void>; __iklStopCanaryWatch?: () => void };
void gc.__iklStopBeat?.();
gc.__iklStopCanaryWatch?.();
const canary = env.role === "canary";
// Not under the unit tests: they reset the database under it (cluster.status adds the answering process itself).
const beat = process.env.VITEST ? { first: Promise.resolve(), stop: () => Promise.resolve() } : startProcessBeat(canary ? { onBeat: () => refreshCanary().then(() => undefined) } : {});
const stopBeat = beat.stop;
gc.__iklStopBeat = stopBeat;
gc.__iklStopCanaryWatch = canary ? watchCanary() : undefined;
// Registered, and a canary's switch read, before the first request is served: a canary starts closed
// and stays so until it has read the switch (a failed read: closed, read again on the next beat).
await beat.first;
if (canary) await refreshCanary().catch((e: unknown) => console.warn(`[cluster] canary switch not read: ${String(e)}`));

if (env.isProduction || env.serveBuild) {
  const { serve } = await import("@hono/node-server");
  const { serveStaticFiles } = await import("./lib/vite");
  serveStaticFiles(app);

  const server = serve({ fetch: app.fetch, port: env.port }, () => {
    console.log(`Server running on http://localhost:${env.port}/`);
    if (env.serveBuild) console.log("Serving the production build with the development configuration");
    if (env.readOnly) console.log("Read-only (PROVIDERS_READ_ONLY / JIRA_READ_ONLY): writes to trackers are refused");
  });
  // Plain HTTP stays beside it: the health check, the deployment script and Tailscale use it.
  const tls = env.tlsDir ? loadTls(env.tlsDir) : null;
  if (tls && !tls.on) console.warn(`HTTPS off: ${tls.reason}`);
  if (tls?.on && tls.warning) console.warn(`[https] ${tls.warning}`);
  const secureServer = tls?.on
    ? serve({ fetch: app.fetch, port: env.httpsPort, createServer: createHttpsServer, serverOptions: { cert: tls.cert, key: tls.key } }, () => {
        console.log(`HTTPS on port ${env.httpsPort}`);
      })
    : undefined;
  secureServer?.on("error", (e: Error) => console.error(`HTTPS off: ${e.message}`));
  const servers = secureServer ? [server, secureServer] : [server];

  const shutdown = async (signal: string) => {
    console.log(`${signal} received, shutting down`);
    setTimeout(() => process.exit(1), 10_000).unref();
    // No new sync from now on; a sync cut mid-write would leave the outbox /
    // issues half updated, so the running ones finish first.
    beginShutdown();
    // Egress counts are flushed once below, not by their timer meanwhile.
    stopEgressLog();
    // Open event streams would keep server.close waiting forever.
    closeAllStreams();
    // Bounded: a pass stuck on Jira must not hold the exit until the hard kill.
    const atMost = (p: Promise<unknown> | undefined, ms: number) =>
      Promise.race([p, new Promise<void>((resolve) => setTimeout(resolve, ms).unref())]);
    await Promise.all([
      ...servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
      // Every background job (sync, planning, the mail check, agents' timers, purges, backups): the lease given up.
      atMost(stopBackground(), 5_000),
      settleInFlightSyncs(5_000),
      // Its row in the Cluster page's registry goes: a clean stop isn't a silent process.
      atMost(stopBeat(), 2_000),
    ]);
    await flushEgress().catch(() => undefined);
    await flushAudit().catch(() => undefined);
    await closeDb();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}
