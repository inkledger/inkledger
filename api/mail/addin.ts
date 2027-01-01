// The Outlook add-in "Pin to inkledger" (docs/outlook.md): a button in the
// mail reading pane opens a small task pane served from here, which reads the
// open mail's headers through Office.js (ReadItem: no Graph, no admin) and pins
// it to an issue, a new TODO or the pinboard. Outlook loads add-ins only over
// HTTPS (scripts/https.mjs on the local network). The pane runs inside
// Outlook, where inkledger's session cookie is not sent: it calls these routes
// with the add-in key (Settings → Outlook), which opens them and nothing else.
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { breakGlassOwner } from "../queries/accounts";
import { getDb } from "../queries/connection";
import { mailAddinKeys, mails, settings, users, type User } from "@db/schema";
import { z } from "zod";
import { CopyError, copyMode, copyUploadMaxBytes, keepCopy } from "./copies";
import { appRouter } from "../router";
import { addinKeyHash } from "../routers/mails";
import { withLocale } from "../lib/i18n";
import { ssoEnforced } from "../sso/store";
import { t } from "@contracts/i18n";

const BASE = "/api/outlook";
/** The pane: a page of the app's build (outlook.html, src/outlook/), drawn with its design system. */
const PANE = "/outlook.html";
/** The add-in's id: one add-in, whatever server it points at (a mailbox installs one). */
const ADDIN_ID = "6d3f1c2e-8a4b-4f7e-9c1d-2b5e7a9f0c31";

/** Where Outlook shows add-ins in a frame (on the web; the apps embed them without one). */
const OUTLOOK_FRAMES = [
  "https://outlook.office.com",
  "https://outlook.office365.com",
  "https://outlook.cloud.microsoft",
  "https://outlook.live.com",
  "https://*.officeapps.live.com",
];
/**
 * Office.js loads more of itself from Microsoft's hosts (which ones vary by
 * client), may evaluate code and start blob workers, and talks to Outlook:
 * the pane allows any https source for that. It shows only text (never markup
 * from the server or a mail), and its key lives in Outlook, not in a cookie.
 */
const PANE_CSP = [
  "default-src 'self' https:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https: blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' https: wss:",
  "frame-src 'self' https:",
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' data: https:",
  "font-src 'self' data: https:",
  `frame-ancestors 'self' ${OUTLOOK_FRAMES.join(" ")}`,
].join("; ");

/** Registered before secureHeaders: the pane may be framed by Outlook (and only by it). */
export const outlookFrames: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.req.path === PANE) {
    c.res.headers.delete("X-Frame-Options");
    // Outlook's own page opens the pane: isolating it from that page would cut Office.js off.
    c.res.headers.delete("Cross-Origin-Opener-Policy");
    c.res.headers.set("Content-Security-Policy", PANE_CSP);
  }
  if (c.req.path.startsWith(`${BASE}/`)) c.res.headers.delete("Cross-Origin-Resource-Policy");
};

const escapeXml = (s: string) => s.replace(/[<>&"']/g, ch => `&#${ch.charCodeAt(0)};`);

/** The server's own address as Outlook reaches it (behind the HTTPS proxy: its host, https). */
function originOf(c: Context): string {
  const host = c.req.header("host") ?? new URL(c.req.url).host;
  return `https://${host}`;
}

function manifestXml(origin: string): string {
  const o = escapeXml(origin);
  const en = (k: "button" | "buttonTip") => escapeXml(withLocale("en", () => t(`server.outlook.${k}`)));
  const it = (k: "button" | "buttonTip") => escapeXml(withLocale("it", () => t(`server.outlook.${k}`)));
  // Each slot gets its own size (scripts/icons.mjs), not one picture scaled by Outlook.
  const icon = (size: number) => `${o}/icon-${size}.png`;
  // 1.1 (Mailbox 1.5) lets the pane stay open and follow the mail selected; older clients read 1.0.
  const overrides = (minVersion: string, pinnable: boolean) => `    <Requirements><bt:Sets DefaultMinVersion="${minVersion}"><bt:Set Name="Mailbox"/></bt:Sets></Requirements>
    <Hosts>
      <Host xsi:type="MailHost">
        <DesktopFormFactor>
          <ExtensionPoint xsi:type="MessageReadCommandSurface">
            <OfficeTab id="TabDefault">
              <Group id="inkledgerGroup">
                <Label resid="Group.Label"/>
                <Control xsi:type="Button" id="inkledgerPin">
                  <Label resid="Pin.Label"/>
                  <Supertip><Title resid="Pin.Label"/><Description resid="Pin.Tip"/></Supertip>
                  <Icon><bt:Image size="16" resid="Icon.16"/><bt:Image size="32" resid="Icon.32"/><bt:Image size="80" resid="Icon.80"/></Icon>
                  <Action xsi:type="ShowTaskpane"><SourceLocation resid="Pane.Url"/>${pinnable ? "<SupportsPinning>true</SupportsPinning>" : ""}</Action>
                </Control>
              </Group>
            </OfficeTab>
          </ExtensionPoint>
        </DesktopFormFactor>
      </Host>
    </Hosts>
    <Resources>
      <bt:Images>${[16, 32, 80].map(s => `<bt:Image id="Icon.${s}" DefaultValue="${icon(s)}"/>`).join("")}</bt:Images>
      <bt:Urls><bt:Url id="Pane.Url" DefaultValue="${o}/outlook.html"/></bt:Urls>
      <bt:ShortStrings>
        <bt:String id="Group.Label" DefaultValue="inkledger"/>
        <bt:String id="Pin.Label" DefaultValue="${en("button")}"><bt:Override Locale="it-IT" Value="${it("button")}"/></bt:String>
      </bt:ShortStrings>
      <bt:LongStrings>
        <bt:String id="Pin.Tip" DefaultValue="${en("buttonTip")}"><bt:Override Locale="it-IT" Value="${it("buttonTip")}"/></bt:String>
      </bt:LongStrings>
    </Resources>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<OfficeApp xmlns="http://schemas.microsoft.com/office/appforoffice/1.1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:bt="http://schemas.microsoft.com/office/officeappbasictypes/1.0" xmlns:mailappor="http://schemas.microsoft.com/office/mailappversionoverrides/1.0" xsi:type="MailApp">
  <Id>${ADDIN_ID}</Id>
  <Version>1.1.0.0</Version>
  <ProviderName>inkledger</ProviderName>
  <DefaultLocale>en-US</DefaultLocale>
  <DisplayName DefaultValue="inkledger"/>
  <Description DefaultValue="${en("buttonTip")}"><Override Locale="it-IT" Value="${it("buttonTip")}"/></Description>
  <IconUrl DefaultValue="${icon(64)}"/>
  <HighResolutionIconUrl DefaultValue="${icon(128)}"/>
  <SupportUrl DefaultValue="${o}/"/>
  <AppDomains><AppDomain>${o}</AppDomain></AppDomains>
  <Hosts><Host Name="Mailbox"/></Hosts>
  <Requirements><Sets><Set Name="Mailbox" MinVersion="1.1"/></Sets></Requirements>
  <FormSettings>
    <Form xsi:type="ItemRead">
      <DesktopSettings><SourceLocation DefaultValue="${o}/outlook.html"/><RequestedHeight>360</RequestedHeight></DesktopSettings>
    </Form>
  </FormSettings>
  <Permissions>ReadItem</Permissions>
  <Rule xsi:type="RuleCollection" Mode="Or"><Rule xsi:type="ItemIs" ItemType="Message" FormType="Read"/></Rule>
  <DisableEntityHighlighting>false</DisableEntityHighlighting>
  <VersionOverrides xmlns="http://schemas.microsoft.com/office/mailappversionoverrides" xsi:type="VersionOverridesV1_0">
${overrides("1.3", false)}
    <VersionOverrides xmlns="http://schemas.microsoft.com/office/mailappversionoverrides/1.1" xsi:type="VersionOverridesV1_1">
${overrides("1.5", true)}
    </VersionOverrides>
  </VersionOverrides>
</OfficeApp>
`;
}

/** How stale a key's "last used" may get before a call notes it again. */
const KEY_USE_NOTED_MS = 5 * 60_000;

/** The key's owner, if the key is valid (its use noted); while single sign-on is enforced, only an account whose session would count too, as for agent keys. */
async function keyUser(c: Context): Promise<User | null> {
  const key = c.req.header("authorization")?.match(/^Bearer (ikl_ol_[\w-]{20,})$/)?.[1];
  if (!key) return null;
  const db = getDb();
  const [row] = await db
    .select({ id: mailAddinKeys.id, user: users })
    .from(mailAddinKeys)
    .innerJoin(users, eq(users.id, mailAddinKeys.userId))
    .where(and(eq(mailAddinKeys.keyHash, addinKeyHash(key)), isNull(users.disabledAt)));
  if (!row || row.user.mustChangePassword) return null;
  if (row.user.authSource === "local" && !breakGlassOwner(row.user) && (await ssoEnforced())) return null;
  // Noted to the minute or so: a pane calls several routes per mail, and each needn't write.
  const now = Date.now();
  await db
    .update(mailAddinKeys)
    .set({ lastUsedAt: new Date(now) })
    .where(and(eq(mailAddinKeys.id, row.id), or(isNull(mailAddinKeys.lastUsedAt), lt(mailAddinKeys.lastUsedAt, new Date(now - KEY_USE_NOTED_MS)))));
  return row.user;
}

/** Runs the procedures the add-in may use, as the key's owner (`known`: already checked by the route). */
async function asKeyOwner(
  c: Context,
  run: (caller: ReturnType<typeof appRouter.createCaller>, user: User) => Promise<unknown>,
  known?: User,
): Promise<Response> {
  const user = known ?? (await keyUser(c));
  if (!user) return c.json({ error: t("server.mails.badKey") }, 401);
  // The pane is a device of its own (its id kept by Outlook for the mailbox): it has its own bucket.
  const device = c.req.header("x-device-id")?.trim();
  const deviceId = device && /^[\w-]{8,64}$/.test(device) ? device : undefined;
  const caller = appRouter.createCaller({ req: c.req.raw, resHeaders: new Headers(), user, sessionId: null, deviceId });
  try {
    return c.json({ ok: true, data: await run(caller, user) });
  } catch (e) {
    if (!(e instanceof TRPCError)) throw e;
    return c.json({ error: e.message }, getHTTPStatusCodeFromError(e) as 400);
  }
}

/** What the pane sends with a copy: the mail's headers (as for a pin) and the whole message, base64 (within the server's limit as set now). */
const copyInput = () => z.object({ mail: z.record(z.string(), z.unknown()), eml: z.string().min(1).max(copyUploadMaxBytes()) });

export function registerOutlookRoutes(app: Hono<{ Bindings: HttpBindings }>) {
  app.get(`${BASE}/manifest.xml`, c =>
    c.body(manifestXml(originOf(c)), 200, {
      "Content-Type": "application/xml; charset=utf-8",
      "Content-Disposition": 'attachment; filename="inkledger-outlook.xml"',
    }),
  );
  // Add-ins installed from the first manifest open the pane here.
  app.get(`${BASE}/taskpane.html`, c => c.redirect(PANE, 302));

  /** The key works; the pane takes the user's theme colour. */
  app.get(`${BASE}/me`, c =>
    asKeyOwner(c, async (_caller, user) => {
      const [s] = await getDb().select({ themeColor: settings.themeColor, themeVariant: settings.themeVariant, themeContrast: settings.themeContrast }).from(settings).where(eq(settings.userId, user.id));
      // Whether the pane sends the open mail's copy after a pin (docs/work/ideas/mail-copies.md R-1.6).
      return { themeColor: s?.themeColor ?? "#B5562F", themeVariant: s?.themeVariant ?? "standard", themeContrast: s?.themeContrast ?? "system", mailCopies: await copyMode(user.id) };
    }),
  );
  app.get(`${BASE}/issues`, c =>
    asKeyOwner(c, async caller => {
      const q = (c.req.query("q") ?? "").trim().slice(0, 200);
      const r = await caller.issues.list({ search: q, includeDone: !!q, includeUnassigned: !!q, pageSize: 8 });
      return r.issues.map(i => ({ key: i.key, summary: i.summary, connectionId: i.connectionId }));
    }),
  );
  app.get(`${BASE}/places`, c =>
    asKeyOwner(c, caller => caller.mails.placesOf({ internetMessageId: c.req.query("messageId") || null, exchangeId: c.req.query("exchangeId") || null })),
  );
  /** The buckets, and the one this pane has on (null: everything). */
  app.get(`${BASE}/buckets`, c =>
    asKeyOwner(c, async caller => {
      const r = await caller.buckets.list();
      return { buckets: r.buckets.map(b => ({ id: b.id, name: b.name })), active: r.active };
    }),
  );
  app.post(`${BASE}/bucket`, async c => {
    const body: unknown = await c.req.json().catch(() => null);
    return asKeyOwner(c, caller => caller.buckets.setActive(body as Parameters<typeof caller.buckets.setActive>[0]));
  });
  app.get(`${BASE}/boards`, c =>
    asKeyOwner(c, async caller => (await caller.pinboard.boards()).filter(b => !b.follow).map(b => ({ id: b.id, name: b.name }))),
  );
  app.post(`${BASE}/save`, async c => {
    const body: unknown = await c.req.json().catch(() => null);
    return asKeyOwner(c, caller => caller.mails.save(body as Parameters<typeof caller.mails.save>[0]));
  });
  app.post(`${BASE}/pin`, async c => {
    const body: unknown = await c.req.json().catch(() => null);
    return asKeyOwner(c, caller => caller.mails.pinTo(body as Parameters<typeof caller.mails.pinTo>[0]));
  });
  /** The open mail's copy, read by Outlook itself (Mailbox 1.14 getAsFileAsync): kept for the mail it pinned. */
  app.post(`${BASE}/copy`, async c => {
    // The key first: the body is a whole mail, parsed and decoded only for its owner.
    const owner = await keyUser(c);
    if (!owner) return c.json({ error: t("server.mails.badKey") }, 401);
    const body = copyInput().safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: t("server.mails.copy.badEml") }, 400);
    const raw = Buffer.from(body.data.eml, "base64");
    return asKeyOwner(c, async (caller, user) => {
      // The same mail the pin saved (by its Message-ID or Exchange id): save's own checks apply.
      const mail = await caller.mails.save(body.data.mail as Parameters<typeof caller.mails.save>[0]);
      try {
        return { mailId: mail.id, ...(await keepCopy(user.id, mail.id, raw, "addin")) };
      } catch (e) {
        if (!(e instanceof CopyError)) throw e;
        if (e.kind !== "off" && e.kind !== "other") await getDb().update(mails).set({ copyError: e.message }).where(eq(mails.id, mail.id));
        const code = ({ off: "FORBIDDEN", tooLarge: "PAYLOAD_TOO_LARGE", badEml: "BAD_REQUEST", other: "CONFLICT" } as const)[e.kind];
        throw new TRPCError({ code, message: e.message });
      }
    }, owner);
  });
}
