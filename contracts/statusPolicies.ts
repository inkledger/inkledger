// Moving an issue on by what happened to it (docs/work/agent-mcp.md, status policies): a
// "situation" (work started, fix pushed, verified…) maps to a status of the tracker, by rules a
// team lead sets for the team and each person for themselves. Shared by the server (which picks
// the transition) and the app (Settings › Status advance). Only on request: nothing moves by
// itself, and every move is still approved by the user in the app.
import { categoryRank } from "./categories";

/** The situations, in the order work goes through them; reopened and wontFix stand apart. */
export const SITUATIONS = ["started", "needsInfo", "fixCommitted", "fixPushed", "inTest", "verified", "reopened", "wontFix"] as const;
export type Situation = (typeof SITUATIONS)[number];

/** Where a situation sits on the way forward (null: apart from it). */
export const situationRank = (s: Situation): number | null => {
  const i = (["started", "needsInfo", "fixCommitted", "fixPushed", "inTest", "verified"] as const).indexOf(s as never);
  return i < 0 ? null : i;
};

/** One rule as the resolver reads it: whose (a person, or a team), where (a project, or every one) and to what. */
export type StatusRule = {
  id: number;
  scope: "user" | "team";
  teamId: number | null;
  teamName?: string;
  projectKey: string | null;
  situation: Situation;
  targetStatusId: string;
  targetStatusName: string;
  allowBackward: boolean;
};

/** A transition as the issue offers it now (issues.transitions). */
export type OfferedTransition = { id: string; name: string; toStatus: string; toStatusId?: string | null; toCategory: string; executable: boolean };

/** Where the issue is now. */
export type CurrentStatus = { statusId: string | null; name: string; category: string };

export type Advance =
  | { kind: "move"; rule: StatusRule; transition: OfferedTransition }
  | { kind: "already"; rule: StatusRule }
  | { kind: "noRule" }
  /** Two of the user's teams say different things, none of them personal: the user chooses. */
  | { kind: "conflict"; rules: StatusRule[] }
  /** Going back, and the rule doesn't allow it. */
  | { kind: "backward"; rule: StatusRule; from: Situation | null }
  /** No transition reaches the status from here: the ones there are. */
  | { kind: "noTransition"; rule: StatusRule; offered: OfferedTransition[] }
  /** Reached only by a transition that asks for fields. */
  | { kind: "needsFields"; rule: StatusRule; transition: OfferedTransition }
  /** More than one way reaches it: the user (or the agent) picks one. */
  | { kind: "choose"; rule: StatusRule; transitions: OfferedTransition[] };

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const targets = (r: StatusRule, s: { statusId?: string | null; name: string }) => (s.statusId ? s.statusId === r.targetStatusId : same(s.name, r.targetStatusName));

/**
 * The rule that applies, by precedence: the person's for the project, the person's for every
 * project, a team's for the project, a team's for every project. Two teams disagreeing (and
 * nothing personal) is a conflict, never a guess.
 */
export function ruleFor(rules: readonly StatusRule[], situation: Situation, projectKey: string | null): StatusRule | { conflict: StatusRule[] } | null {
  const of = (scope: "user" | "team", project: boolean) =>
    rules.filter((r) => r.situation === situation && r.scope === scope && (project ? r.projectKey !== null && projectKey !== null && same(r.projectKey, projectKey) : r.projectKey === null));
  for (const tier of [of("user", true), of("user", false), of("team", true), of("team", false)]) {
    if (tier.length === 0) continue;
    const distinct = tier.filter((r, i) => tier.findIndex((o) => o.targetStatusId === r.targetStatusId) === i);
    // Same target: the strictest rule decides going back, whatever order the rows came in.
    return distinct.length === 1 ? (tier.find((r) => !r.allowBackward) ?? tier[0]) : { conflict: distinct };
  }
  return null;
}

/** The situation the issue's status stands for now, by the same rules (null: none says). */
export function situationOf(rules: readonly StatusRule[], current: CurrentStatus, projectKey: string | null): Situation | null {
  for (const s of SITUATIONS) {
    const r = ruleFor(rules, s, projectKey);
    if (r && !("conflict" in r) && targets(r, current)) return s;
  }
  return null;
}

/**
 * How to move the issue to the status the situation maps to: one transition the issue offers now
 * (by the target status' id, else its name), or why not. Pure: the caller reads rules, status and
 * transitions, and asks the user before anything moves.
 */
export function resolveAdvance(input: { rules: readonly StatusRule[]; situation: Situation; projectKey: string | null; current: CurrentStatus; offered: readonly OfferedTransition[]; targetCategory?: string }): Advance {
  const found = ruleFor(input.rules, input.situation, input.projectKey);
  if (!found) return { kind: "noRule" };
  if ("conflict" in found) return { kind: "conflict", rules: found.conflict };
  const rule = found;
  if (targets(rule, input.current)) return { kind: "already", rule };
  // Backward: by the situations' order when the status now stands for one, else by category.
  const from = situationOf(input.rules, input.current, input.projectKey);
  const to = situationRank(input.situation);
  const fromRank = from === null ? null : situationRank(from);
  const back =
    input.situation === "reopened"
      ? true
      : input.situation === "wontFix"
        ? false
        : to !== null && fromRank !== null
          ? to < fromRank
          : input.targetCategory !== undefined && input.targetCategory !== "cancelled" && categoryRank(input.targetCategory) < categoryRank(input.current.category);
  if (back && !rule.allowBackward) return { kind: "backward", rule, from };
  const byId = input.offered.filter((t) => t.toStatusId && t.toStatusId === rule.targetStatusId);
  const reaching = byId.length > 0 ? byId : input.offered.filter((t) => same(t.toStatus, rule.targetStatusName));
  if (reaching.length === 0) return { kind: "noTransition", rule, offered: [...input.offered] };
  const doable = reaching.filter((t) => t.executable);
  if (doable.length === 1) return { kind: "move", rule, transition: doable[0] };
  if (doable.length > 1) return { kind: "choose", rule, transitions: doable };
  return { kind: "needsFields", rule, transition: reaching[0] };
}
