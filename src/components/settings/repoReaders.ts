// Who a choice of readers opens a repository to (Settings › Repositories, "Who reads it"): how many
// people, each counted once, whether it is everyone, and what of it nobody would decide here again.
import type { RepoReaders, RepositoryView } from "@contracts/code";

export type Picked = { roleIds: readonly number[]; teamIds: readonly number[] };

/** How many people hold one of these at least, each once. */
export const peopleIn = (choices: RepoReaders, picked: Picked): number =>
  choices.people.filter((p) => p.roleIds.some((id) => picked.roleIds.includes(id)) || p.teamIds.some((id) => picked.teamIds.includes(id))).reduce((sum, p) => sum + p.count, 0);

export type Reads = {
  people: number;
  /** All who can sign in */
  all: number;
  /** Someone is in two of them: the numbers beside them add up to more */
  twice: boolean;
  /** Everyone who can sign in today */
  everyone: boolean;
  /** Every role there is: whoever is given one later too */
  everyRole: boolean;
  /** What of it a new single sign-on account gets by itself */
  newAccounts: { kind: "role" | "team"; id: number }[];
};

export function whoReads(choices: RepoReaders, picked: Picked): Reads {
  const people = peopleIn(choices, picked);
  const all = choices.people.reduce((sum, p) => sum + p.count, 0);
  const apart = [...picked.roleIds.map((id) => ({ roleIds: [id], teamIds: [] })), ...picked.teamIds.map((id) => ({ roleIds: [], teamIds: [id] }))].reduce((sum, one) => sum + peopleIn(choices, one), 0);
  return {
    people,
    all,
    twice: apart > people,
    everyone: all > 0 && people === all,
    everyRole: choices.roles.length > 0 && choices.roles.every((r) => picked.roleIds.includes(r.id)),
    newAccounts: [
      ...choices.roles.filter((r) => r.newAccounts && picked.roleIds.includes(r.id)).map((r) => ({ kind: "role" as const, id: r.id })),
      ...choices.teams.filter((x) => x.newAccounts && picked.teamIds.includes(x.id)).map((x) => ({ kind: "team" as const, id: x.id })),
    ],
  };
}

/**
 * What saving `to` opens that wasn't open: to everyone, or to the accounts single sign-on makes; null when
 * neither, and nothing is asked. Fewer readers can't be more open, so narrowing never asks.
 */
export function newlyOpen(choices: RepoReaders, from: Picked, to: Picked): "everyone" | "newAccounts" | null {
  const [had, gets] = [whoReads(choices, from), whoReads(choices, to)];
  if ((gets.everyone && !had.everyone) || (gets.everyRole && !had.everyRole)) return "everyone";
  return gets.newAccounts.some((n) => !had.newAccounts.some((h) => h.kind === n.kind && h.id === n.id)) ? "newAccounts" : null;
}

/** Who reads it now: nobody while its readers were chosen for another address, or what is left out isn't known. */
export const readersNow = (repo: RepositoryView): Picked => (repo.state === "confirm" && repo.copy.error !== "otherHistory" ? { roleIds: [], teamIds: [] } : repo.readers);
