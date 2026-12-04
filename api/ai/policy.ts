// AI policies (docs/work/ai-layer.md §2): what a person may use and how it is paid. Read
// from ai_user_policies: the person's own row, else their roles' rows joined, else (an
// owner) the owner's default, else none. Every mode read is kept within the combination
// table (contracts/ai.ts PAY_MODES_FOR), so a row edited by hand can't grant more.
import { inArray, or, eq } from "drizzle-orm";
import { z } from "zod";
import { aiUserPolicies } from "@db/schema";
import { POLICY_PAY_MODES, combinationAllowed, perFeature, type AiBudgets, type AiFeaturePolicy, type AiPolicy, type AiPolicySource, type PolicyPayMode } from "@contracts/ai";
import { parseStringList } from "../lib/json";
import { getDb } from "../queries/connection";
import type { Account, Reader } from "../queries/accounts";

const LOCAL_ONLY: AiFeaturePolicy = { allowed: true, modes: ["localModel"] };
const NOT_ALLOWED: AiFeaturePolicy = { allowed: false, modes: [] };
const LOCAL_CLAUDE: AiFeaturePolicy = { allowed: true, modes: ["localClaude"] };

/**
 * What owners and IT admins start with (migrations 0066 and 0067 seed the same for their
 * roles): the local model for every feature it serves, issue planning by hand with their own
 * Claude Code on their desktop (D2), the chat agent off. An owner with no row of its own nor
 * of its roles' (users.role = "admin") holds it too.
 */
export const OWNER_POLICY: AiPolicy = {
  modes: ["localClaude", "localModel"],
  features: { tidy: LOCAL_ONLY, summary: LOCAL_ONLY, idea: LOCAL_ONLY, planner: LOCAL_ONLY, deskChat: LOCAL_ONLY, planning: LOCAL_CLAUDE, chatAgent: NOT_ALLOWED },
  planningTrigger: "manual",
  budgets: null,
};

const isPolicyMode = (m: unknown): m is PolicyPayMode => typeof m === "string" && (POLICY_PAY_MODES as readonly string[]).includes(m);
const onlyModes = (list: readonly unknown[]): PolicyPayMode[] => POLICY_PAY_MODES.filter((m) => list.some((x) => isPolicyMode(x) && x === m));

const storedFeature = z.object({ allowed: z.boolean(), modes: z.array(z.unknown()) });
const storedBudgets = z.record(z.string(), z.number().finite().nonnegative());

function parseJson(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A policy row as stored, read: unknown modes and features dropped, each feature's modes within the table and the policy's. */
export function readPolicy(row: { modes: string; features: string; planningTrigger: string; budgets: string | null }): AiPolicy {
  const modes = onlyModes(parseStringList(row.modes));
  const raw = parseJson(row.features);
  const stored = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const features = perFeature((f): AiFeaturePolicy => {
    const parsed = storedFeature.safeParse(stored[f]);
    if (!parsed.success) return NOT_ALLOWED;
    return { allowed: parsed.data.allowed, modes: onlyModes(parsed.data.modes).filter((m) => combinationAllowed(f, m) && modes.includes(m)) };
  });
  const budgets = storedBudgets.safeParse(parseJson(row.budgets));
  return { modes, features, planningTrigger: row.planningTrigger === "auto" ? "auto" : "manual", budgets: budgets.success ? budgets.data : null };
}

/** Several roles' policies as one: whatever any of them allows (a cap, the highest). */
export function unionPolicies(list: readonly AiPolicy[]): AiPolicy | null {
  if (list.length === 0) return null;
  const features = perFeature((f): AiFeaturePolicy => {
    const allowing = list.filter((p) => p.features[f].allowed);
    return { allowed: allowing.length > 0, modes: onlyModes(allowing.flatMap((p) => p.features[f].modes)) };
  });
  const budgetList = list.flatMap((p) => (p.budgets ? [p.budgets] : []));
  const budgets: AiBudgets | null = budgetList.length
    ? budgetList.reduce<AiBudgets>((acc, b) => {
        for (const [k, v] of Object.entries(b)) acc[k] = Math.max(acc[k] ?? 0, v);
        return acc;
      }, {})
    : null;
  return {
    modes: onlyModes(list.flatMap((p) => p.modes)),
    features,
    planningTrigger: list.some((p) => p.planningTrigger === "auto") ? "auto" : "manual",
    budgets,
  };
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
