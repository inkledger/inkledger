// Licences activated per server (WP-19). A licence (v1, unchanged) unlocks a
// product only on a server the store activated it for: the store hands this
// server a token naming its instance (instance.ts), signed with the store's
// activation key, valid 90 days and renewed before it ends. At most a few
// servers per licence at a time (the store counts them).
//
// Needed on every real server, development included: a licence that was only
// signed (never activated by the store) must not unlock anything, or anyone
// running a dev server could make their own. Not needed under unit tests that
// don't ask for it, or when a trusted extra key is set (MODULES_TRUST_EXTRA_KEY,
// e2e and studio servers with their own test modules). Without the activation key in this build (keys.ts
// ACTIVATION_KEYS empty) nothing can be checked: activation is not asked and
// the server says so at start.
import { verifyEnvelope } from "../vendor/seal/envelope";
import { env } from "../lib/env";
import { DAY_MS } from "@contracts/time";
import { getServerSetting, updateServerSetting } from "../lib/serverSettings";
import { StoreError, postStore } from "../store/client";
import { ACTIVATION_KEYS, asPem, extraKey } from "./keys";
import { instance, proofMessage } from "./instance";
import { licenceRenewals } from "../ops/alerts";

const ACTIVATION_CONTEXT = "inkledger-activation-v1\n";
const TOKENS_KEY = "modules.activations";
const GRACE_KEY = "modules.grace";
/** Licences freed here (Deactivate, or a slot released at the store), by server: no renewal takes them back. */
const FREED_KEY = "modules.freedHere";
/** Renewed when less than this is left. */
const RENEW_BEFORE_MS = 30 * DAY_MS;
/** The store unreachable when renewing (network, 5xx): a token keeps working this long past its end. */
export const GRACE_MS = 30 * DAY_MS;
/** Clocks differ: a token is still good a day past its end. */
const SKEW_MS = DAY_MS;

export type ActivationPayload = { lic: string; product: string; inst: string; iat: number; exp: number; v: 1 };

/** The activation keys trusted: the build's; under Vitest, a test's own (TEST_ACTIVATION_KEY) too. */
const activationKeys = (): string[] => [...ACTIVATION_KEYS, ...(process.env.VITEST && process.env.TEST_ACTIVATION_KEY ? [process.env.TEST_ACTIVATION_KEY] : [])];

/** Whether this server must hold an activation for its licences: always, but under Vitest only when a test asks (TEST_ACTIVATION_REQUIRED). */
const activationRequired = () =>
  (!process.env.VITEST || process.env.TEST_ACTIVATION_REQUIRED === "1") && !extraKey() && activationKeys().length > 0;

/** A token from the store, checked: its signature, version and shape (not yet whose it is). */
function readActivation(token: string): ActivationPayload | null {
  const v = verifyEnvelope(token, { context: ACTIVATION_CONTEXT, keys: activationKeys().map(asPem) });
  if (!v.ok) return null;
  try {
    const p = JSON.parse(v.payload.toString("utf8")) as Partial<ActivationPayload>;
    return typeof p.lic === "string" && typeof p.product === "string" && typeof p.inst === "string" && typeof p.iat === "number" && typeof p.exp === "number" && p.v === 1
      ? (p as ActivationPayload)
      : null;
  } catch {
    return null;
  }
}

/** Tokens of this server's instance, by licence id. */
type Tokens = Record<string, Record<string, string>>;
const tokens = async () => getServerSetting<Tokens>(TOKENS_KEY, {});
/** Licence id → until when the store being unreachable is forgiven. */
const graces = async () => getServerSetting<Record<string, number>>(GRACE_KEY, {});

// Changed in one step: two licences activated at once (a renewal, a restore) both keep theirs.
async function saveToken(licenseId: string, token: string | null) {
  await updateServerSetting<Tokens>(TOKENS_KEY, {}, (all) => {
    const mine = { ...(all[instance().id] ?? {}) };
    if (token) mine[licenseId] = token;
    else delete mine[licenseId];
    return { ...all, [instance().id]: mine };
  });
}

/** Drops a licence's token only while it is still `expected` (one saved meanwhile stays); true when dropped. */
async function dropTokenIf(licenseId: string, expected: string): Promise<boolean> {
  let dropped = false;
  await updateServerSetting<Tokens>(TOKENS_KEY, {}, (all) => {
    const mine = { ...(all[instance().id] ?? {}) };
    dropped = mine[licenseId] === expected;
    if (!dropped) return all;
    delete mine[licenseId];
    return { ...all, [instance().id]: mine };
  });
  return dropped;
}

const freedHere = async (): Promise<string[]> => (await getServerSetting<Record<string, string[]>>(FREED_KEY, {}))[instance().id] ?? [];

async function setFreed(licenseId: string, freed: boolean) {
  await updateServerSetting<Record<string, string[]>>(FREED_KEY, {}, (all) => {
    const mine = (all[instance().id] ?? []).filter((id) => id !== licenseId);
    return { ...all, [instance().id]: freed ? [...mine, licenseId] : mine };
  });
}

async function setGrace(licenseId: string, until: number | null) {
  await updateServerSetting<Record<string, number>>(GRACE_KEY, {}, (saved) => {
    const g = { ...saved };
    if (until === null) delete g[licenseId];
    else g[licenseId] = until;
    return g;
  });
}

export type ActivationState =
  | { state: "active"; exp: number }
  | { state: "grace"; until: number }
  | { state: "missing" }
  | { state: "not-required" };

let memo: { at: number; value: Map<string, ActivationState> } | null = null;
/** Checks are cached a minute (every module file asks). */
const MEMO_MS = 60_000;
export const forgetActivations = () => {
  memo = null;
};

/** Each stored licence's activation here, by licence id. */
export async function activationStates(licenses: { id: string; product: string }[], now = Date.now()): Promise<Map<string, ActivationState>> {
  if (!activationRequired()) return new Map(licenses.map((l) => [l.id, { state: "not-required" }]));
  if (memo && now - memo.at < MEMO_MS && licenses.every((l) => memo!.value.has(l.id))) return memo.value;
  const mine = (await tokens())[instance().id] ?? {};
  const grace = await graces();
  const value = new Map<string, ActivationState>();
  for (const l of licenses) {
    const p = mine[l.id] ? readActivation(mine[l.id]) : null;
    const good = p && p.inst === instance().id && p.lic === l.id && p.product === l.product;
    if (good && now <= p.exp + SKEW_MS) value.set(l.id, { state: "active", exp: p.exp });
    else if ((grace[l.id] ?? 0) > now) value.set(l.id, { state: "grace", until: grace[l.id] });
    else value.set(l.id, { state: "missing" });
  }
  memo = { at: now, value };
  return value;
}

/** The store's JSON answer; anything else (a proxy or captive portal page) is the store not reached. */
async function storeJson<T>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new StoreError("unreachable", res.status, "answer");
  }
}

export type ActivateResult = { ok: true; exp: number; active: number; limit: number } | { ok: false; reason: "limit" | "revoked" | "license" | "unreachable" | "off" | "rate" | "invalid" };

/** Asks the store to activate (or renew) a licence on this server; the token is kept. */
export async function activate(license: string, licenseId: string, now = Date.now()): Promise<ActivateResult> {
  const me = instance();
  try {
    const { nonce } = await storeJson<{ nonce: string }>(await postStore("/nonce", undefined, "GET"));
    const r = await storeJson<{ token: string; exp: number; active: number; limit: number }>(
      await postStore("/activate", { license, instanceId: me.id, pubkey: me.pubkey, nonce, sig: me.sign(proofMessage("activate", nonce, me.id, licenseId)) }),
    );
    if (!readActivation(r.token)) return { ok: false, reason: "invalid" };
    await saveToken(licenseId, r.token);
    await setGrace(licenseId, null);
    forgetActivations();
    return { ok: true, exp: r.exp, active: r.active, limit: r.limit };
  } catch (e) {
    if (!(e instanceof StoreError)) throw e;
    if (e.code === "off") return { ok: false, reason: "off" };
    if (e.code === "unreachable") {
      // Not the licence's fault: what this server had keeps working a while longer, counted
      // from its token's end (so outages never stretch it), and only when it held a token of
      // its own for this licence (a store never reached starts nothing).
      const current = (await tokens())[me.id]?.[licenseId];
      const p = current ? readActivation(current) : null;
      if (p && p.inst === me.id && p.lic === licenseId && p.exp + GRACE_MS > now) await setGrace(licenseId, p.exp + GRACE_MS);
      forgetActivations();
      return { ok: false, reason: "unreachable" };
    }
    // Refused: the server stops at once (revoked, released elsewhere, over the limit).
    const reason = e.detail === "limit" || e.detail === "revoked" || e.detail === "license" || e.detail === "rate" ? e.detail : "invalid";
    if (reason !== "rate") {
      await saveToken(licenseId, null);
      await setGrace(licenseId, null);
    }
    forgetActivations();
    return { ok: false, reason };
  }
}

/** Frees this server's slot for a licence (the store counts one less). */
export async function deactivate(license: string, licenseId: string): Promise<void> {
  const me = instance();
  const { nonce } = (await (await postStore("/nonce", undefined, "GET")).json()) as { nonce: string };
  await postStore("/deactivate", { license, instanceId: me.id, pubkey: me.pubkey, nonce, sig: me.sign(proofMessage("deactivate", nonce, me.id, licenseId)) });
  await saveToken(licenseId, null);
  // Off means off: no grace left over, and no renewal pass taking the slot back.
  await setGrace(licenseId, null);
  await setFreed(licenseId, true);
  forgetActivations();
}

/** Activated by hand (Settings, a licence just added): a slot freed here before is taken again. */
export async function activateByHand(license: string, licenseId: string, now = Date.now()): Promise<ActivateResult> {
  await setFreed(licenseId, false);
  return activate(license, licenseId, now);
}

/** The servers a licence is active on (ids only), and how many it may be. */
export async function activationsOf(license: string): Promise<{ limit: number; active: { instanceId: string; iat: number; exp: number }[]; here: string }> {
  const r = (await (await postStore("/activations", { license })).json()) as { limit: number; active: { instanceId: string; iat: number; exp: number }[] };
  return { ...r, here: instance().id };
}

/**
 * Activation without reaching the store from here (STORE_URL=off, D15): the
 * code this server shows, signed with a dated offline nonce, is pasted on the
 * store's page from another device; the token it gives is pasted back.
 */
export function offlineCode(licenseId: string, now = Date.now()): string {
  const me = instance();
  const nonce = `offline:${now}`;
  return Buffer.from(JSON.stringify({ instanceId: me.id, pubkey: me.pubkey, nonce, sig: me.sign(proofMessage("activate", nonce, me.id, licenseId)) })).toString("base64url");
}

/** A token pasted back from the store's offline page: kept when it is this server's, for this licence. */
export async function acceptToken(token: string, licenseId: string, product: string): Promise<boolean> {
  const p = readActivation(token.trim());
  if (!p || p.inst !== instance().id || p.lic !== licenseId || p.product !== product) return false;
  await saveToken(licenseId, token.trim());
  await setGrace(licenseId, null);
  await setFreed(licenseId, false);
  forgetActivations();
  return true;
}

/**
 * The renewal pass (scheduler, every 12 hours; at start): each licence with
 * no token, or one ending within RENEW_BEFORE_MS, asks the store again.
 */
export async function renewActivations(licenses: { id: string; product: string; text: string }[], now = Date.now()) {
  if (!activationRequired() || !env.storeUrl) return [];
  const mine = (await tokens())[instance().id] ?? {};
  const freed = await freedHere();
  const out: { id: string; result: ActivateResult }[] = [];
  for (const l of licenses) {
    // Freed here: stays off until activated by hand.
    if (freed.includes(l.id) && !mine[l.id]) continue;
    const p = mine[l.id] ? readActivation(mine[l.id]) : null;
    if (p && p.inst === instance().id && p.exp - now > RENEW_BEFORE_MS) {
      // Its slot freed at the store (deactivated, released): the token stops now, not at its end.
      // Activated again while the store was asked: that token stays.
      if ((await released(l.text)) && (await dropTokenIf(l.id, mine[l.id]))) {
        await setGrace(l.id, null);
        await setFreed(l.id, true);
        forgetActivations();
        out.push({ id: l.id, result: { ok: false, reason: "revoked" } });
      }
      continue;
    }
    out.push({ id: l.id, result: await activate(l.text, l.id, now) });
  }
  // A renewal refused or out of reach is told to the admins; one renewed clears it.
  await licenceRenewals(out.map((o) => ({ id: o.id, product: licenses.find((l) => l.id === o.id)?.product, ok: o.result.ok, ...(o.result.ok ? {} : { reason: o.result.reason }) })));
  return out;
}

/** The store answered, and this server holds no slot of the licence; anything else (out of reach, refused, odd) keeps the token. */
async function released(license: string): Promise<boolean> {
  try {
    const { active } = await activationsOf(license);
    return Array.isArray(active) && !active.some((a) => a?.instanceId === instance().id);
  } catch {
    return false;
  }
}

export const ACTIVATION_DEFAULTS = { renewEveryMs: 12 * 3_600_000 };

/** This server's token for a licence, if it holds one. */
export async function tokenFor(licenseId: string): Promise<string | undefined> {
  return (await tokens())[instance().id]?.[licenseId];
}

/** A licence just added (store, file): activated here at once when this server needs it. */
export async function activateNew(license: string, licenseId: string): Promise<ActivateResult | null> {
  return activationRequired() ? activateByHand(license, licenseId) : null;
}
