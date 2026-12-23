// Who holds which licence (contracts/accounts.ts, docs/it/who-pays.md): one licence is one
// seat for one named person. Offers put a module in someone's Store for them to buy; an
// admin's or a team's purchase is one licence per person; a seat moves, it is never shared.
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { moduleLicences, moduleOffers, teamMembers, users } from "@db/schema";
import { getDb } from "../queries/connection";
import { can, grantsOf, storedGrants, type Account, type Tx } from "../queries/accounts";
import { installedIds, validLicenses } from "../modules/registry";

export type Payer = { kind: "user" | "team"; id: number | null };

/** The module id of a Store product: a package's product is always "inkledger." and its id (registry.ts refuses any other). */
export const moduleIdOf = (product: string): string => product.replace(/^inkledger\./, "");

/** The product of a module id (installed). */
export const productOf = (moduleId: string): string | undefined => (installedIds().includes(moduleId) ? `inkledger.${moduleId}` : undefined);

/** The products offered to the account: to it, or to a team it is in (as the team is now). */
export async function offeredTo(userId: number): Promise<Set<string>> {
  const teamsOf = getDb().select({ id: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, userId));
  const rows = await getDb()
    .select({ product: moduleOffers.product })
    .from(moduleOffers)
    .where(or(eq(moduleOffers.userId, userId), inArray(moduleOffers.teamId, teamsOf)));
  return new Set(rows.map((r) => r.product));
}

/** May get this product for themselves: the whole catalogue (acquireModules held as such, a Store manager), or an offer. */
export async function mayAcquire(user: Account, product: string): Promise<boolean> {
  return can(user, "acquireModules") || (await offeredTo(user.id)).has(product);
}

/** Whether the account holds a licence of the product already. */
export async function holdsLicence(userId: number, product: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: moduleLicences.licenceId })
    .from(moduleLicences)
    .where(and(eq(moduleLicences.product, product), eq(moduleLicences.holderUserId, userId)))
    .limit(1);
  return Boolean(row);
}

/** The licences of a product with who holds and who paid each (none recorded: from before, a free seat). */
export async function ledgerOf(product: string) {
  const held = (await validLicenses()).filter((l) => l.product === product);
  const rows = held.length === 0 ? [] : await getDb().select().from(moduleLicences).where(inArray(moduleLicences.licenceId, held.map((l) => l.id)));
  return held.map((l) => {
    const r = rows.find((x) => x.licenceId === l.id);
    return { id: l.id, holderUserId: r?.holderUserId ?? null, payer: r ? { kind: r.payerKind === "team" ? ("team" as const) : ("user" as const), id: r.payerId } : null, boughtBy: r?.boughtBy ?? null };
  });
}

/** The licence a person holds of a product. */
export async function licenceOfHolder(userId: number, product: string) {
  return (await ledgerOf(product)).find((l) => l.holderUserId === userId);
}

/** Adds or takes away one module in an account's grants (row locked: a change in Settings › Users meanwhile is kept). */
async function setGrant(userId: number, moduleId: string, on: boolean) {
  await getDb().transaction(async (tx) => {
    const [row] = await tx.select({ moduleGrants: users.moduleGrants }).from(users).where(eq(users.id, userId)).for("update");
    if (!row) return;
    const held = grantsOf(row);
    const next = on ? [...new Set([...held, moduleId])] : held.filter((g) => g !== moduleId);
    if (next.length !== held.length) await tx.update(users).set({ moduleGrants: storedGrants(next) }).where(eq(users.id, userId));
  });
}

/**
 * A licence goes to one person: recorded with who paid and who bought it, and the module
 * granted to them. A licence already recorded keeps its payer (a reassignment moves only the holder).
 */
export async function assignSeat(o: { licenceId: string; product: string; holder: number; payer: Payer; boughtBy: number | null }) {
  await getDb()
    .insert(moduleLicences)
    .values({ licenceId: o.licenceId, product: o.product, holderUserId: o.holder, payerKind: o.payer.kind, payerId: o.payer.id, boughtBy: o.boughtBy })
    .onConflictDoUpdate({ target: moduleLicences.licenceId, set: { holderUserId: o.holder } });
  await setGrant(o.holder, moduleIdOf(o.product), true);
}

/**
 * Moves a seat to another person: the holder changes, the payer stays, the old holder's
 * module goes (their saved progress stays, for when it comes back). Refused (false) for a
 * licence its holder paid for themselves: theirs to keep.
 */
export async function moveSeat(licenceId: string, to: number): Promise<"moved" | "own" | "missing" | "taken"> {
  const valid = (await validLicenses()).find((l) => l.id === licenceId);
  if (!valid) return "missing";
  const [row] = await getDb().select().from(moduleLicences).where(eq(moduleLicences.licenceId, licenceId)).limit(1);
  if (row && row.payerKind === "user" && row.payerId !== null && row.payerId === row.holderUserId) return "own";
  if (await holdsLicence(to, valid.product)) return "taken";
  const moduleId = moduleIdOf(valid.product);
  if (row?.holderUserId) await setGrant(row.holderUserId, moduleId, false);
  if (row) await getDb().update(moduleLicences).set({ holderUserId: to }).where(eq(moduleLicences.licenceId, licenceId));
  else await getDb().insert(moduleLicences).values({ licenceId, product: valid.product, holderUserId: to, payerKind: "user", payerId: null, boughtBy: null });
  await setGrant(to, moduleId, true);
  return "moved";
}

/** The active accounts with the modules granted to them (not owners: an owner runs every module without a seat). */
async function activeGrantees(): Promise<{ id: number; grants: string[] }[]> {
  const rows = await getDb().select({ id: users.id, moduleGrants: users.moduleGrants }).from(users).where(and(sql`${users.role} <> 'admin'`, isNull(users.disabledAt)));
  return rows.map((r) => ({ id: r.id, grants: grantsOf(r) }));
}

/** People holding the module now. */
async function grantedCount(moduleId: string, except: number) {
  return (await activeGrantees()).filter((r) => r.id !== except && r.grants.includes(moduleId)).length;
}

/**
 * A free licence goes to a person, with nobody named as its payer (one already recorded keeps its
 * own). False when somebody holds it by now: theirs, never moved.
 */
async function takeSeat(db: Pick<Tx, "insert">, licenceId: string, product: string, holderUserId: number): Promise<boolean> {
  const taken = await db
    .insert(moduleLicences)
    .values({ licenceId, product, holderUserId, payerKind: "user", payerId: null, boughtBy: null })
    .onConflictDoUpdate({ target: moduleLicences.licenceId, set: { holderUserId }, setWhere: isNull(moduleLicences.holderUserId) })
    .returning({ id: moduleLicences.licenceId });
  return taken.length > 0;
}

/**
 * Settings › Users giving or taking modules: each one given takes a free seat (a licence of
 * the product nobody holds), each one taken frees the person's. False: no free seat for one
 * of them (nothing changed). Grants made before seats existed stay as they were.
 */
export async function seatsFor(userId: number, before: readonly string[], after: readonly string[]): Promise<{ ok: true } | { ok: false; moduleId: string }> {
  const added = after.filter((m) => !before.includes(m));
  for (const moduleId of added) {
    const product = productOf(moduleId);
    if (!product) continue;
    if ((await ledgerOf(product)).length <= (await grantedCount(moduleId, userId))) return { ok: false, moduleId };
  }
  return { ok: true };
}

/** The module's last free licence went to someone else meanwhile: whoever gave it takes the change back. */
export class NoFreeSeat extends Error {
  readonly moduleId: string;
  constructor(moduleId: string) {
    super(`no free seat for ${moduleId}`);
    this.moduleId = moduleId;
  }
}

export type SeatChanges = { given: { moduleId: string; product: string; licences: string[] }[]; taken: string[] };

/** What grants going from `before` to `after` ask of the seats: read before the transaction that writes them (syncSeats). */
export async function seatChanges(before: readonly string[], after: readonly string[]): Promise<SeatChanges> {
  const valid = await validLicenses();
  return {
    given: after.filter((m) => !before.includes(m)).flatMap((moduleId) => {
      const product = productOf(moduleId);
      return product ? [{ moduleId, product, licences: valid.filter((l) => l.product === product).map((l) => l.id) }] : [];
    }),
    taken: before.filter((m) => !after.includes(m)).flatMap((moduleId) => productOf(moduleId) ?? []),
  };
}

/**
 * With the grants Settings › Users writes, in their transaction: the seats follow (taken for what
 * was given, freed for what was taken). NoFreeSeat when a module given has none left, so neither
 * the grant nor anything else written with it stays.
 */
export async function syncSeats(tx: Tx, userId: number, changes: SeatChanges) {
  for (const { moduleId, product, licences } of changes.given) {
    const rows = await tx.select({ id: moduleLicences.licenceId, holder: moduleLicences.holderUserId }).from(moduleLicences).where(eq(moduleLicences.product, product));
    if (rows.some((r) => r.holder === userId)) continue;
    let seated = false;
    for (const id of licences.filter((l) => !rows.some((r) => r.id === l && r.holder !== null))) {
      seated = await takeSeat(tx, id, product, userId);
      if (seated) break;
    }
    if (!seated) throw new NoFreeSeat(moduleId);
  }
  for (const product of changes.taken) {
    await tx.update(moduleLicences).set({ holderUserId: null }).where(and(eq(moduleLicences.product, product), eq(moduleLicences.holderUserId, userId), isNotNull(moduleLicences.holderUserId)));
  }
}

/** A licence removed from the server: its seat goes, and its holder's module with it. */
export async function dropSeat(licenceId: string) {
  const [row] = await getDb().delete(moduleLicences).where(eq(moduleLicences.licenceId, licenceId)).returning();
  if (row?.holderUserId) await setGrant(row.holderUserId, moduleIdOf(row.product), false);
}

/** The products whose licence the account holds and paid for itself. */
export async function ownLicences(userId: number): Promise<string[]> {
  const rows = await getDb()
    .select({ product: moduleLicences.product })
    .from(moduleLicences)
    .where(and(eq(moduleLicences.holderUserId, userId), eq(moduleLicences.payerKind, "user"), eq(moduleLicences.payerId, userId)));
  return rows.map((r) => r.product).sort();
}

/**
 * Grants made before the ledger existed: each grantee takes one licence of the product, in a
 * fixed order (licence id, account id), so a licence already in use never reads as free (a
 * reassignment would copy it). Grantees beyond the licences there are stay as they were. Idempotent.
 */
export async function backfillSeats() {
  const byProduct = new Map<string, string[]>();
  for (const l of await validLicenses()) byProduct.set(l.product, [...(byProduct.get(l.product) ?? []), l.id]);
  if (byProduct.size === 0) return;
  const people = await activeGrantees();
  for (const [product, ids] of byProduct) {
    const moduleId = moduleIdOf(product);
    const ledger = await ledgerOf(product);
    const holders = new Set(ledger.flatMap((l) => (l.holderUserId === null ? [] : [l.holderUserId])));
    const free = ledger.filter((l) => l.holderUserId === null).map((l) => l.id).filter((id) => ids.includes(id)).sort();
    const waiting = people.filter((p) => !holders.has(p.id) && p.grants.includes(moduleId)).map((p) => p.id).sort((a, b) => a - b);
    for (let i = 0; i < Math.min(free.length, waiting.length); i++) {
      await takeSeat(getDb(), free[i], product, waiting[i]);
    }
  }
}
