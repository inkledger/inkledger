// AI policies (docs/work/ai-layer.md §2): what a person may use and how it is paid. Read
// from ai_user_policies: the person's own row, else their roles' rows joined, else (an
// owner) the owner's default, else none. A row may hold what this version doesn't know (an
// older one's features and modes): never read here, kept when the row is saved.
import { inArray, or, eq } from "drizzle-orm";
import { z } from "zod";
import { aiUserPolicies } from "@db/schema";
import { AI_FEATURES, POLICY_PAY_MODES, perFeature, type AiFeature, type AiFeaturePolicy, type AiPolicy, type AiPolicySource, type PolicyPayMode } from "@contracts/ai";
import { parseStringList } from "../lib/json";
import { getDb } from "../queries/connection";
import type { Account, Reader } from "../queries/accounts";

const LOCAL_ONLY: AiFeaturePolicy = { allowed: true, modes: ["localModel"] };
const NOT_ALLOWED: AiFeaturePolicy = { allowed: false, modes: [] };

/**
 * What owners and IT admins start with (migrations 0066 and 0067 seed the same for their
 * roles): the local model for every feature. An owner with no row of its own nor of its
 * roles' (users.role = "admin") holds it too.
 */
export const OWNER_POLICY: AiPolicy = { modes: ["localModel"], features: perFeature(() => LOCAL_ONLY) };

const isPolicyMode = (m: unknown): m is PolicyPayMode => typeof m === "string" && (POLICY_PAY_MODES as readonly string[]).includes(m);
const onlyModes = (list: readonly unknown[]): PolicyPayMode[] => POLICY_PAY_MODES.filter((m) => list.some((x) => isPolicyMode(x) && x === m));

const storedFeature = z.object({ allowed: z.boolean(), modes: z.array(z.unknown()) });

function parseJson(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const parseObject = (text: string | null): Record<string, unknown> => {
  const raw = parseJson(text);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
};

/** A policy row as stored, read: unknown modes and features dropped, each feature's modes within the policy's. */
export function readPolicy(row: { modes: string; features: string }): AiPolicy {
  const modes = onlyModes(parseStringList(row.modes));
  const stored = parseObject(row.features);
  const features = perFeature((f): AiFeaturePolicy => {
    const parsed = storedFeature.safeParse(stored[f]);
    if (!parsed.success) return NOT_ALLOWED;
    return { allowed: parsed.data.allowed, modes: onlyModes(parsed.data.modes).filter((m) => modes.includes(m)) };
  });
  return { modes, features };
}

/**
 * A row's columns after `policy` is saved over what it holds: what this version knows is
 * replaced, everything else stays (features and modes of an older one, which a server rolled
 * back to it reads again). The other columns are not written at all.
 */
export function storePolicy(row: { modes: string; features: string } | undefined, policy: AiPolicy): { modes: string; features: string } {
  const kept = parseStringList(row?.modes ?? "[]").filter((m) => !isPolicyMode(m));
  const stored = parseObject(row?.features ?? null);
  const known = Object.fromEntries(
    AI_FEATURES.map((f: AiFeature) => {
      const before = stored[f];
      return [f, { ...(before && typeof before === "object" ? before : {}), ...policy.features[f] }];
    }),
  );
  return { modes: JSON.stringify([...onlyModes(policy.modes), ...kept]), features: JSON.stringify({ ...stored, ...known }) };
}

/** Several roles' policies as one: whatever any of them allows. */
export function unionPolicies(list: readonly AiPolicy[]): AiPolicy | null {
  if (list.length === 0) return null;
  const features = perFeature((f): AiFeaturePolicy => {
    const allowing = list.filter((p) => p.features[f].allowed);
    return { allowed: allowing.length > 0, modes: onlyModes(allowing.flatMap((p) => p.features[f].modes)) };
  });
  return { modes: onlyModes(list.flatMap((p) => p.modes)), features };
}

/** The policy in effect: the person's own row, else their roles' joined, else the owner's default for an owner, else none. */
export function effectivePolicy(o: { own: AiPolicy | null; roles: readonly AiPolicy[]; owner: boolean }): { policy: AiPolicy | null; source: AiPolicySource } {
  if (o.own) return { policy: o.own, source: "user" };
  const joined = unionPolicies(o.roles);
  if (joined) return { policy: joined, source: "roles" };
  if (o.owner) return { policy: OWNER_POLICY, source: "owner" };
  return { policy: null, source: "none" };
}

/** Every role the account holds: its own, those held server-wide and those held within a team. */
export const roleIdsOf = (user: Account): number[] => [...new Set([...(user.access.role ? [user.access.role.id] : []), ...user.access.extra.map((r) => r.id), ...user.access.teams.map((t) => t.role.id)])];

/** The account's policy, read now (one query). */
export async function policyOf(user: Account, db: Reader = getDb()): Promise<{ policy: AiPolicy | null; source: AiPolicySource }> {
  const roleIds = roleIdsOf(user);
  const rows = await db
    .select()
    .from(aiUserPolicies)
    .where(roleIds.length ? or(eq(aiUserPolicies.userId, user.id), inArray(aiUserPolicies.roleId, roleIds)) : eq(aiUserPolicies.userId, user.id));
  const own = rows.find((r) => r.userId === user.id);
  return effectivePolicy({ own: own ? readPolicy(own) : null, roles: rows.filter((r) => r.roleId !== null).map(readPolicy), owner: user.access.owner });
}
